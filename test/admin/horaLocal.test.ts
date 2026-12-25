import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createTestMiniflare } from "../helpers/miniflareSetup";
import { adminApp } from "../../src/admin/routes";
import { panelTimeZone, tzOffsetSeconds } from "../../src/admin/format";

// 25 jun 2026, 03:30 UTC = 24 jun, 21:30 en CDMX: en UTC ya es "mañana".
const NOCHE = Date.UTC(2026, 5, 25, 3, 30);
const HEADERS = { Authorization: `Basic ${btoa("admin:pw")}` };
let env: any;

async function page(path: string): Promise<string> {
  const res = await adminApp.request(path, { headers: HEADERS }, env);
  expect(res.status).toBe(200);
  return res.text();
}

beforeEach(async () => {
  const mf = await createTestMiniflare();
  const db = (await mf.getD1Database("DB")) as any;
  env = {
    DB: db,
    BOT_NAME: "Bot",
    BUSINESS_NAME: "Negocio",
    BOT_LANGUAGE: "es",
    BOT_TIER: "pro",
    ANTHROPIC_API_KEY: "x",
    DASHBOARD_PASSWORD: "pw",
    BOT_TIMEZONE: "America/Mexico_City",
  };
  vi.useFakeTimers({ toFake: ["Date"], now: NOCHE + 60_000 });
  await db.batch([
    db
      .prepare("INSERT INTO conversations (id, channel, channel_user_id, display_name, started_at, last_message_at) VALUES ('c1','telegram','u1','Ana',?,?)")
      .bind(NOCHE, NOCHE),
    db
      .prepare("INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('m1','c1','user',?,?)")
      .bind("mira\n[IMAGE_URL: https://rastreo.example/x.png]", NOCHE),
    db
      .prepare(
        "INSERT INTO leads (id, conversation_id, name, contact, intent, notes, status, metadata, created_at, updated_at) VALUES ('l1','c1','Moisés','+52 81 0000',?,?,'contacted',?,?,?)",
      )
      .bind('Quiere "cotización"\nurgente', '=HYPERLINK("http://x")', '{"extra_nota":"hola, mundo","toString":"ok"}', NOCHE, NOCHE),
  ]);
});
afterEach(() => vi.useRealTimers());

describe("el panel en la hora del negocio", () => {
  it("una zona mal escrita no tira el panel", () => {
    expect(panelTimeZone({ ...env, BOT_TIMEZONE: "No/Existe" })).toBe("America/Mexico_City");
    expect(tzOffsetSeconds(env)).toBe(-6 * 3600);
    expect(tzOffsetSeconds({ ...env, BOT_TIMEZONE: "Asia/Kolkata" })).toBe(5.5 * 3600);
  });

  it("el hilo muestra 21:30, no 03:30, y la foto sin su marcador", async () => {
    const html = await page("/conversations/thread/c1");
    expect(html).toMatch(/0?9:30/);
    expect(html).not.toContain("03:30");
    expect(html).toContain("📷 Foto");
    // No se carga una dirección que pudo escribir el cliente.
    expect(html).not.toContain("rastreo.example");
  });

  it("el mensaje de anoche cuenta en el día de hoy", async () => {
    const html = await page("/overview");
    expect(html).not.toContain("IMAGE_URL");
    // Con el corte en UTC, este mismo mensaje caía en el jueves 25.
    const { results } = await env.DB.prepare(
      `SELECT date(created_at / 1000 + ${tzOffsetSeconds(env)}, 'unixepoch') AS d FROM messages`,
    ).all();
    expect(results).toEqual([{ d: "2026-06-24" }]);
  });

  it("el CSV abre bien en Excel", async () => {
    const res = await adminApp.request("/leads/export.csv", { headers: HEADERS }, env);
    expect(res.headers.get("content-disposition")).toContain('filename="prospectos-2026-06-24.csv"');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // sin BOM Excel rompe los acentos
    const [head, row, end] = new TextDecoder().decode(bytes).split("\r\n");
    expect(head).toBe('"Fecha","Hora","Nombre","Contacto","Extra Nota","To String","Resumen","Notas","Estado"');
    expect(row).toBe(
      `"2026-06-24","21:30","Moisés","'+52 81 0000","hola, mundo","ok","Quiere ""cotización"" urgente","'=HYPERLINK(""http://x"")","Contactado"`,
    );
    expect(end).toBe("");
  });
});
