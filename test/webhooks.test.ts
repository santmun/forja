import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("agents", () => ({ Agent: class {} }));
import worker from "../src/index";
import { twilioSignature } from "../src/channels/twilio";
import { telegramAdapter } from "../src/channels/telegram";

// D1 mínimo: solo la tabla processed_messages.
function fakeEnv(extra: Record<string, unknown> = {}) {
  const seen = new Set<string>();
  const ingest = vi.fn(async (_msg: any): Promise<void> => {});
  const DB = {
    prepare: (sql: string) => {
      const stmt = (args: any[]) => ({
        bind: (...a: any[]) => stmt(a),
        all: async () => ({ results: [] }),
        first: async () => null,
        run: async () => {
          if (sql.startsWith("INSERT OR IGNORE INTO processed")) {
            const dup = seen.has(args[0]);
            seen.add(args[0]);
            return { meta: { changes: dup ? 0 : 1 } };
          }
          if (sql.startsWith("DELETE FROM processed_messages WHERE id")) seen.delete(args[0]);
          return { meta: { changes: 0 } };
        },
      });
      return stmt([]);
    },
  };
  const env: any = {
    DB,
    TELEGRAM_BOT_TOKEN: "123:token-secreto",
    AGENT: { idFromName: (n: string) => n, get: () => ({ ingest }) },
    ...extra,
  };
  return { env, ingest };
}

const tg = (update: unknown, headers: Record<string, string> = {}) =>
  new Request("https://bot.test/webhooks/telegram", { method: "POST", headers, body: JSON.stringify(update) });
const hola = (id: number) => ({
  update_id: id,
  message: { message_id: 1, from: { id: 7, first_name: "Ana", is_bot: false }, chat: { id: 7, type: "private" }, date: 0, text: "hola" },
});
const call = (req: Request, env: any) => worker.fetch(req, env, {} as any);

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("POST /webhooks/telegram", () => {
  it("con TELEGRAM_WEBHOOK_SECRET rechaza a quien no lo trae y deja pasar a Telegram", async () => {
    const { env, ingest } = fakeEnv({ TELEGRAM_WEBHOOK_SECRET: "s3creto" });
    expect((await call(tg(hola(1)), env)).status).toBe(403);
    expect((await call(tg(hola(1), { "X-Telegram-Bot-Api-Secret-Token": "otro" }), env)).status).toBe(403);
    expect(ingest).not.toHaveBeenCalled();
    expect((await call(tg(hola(1), { "X-Telegram-Bot-Api-Secret-Token": "s3creto" }), env)).status).toBe(200);
    expect(ingest).toHaveBeenCalledTimes(1);
  });

  it("sin el secreto configurado sigue funcionando; si está en blanco, cierra", async () => {
    const abierto = fakeEnv();
    expect((await call(tg(hola(1)), abierto.env)).status).toBe(200);
    expect((await call(tg(hola(1)), fakeEnv({ TELEGRAM_WEBHOOK_SECRET: "  " }).env)).status).toBe(403);
  });

  it("un reenvío del mismo update no se procesa dos veces", async () => {
    const { env, ingest } = fakeEnv();
    await call(tg(hola(5)), env);
    await call(tg(hola(5)), env);
    await call(tg(hola(6)), env);
    expect(ingest).toHaveBeenCalledTimes(2);
  });

  it("si la entrega falla responde 500 sin filtrar el detalle, y el reenvío sí entra", async () => {
    const { env, ingest } = fakeEnv();
    ingest.mockRejectedValueOnce(new Error("https://api.telegram.org/bot123:token-secreto/x"));
    const res = await call(tg(hola(9)), env);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("token-secreto");
    expect((await call(tg(hola(9)), env)).status).toBe(200);
    expect(ingest).toHaveBeenCalledTimes(2);
  });

  it("un update que no es mensaje responde 200 para que Telegram no lo reenvíe", async () => {
    const { env, ingest } = fakeEnv();
    const res = await call(tg({ update_id: 1, edited_message: { text: "x" } }), env);
    expect(res.status).toBe(200);
    expect(ingest).not.toHaveBeenCalled();
  });
});

describe("POST /webhooks/twilio", () => {
  const url = "https://bot.test/webhooks/twilio";
  const params = { From: "whatsapp:+52155", Body: "hola", NumMedia: "0", MessageSid: "SM1" };
  const post = (sig?: string) =>
    new Request(url, {
      method: "POST",
      headers: sig ? { "X-Twilio-Signature": sig } : {},
      body: new URLSearchParams(params),
    });

  it("calcula la firma del ejemplo de la documentación de Twilio", async () => {
    const p = new URLSearchParams({
      CallSid: "CA1234567890ABCDE", Caller: "+14158675310", Digits: "1234", From: "+14158675310", To: "+18005551212",
    });
    expect(await twilioSignature("https://example.com/myapp.php?foo=1&bar=2", p, "12345")).toBe(
      "L/OH5YylLD5NRKLltdqwSvS0BnU=",
    );
  });

  it("rechaza sin firma o con una falsa y acepta la buena", async () => {
    const { env, ingest } = fakeEnv({ TWILIO_AUTH_TOKEN: "tok" });
    expect((await call(post(), env)).status).toBe(403);
    expect((await call(post("x"), env)).status).toBe(403);
    expect(ingest).not.toHaveBeenCalled();
    const sig = await twilioSignature(url, new URLSearchParams(params), "tok");
    expect((await call(post(sig), env)).status).toBe(200);
    expect(ingest).toHaveBeenCalledTimes(1);
  });
});

it("strict: un envío que Telegram rechaza lanza (el panel no lo marca como enviado)", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response('{"description":"bot was blocked"}', { status: 403 }));
  const reply = { channel: "telegram" as const, channelUserId: "7", chunks: ["hola"] };
  await expect(telegramAdapter.sendReply({ ...reply, strict: true }, { TELEGRAM_BOT_TOKEN: "t" })).rejects.toThrow("blocked");
  await expect(telegramAdapter.sendReply(reply, { TELEGRAM_BOT_TOKEN: "t" })).resolves.toBeUndefined();
});
