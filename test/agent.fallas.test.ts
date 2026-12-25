import { describe, it, expect, vi, beforeEach } from "vitest";

// Cuando la IA falla, el bot no deja al cliente en seco:
//  1. Turno con FOTO que ningún modelo pudo abrir → reintento con puro texto.
//  2. Falla total → respuesta con tono humano (no "Algo falló de mi lado") y
//     aviso INMEDIATO al dueño con quién se quedó esperando.
// Mismo harness que test/agent.media.test.ts (agents/ai mockeados, sin red).

vi.mock("agents", () => ({
  Agent: class {
    ctx: any;
    env: any;
    state: any;
    constructor(ctx: any, env: any) {
      this.ctx = ctx;
      this.env = env;
    }
    setState(s: any) {
      this.state = s;
    }
    async listSchedules() {
      return [];
    }
    async schedule(when: Date) {
      await this.ctx.storage.setAlarm(when.getTime());
    }
    sql(..._args: any[]) {
      return undefined;
    }
  },
}));

const streamTextMock = vi.fn();
const generateTextMock = vi.fn();
vi.mock("ai", () => ({
  streamText: (...args: any[]) => streamTextMock(...args),
  generateText: (...args: any[]) => generateTextMock(...args),
  tool: (def: any) => def,
}));
vi.mock("@ai-sdk/anthropic", () => ({
  createAnthropic: () => (modelId: string) => ({ modelId }),
}));

const notifyOwnerMock = vi.fn(async () => {});
vi.mock("../src/tools/handoffHuman", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/handoffHuman")>()),
  notifyOwner: (...args: any[]) => (notifyOwnerMock as any)(...args),
}));

import { SupportAgent } from "../src/agent";
import { ConversationsRepo } from "../src/db/conversations";
import { MessagesRepo } from "../src/db/messages";
import { Db } from "../src/db/client";
import { REPEAT_PAUSE_MESSAGE } from "../src/spam";
import { createTestMiniflare } from "./helpers/miniflareSetup";
import { SettingsRepo } from "../src/db/settings";
import * as senderMod from "../src/replies/sender";
import { LLM_FAILURE_REPLIES } from "../src/failureReply";

function okResult(text: string) {
  async function* gen() {
    yield text;
  }
  return {
    textStream: gen(),
    usage: Promise.resolve({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }),
    steps: Promise.resolve([{ toolCalls: [] }]),
  };
}

const lastIsImage = (args: any) => Array.isArray(args?.messages?.at(-1)?.content);

function makeAgent() {
  const env: any = {
    DB: {},
    AI: { run: vi.fn(async () => ({ text: "" })) },
    ANTHROPIC_API_KEY: "sk-test",
    BOT_TIER: "pro",
    BOT_LANGUAGE: "es",
    BUFFER_SECONDS: "8",
    BOT_NAME: "TestBot",
    BUSINESS_NAME: "TestCo",
  };
  const agent: any = new (SupportAgent as any)({ storage: { setAlarm: vi.fn(), getAlarm: vi.fn() } }, env);
  agent.setState({
    conversationId: "conv-1",
    channel: "telegram",
    channelUserId: "5215512345678",
    pendingMessages: [],
    lastAlarmAt: 0,
    lastUserLang: "es",
    toolCallsInLast2Turns: 0,
    lastSearchKbScore: 1,
    imageRetryCount: 0,
  });
  return agent;
}

function stubTurn(lastUserContent: string) {
  const sendReply = vi.fn(async () => {});
  vi.spyOn(SettingsRepo.prototype, "all").mockResolvedValue({});
  vi.spyOn(MessagesRepo.prototype, "append").mockResolvedValue(undefined as any);
  vi.spyOn(MessagesRepo.prototype, "lastN").mockResolvedValue([
    { role: "user", content: lastUserContent },
  ] as any);
  vi.spyOn(ConversationsRepo.prototype, "touchLastMessage").mockResolvedValue(undefined as any);
  vi.spyOn(senderMod, "pickAdapter").mockReturnValue({ sendReply } as any);
  return sendReply;
}

const sentText = (sendReply: any) =>
  ((sendReply.mock.calls.at(-1)?.at(0) as { chunks: string[] } | undefined)?.chunks ?? []).join(" ").replace(/\s+/g, " ");

