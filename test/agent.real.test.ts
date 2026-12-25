// El resto de las pruebas simula el SDK `agents`. Esta usa el de verdad dentro de
// workerd: un cambio interno del SDK dejó a los bots sin contestar y nadie lo vio.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const requireWrangler = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"));
const enviados: string[] = [];
let salida: string;
let mf: Miniflare;

/** Internet de mentira: el modelo responde y Telegram acusa de recibido. */
async function internet(req: { url: string; json(): Promise<any> }): Promise<Response> {
  if (req.url.includes("api.telegram.org")) {
    const body = await req.json();
    if (req.url.endsWith("/sendMessage")) enviados.push(body.text);
    return Response.json({ ok: true, result: { message_id: 1 } });
  }
  if (!req.url.includes("api.anthropic.com")) return new Response("fuera de la prueba", { status: 599 });
  const { stream, messages } = await req.json();
  const text = `Leí ${messages.length}: ${JSON.stringify(messages.at(-1).content).includes("dos") ? "uno y dos" : "uno"}`;
  const usage = { input_tokens: 1, output_tokens: 1 };
  const base = { id: "m", type: "message", role: "assistant", model: "claude", stop_sequence: null, usage };
  if (!stream) return Response.json({ ...base, content: [{ type: "text", text }], stop_reason: "end_turn" });
  const eventos: [string, object][] = [
    ["message_start", { message: { ...base, content: [], stop_reason: null } }],
    ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { index: 0, delta: { type: "text_delta", text } }],
    ["content_block_stop", { index: 0 }],
    ["message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage }],
    ["message_stop", {}],
  ];
  const sse = eventos.map(([type, o]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`).join("");
  return new Response(sse, { headers: { "content-type": "text/event-stream" } });
}

const escribe = (id: number, text: string) =>
  mf.dispatchFetch("http://bot/webhooks/telegram", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ update_id: id, message: { message_id: id, date: 1, from: { id: 7, first_name: "Ana" }, chat: { id: 7 }, text } }),
  });

beforeAll(async () => {
  salida = mkdtempSync(path.join(tmpdir(), "forja-real-"));
  const js = path.join(salida, "bot.js");
  await requireWrangler("esbuild").build({
    entryPoints: ["src/index.ts"],
    outfile: js,
    bundle: true,
    format: "esm",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    platform: "node",
    mainFields: ["module", "main"],
    external: ["cloudflare:*"],
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr("/");' },
    logLevel: "error",
  });
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "bot.js", contents: readFileSync(js, "utf8") }],
    d1Databases: ["DB"],
    durableObjects: { AGENT: { className: "SupportAgent", useSQLite: true } },
    compatibilityDate: "2026-05-01",
    compatibilityFlags: ["nodejs_compat"],
    outboundService: internet as any,
    bindings: {
      BOT_NAME: "Bot", BUSINESS_NAME: "Negocio", BOT_LANGUAGE: "es", BOT_TIER: "free", BUFFER_SECONDS: "2",
      TELEGRAM_BOT_TOKEN: "0:prueba", ANTHROPIC_API_KEY: "prueba", DASHBOARD_PASSWORD: "prueba",
    },
  }));
  const db = await mf.getD1Database("DB");
  const sql = readFileSync("src/db/schema.sql", "utf8").replace(/^\s*--.*$/gm, "");
  await db.batch(sql.split(";").map((s) => s.trim()).filter(Boolean).map((s) => db.prepare(s)));
}, 60_000);

afterAll(async () => {
  await mf?.dispose();
  if (salida) rmSync(salida, { recursive: true, force: true });
});

it("con el SDK real, dos mensajes seguidos reciben UNA respuesta que los junta", async () => {
  const [a, b] = await Promise.all([escribe(1, "uno"), escribe(2, "dos")]);
  expect([a.status, b.status]).toEqual([200, 200]);
  const limite = Date.now() + 15_000;
  while (!enviados.length && Date.now() < limite) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 2500)); // si hubiera una segunda respuesta, llegaría aquí
  expect(enviados).toEqual(["Leí 1: uno y dos"]);
}, 40_000);