describe("el bot no deja al cliente en seco cuando la IA falla", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    streamTextMock.mockReset();
    generateTextMock.mockReset();
    notifyOwnerMock.mockClear();
  });

  it("si D1 falla al guardar, reintenta una vez y contesta igual", async () => {
    const agent = makeAgent();
    const sendReply = stubTurn("hola");
    const append = vi.spyOn(MessagesRepo.prototype, "append");
    append.mockRejectedValueOnce(new Error("D1_ERROR"));
    streamTextMock.mockImplementation(() => okResult("¡Hola! ¿En qué te ayudo?"));
    await agent.runBufferedTurn("hola");
    expect(append.mock.calls.filter((c) => c[1] === "user")).toHaveLength(2);
    expect(sentText(sendReply)).toContain("¿En qué te ayudo?");
  });

  it("si no se puede guardar ni leer el historial, el cliente recibe respuesta", async () => {
    const agent = makeAgent();
    const sendReply = stubTurn("");
    vi.spyOn(MessagesRepo.prototype, "append").mockRejectedValue(new Error("D1_ERROR"));
    vi.spyOn(MessagesRepo.prototype, "lastN").mockRejectedValue(new Error("D1_ERROR"));
    streamTextMock.mockImplementation(() => okResult("Abrimos a las 9."));
    await agent.runBufferedTurn("¿a qué hora abren?");
    expect(JSON.stringify(streamTextMock.mock.calls[0]![0].messages.at(-1))).toContain("¿a qué hora abren?");
    expect(sentText(sendReply)).toContain("Abrimos a las 9.");
  });

  it("foto que ningún modelo pudo abrir → sigue la conversación con puro texto", async () => {
    const agent = makeAgent();
    const sendReply = stubTurn(
      "Me gustaría información de esta propiedad\n[IMAGE_URL: https://example.com/lona.jpg]",
    );
    // Con la foto adjunta todo revienta (p. ej. la imagen no se pudo descargar);
    // con puro texto el modelo contesta normal.
    const fail = () => {
      throw Object.assign(new Error("Error while downloading https://example.com/lona.jpg"), {
        name: "AI_APICallError",
        statusCode: 400,
      });
    };
    streamTextMock.mockImplementation((args: any) =>
      lastIsImage(args) ? fail() : okResult("¡Claro! ¿Me dices dónde viste el anuncio?"),
    );
    generateTextMock.mockImplementation(async (args: any) =>
      lastIsImage(args) ? fail() : { text: "¡Claro! ¿Me dices dónde viste el anuncio?", usage: {}, steps: [] },
    );

    agent.state.pendingMessages = [{ text: "Me gustaría información", receivedAt: Date.now() }];
    await agent.processBuffer();

    const reintento = [...streamTextMock.mock.calls, ...generateTextMock.mock.calls]
      .map((c) => c[0])
      .find((a) => !lastIsImage(a));
    expect(reintento.messages.at(-1).content).toContain("Me gustaría información de esta propiedad");
    expect(reintento.messages.at(-1).content).toContain("FOTO que no pudiste abrir");
    expect(sentText(sendReply)).toContain("¿Me dices dónde viste el anuncio?");
    expect(notifyOwnerMock).not.toHaveBeenCalled();
  }, 20_000);

  it("falla total → respuesta humana + aviso inmediato al dueño", async () => {
    const agent = makeAgent();
    const sendReply = stubTurn("Hola, ¿cuánto cuesta?");
    const boom = () => {
      throw Object.assign(new Error("rate limit"), { name: "AI_APICallError", statusCode: 429 });
    };
    streamTextMock.mockImplementation(boom);
    generateTextMock.mockImplementation(async () => boom());

    agent.state.pendingMessages = [{ text: "Hola, ¿cuánto cuesta?", receivedAt: Date.now() }];
    await agent.processBuffer();

    expect(sentText(sendReply)).toBe(LLM_FAILURE_REPLIES.es);
    expect(sentText(sendReply)).not.toMatch(/Algo falló/);
    expect(notifyOwnerMock).toHaveBeenCalledTimes(1);
    const [, notice] = notifyOwnerMock.mock.calls[0] as unknown as [unknown, { reason: string; summary: string }];
    expect(notice.reason).toBe("el bot no pudo responder");
    expect(notice.summary).toContain("5215512345678");
    expect(notice.summary).toContain("Hola, ¿cuánto cuesta?");
  }, 20_000);

  it("el proveedor corta el stream sin texto → reintenta en vez de mandar un mensaje en blanco", async () => {
    const agent = makeAgent();
    const sendReply = stubTurn("Hola");
    streamTextMock.mockImplementationOnce(() => okResult("")).mockImplementation(() => okResult("¡Hola! ¿En qué te ayudo?"));
    agent.state.pendingMessages = [{ text: "Hola", receivedAt: Date.now() }];
    await agent.processBuffer();
    expect(sendReply).toHaveBeenCalledTimes(1);
    expect(sentText(sendReply)).toBe("¡Hola! ¿En qué te ayudo?");
  }, 20_000);

  it("usó una tool y no escribió nada → pide la frase de cierre sin repetir la tool", async () => {
    const agent = makeAgent();
    const sendReply = stubTurn("Soy Ana, 5512345678");
    streamTextMock.mockImplementation(() => ({
      ...okResult(""),
      steps: Promise.resolve([
        {
          toolCalls: [{ toolName: "captureLead", input: { name: "Ana" } }],
          toolResults: [{ toolName: "captureLead", output: { ok: true } }],
        },
      ]),
    }));
    generateTextMock.mockResolvedValue({ text: "¡Gracias, Ana! Ya quedaron tus datos.", usage: {} });
    agent.state.pendingMessages = [{ text: "Soy Ana, 5512345678", receivedAt: Date.now() }];
    await agent.processBuffer();
    expect(streamTextMock).toHaveBeenCalledTimes(1);
    expect(generateTextMock.mock.calls[0][0].tools).toBeUndefined();
    expect(generateTextMock.mock.calls[0][0].messages.at(-1).content).toContain("captureLead");
    expect(sentText(sendReply)).toBe("¡Gracias, Ana! Ya quedaron tus datos.");
  }, 20_000);

  it("dos ráfagas seguidas se contestan en orden, una después de la otra", async () => {
    const agent = makeAgent();
    const sendReply = stubTurn("x");
    let soltar!: () => void;
    const puerta = new Promise<void>((r) => (soltar = r));
    streamTextMock
      .mockImplementationOnce(() => ({
        ...okResult("primera"),
        textStream: (async function* () { await puerta; yield "primera"; })(),
      }))
      .mockImplementationOnce(() => okResult("segunda"));
    agent.ctx.waitUntil = () => {};
    agent.state.pendingMessages = [{ text: "uno", receivedAt: Date.now() }];
    await agent.processBuffer();
    agent.setState({ ...agent.state, pendingMessages: [{ text: "dos", receivedAt: Date.now() }] });
    await agent.processBuffer();
    await new Promise((r) => setTimeout(r, 30));
    expect(sendReply).not.toHaveBeenCalled();
    soltar();
    await agent.turnChain;
    expect(sendReply.mock.calls.map((c: any) => c[0].chunks.join(""))).toEqual(["primera", "segunda"]);
  }, 20_000);

  it("un humano tomó el control mientras el mensaje esperaba → el bot lo guarda y no contesta", async () => {
    const agent = makeAgent();
    const sendReply = stubTurn("Hola");
    vi.spyOn(ConversationsRepo.prototype, "isPaused").mockResolvedValue(true);
    agent.state.pendingMessages = [{ text: "Hola", receivedAt: Date.now() }];
    await agent.processBuffer();
    expect(MessagesRepo.prototype.append).toHaveBeenCalledWith("conv-1", "user", "Hola");
    expect(streamTextMock).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("el dueño probando su bot en Telegram no lo pausa", async () => {
    const agent = makeAgent();
    stubTurn("Hola");
    vi.spyOn(ConversationsRepo.prototype, "getOrCreate").mockResolvedValue({ id: "conv-1" } as any);
    vi.spyOn(ConversationsRepo.prototype, "isPaused").mockResolvedValue(false);
    const pausar = vi.spyOn(ConversationsRepo.prototype, "setPausedUntil").mockResolvedValue(undefined as any);
    await agent.ingest({ channel: "telegram", channelUserId: "1", text: "Hola", isOwnerMessage: true });
    expect(pausar).not.toHaveBeenCalled();
    expect(agent.state.pendingMessages).toHaveLength(1);
  });
});

describe("cliente que repite el mismo mensaje", () => {
  it("se le avisa, su mensaje queda en el panel y se abre un ticket", async () => {
    vi.restoreAllMocks();
    const d1 = (await (await createTestMiniflare()).getD1Database("DB")) as any;
    const db = new Db(d1);
    const conv = await new ConversationsRepo(db).getOrCreate("telegram", "u-prisa");
    const msgs = new MessagesRepo(db);
    await msgs.append(conv.id, "user", "necesito una cita hoy");
    await msgs.append(conv.id, "user", "necesito una cita hoy");
    const sendReply = vi.fn(async () => {});
    vi.spyOn(senderMod, "pickAdapter").mockReturnValue({ sendReply } as any);

    const agent = makeAgent();
    agent.env.DB = d1;
    await agent.ingest({ channel: "telegram", channelUserId: "u-prisa", text: "necesito una cita hoy" });

    expect(sentText(sendReply)).toBe(REPEAT_PAUSE_MESSAGE);
    const deCliente = await db.all("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user'", [conv.id]);
    expect(deCliente).toHaveLength(3);
    expect(await db.all("SELECT id FROM tickets WHERE conversation_id = ?", [conv.id])).toHaveLength(1);
    expect(await new ConversationsRepo(db).isPaused(conv.id)).toBe(true);
  }, 20_000);
});
