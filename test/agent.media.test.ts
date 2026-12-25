import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// `SupportAgent` extends `Agent` from the `agents` SDK, which (via
// `partyserver`) imports the virtual `cloudflare:workers` module at load time —
// Node's ESM loader can't resolve the `cloudflare:` scheme outside workerd.
// Mock the `agents` package (same pattern as test/index.test.ts) so the import
// graph stays in Node-land. The base class accepts (ctx, env) and stashes them,
// so we can instantiate SupportAgent via `new` — this runs the class field
// initializers, including the arrow-function `alarm` field (which is NOT on the
// prototype and would be undefined under Object.create()).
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
    // Tagged-template stub: ingest() upserts into cf_agents_schedules via this.sql
    sql(..._args: any[]) {
      return undefined;
    }
  },
}));

import { SupportAgent } from "../src/agent";
import { ConversationsRepo } from "../src/db/conversations";
import { MessagesRepo } from "../src/db/messages";
import { SettingsRepo } from "../src/db/settings";
import * as senderMod from "../src/replies/sender";

// resolveAgentConfig() (used by both ingest() and alarm()) reads the D1
// `settings` table via SettingsRepo. These tests run against a fake env.DB ({}),
// so stub the repo to return no overrides → all config falls back to env/defaults
// (bot not paused, BUFFER_SECONDS-derived buffer, maxChunks=3, delay=1000ms,
// modelOverride="auto"). Call AFTER vi.restoreAllMocks() in each beforeEach.
function stubSettings(overrides: Record<string, string> = {}) {
  vi.spyOn(SettingsRepo.prototype, "all").mockResolvedValue(overrides);
}

// Task 6.3: voice transcription + image input wired into ingest()/alarm().
// All media + LLM calls are mocked — no real network to Workers AI or Anthropic.
// Audio: the REAL transcribeAudio runs but hits a fake env.AI + stubbed fetch
// (same no-network pattern as test/media/transcribe.test.ts), so the dynamic
// import("./media/transcribe") inside ingest() resolves to the real module.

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

function makeStreamResult(text: string) {
  return makeStreamResultWithTools(text, []);
}

function makeStreamResultWithTools(
  text: string,
  toolCalls: { toolName: string; input: unknown }[],
) {
  async function* gen() {
    if (text) yield text;
  }
  return {
    textStream: gen(),
    usage: Promise.resolve({
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 0,
    }),
    steps: Promise.resolve([{ toolCalls }]),
  };
}

function makeAgent(opts?: { tier?: "free" | "pro"; aiText?: string }) {
  const storage = { setAlarm: vi.fn(), getAlarm: vi.fn() };
  const waitUntilJobs: Promise<unknown>[] = [];

  const env: any = {
    DB: {},
    AI: { run: vi.fn(async () => ({ text: opts?.aiText ?? "" })) },
    ANTHROPIC_API_KEY: "sk-test",
    BOT_TIER: opts?.tier ?? "free",
    BOT_LANGUAGE: "es",
    BUFFER_SECONDS: "8",
    BOT_NAME: "TestBot",
    BUSINESS_NAME: "TestCo",
  };

  // Instantiate via the constructor so class field initializers run — this is
  // what makes the arrow-function `alarm` field exist on the instance.
  // `setState` lives on the mocked base `Agent` prototype.
  const ctx = {
    storage,
    waitUntil(p: Promise<unknown>) {
      waitUntilJobs.push(p);
    },
  };
  const agent: any = new (SupportAgent as any)(ctx, env);
  agent.setState({
    conversationId: "conv-1",
    channel: "telegram",
    channelUserId: "u1",
    pendingMessages: [],
    lastAlarmAt: 0,
    lastUserLang: "es",
    toolCallsInLast2Turns: 0,
    lastSearchKbScore: 1,
    imageRetryCount: 0,
  });

  return {
    agent,
    env,
    storage,
    flushWaitUntil: () => Promise.all(waitUntilJobs),
  };
}

function stubConversations(opts?: { paused?: boolean }) {
  vi.spyOn(ConversationsRepo.prototype, "getOrCreate").mockResolvedValue({
    id: "conv-1",
    paused_until: null,
  } as any);
  vi.spyOn(ConversationsRepo.prototype, "isPaused").mockResolvedValue(
    opts?.paused ?? false,
  );
}

describe("SupportAgent.ingest — media (Task 6.3)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    stubSettings();
    originalFetch = globalThis.fetch;
    // Audio download is stubbed: transcribeAudio fetches the audioUrl then
    // hands bytes to env.AI.run — neither touches the real network.
    globalThis.fetch = vi.fn(
      async () => new Response(new Uint8Array([1, 2, 3])),
    ) as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("transcribes audio and buffers it as text", async () => {
    const { agent } = makeAgent({ aiText: "hola desde un audio" });
    stubConversations();

    await agent.ingest({
      channel: "telegram",
      channelUserId: "u1",
      audioUrl: "https://example.com/voice.ogg",
    });

    expect(agent.env.AI.run).toHaveBeenCalled();
    expect(agent.state.pendingMessages).toHaveLength(1);
    expect(agent.state.pendingMessages[0].text).toBe("hola desde un audio");
  });

  it("falls back to a friendly message when transcription throws", async () => {
    const { agent } = makeAgent();
    stubConversations();
    // Make the audio fetch fail → transcribeAudio throws → ingest catches it.
    (globalThis.fetch as any).mockRejectedValueOnce(new Error("network down"));

    await agent.ingest({
      channel: "telegram",
      channelUserId: "u1",
      audioUrl: "https://example.com/voice.ogg",
    });

    expect(agent.state.pendingMessages[0].text).toBe(
      "(no pude entender el audio)",
    );
  });

  it("free tier: strips the image and informs the bot it's unsupported", async () => {
    const { agent } = makeAgent({ tier: "free" });
    stubConversations();

    await agent.ingest({
      channel: "telegram",
      channelUserId: "u1",
      text: "mira esto",
      imageUrl: "https://example.com/pic.png",
    });

    const buffered = agent.state.pendingMessages[0].text;
    expect(buffered).toContain("mira esto");
    expect(buffered).toContain("no soporta análisis de imágenes");
    expect(buffered).not.toContain("IMAGE_URL");
  });

  it("pro tier: keeps the image as an [IMAGE_URL] marker in the buffer", async () => {
    const { agent } = makeAgent({ tier: "pro" });
    stubConversations();

    await agent.ingest({
      channel: "telegram",
      channelUserId: "u1",
      text: "describe esta foto",
      imageUrl: "https://example.com/pic.png",
    });

    const buffered = agent.state.pendingMessages[0].text;
    expect(buffered).toContain("describe esta foto");
    expect(buffered).toContain("[IMAGE_URL: https://example.com/pic.png]");
    expect(agent.state.imageRetryCount).toBe(0);
  });
});

describe("SupportAgent.alarm — multimodal last message (Task 6.3)", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(PNG, { headers: { "content-type": "image/png" } })));
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    stubSettings();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runAlarm(opts: { tier: "free" | "pro"; lastContent: string }) {
    const { agent, flushWaitUntil } = makeAgent({ tier: opts.tier });

    // Fresh stream result per call (the async generator is one-shot).
    streamTextMock.mockReset();
    streamTextMock.mockImplementation(() => makeStreamResult("ok"));
    generateTextMock.mockReset();

    vi.spyOn(MessagesRepo.prototype, "append").mockResolvedValue(
      undefined as any,
    );
    vi.spyOn(MessagesRepo.prototype, "lastN").mockResolvedValue([
      { role: "user", content: "mensaje previo" },
      { role: "assistant", content: "respuesta previa" },
      { role: "user", content: opts.lastContent },
    ] as any);
    vi.spyOn(ConversationsRepo.prototype, "touchLastMessage").mockResolvedValue(
      undefined as any,
    );
    vi.spyOn(senderMod, "pickAdapter").mockReturnValue({
      sendReply: vi.fn(async () => {}),
    } as any);

    // Seed buffer so alarm processes
    agent.state.pendingMessages = [
      { text: opts.lastContent, receivedAt: Date.now() },
    ];

    await agent.processBuffer();
    await flushWaitUntil();
    return streamTextMock.mock.calls[0][0].messages;
  }

  it("pro tier: builds a multimodal message from the [IMAGE_URL] marker", async () => {
    const messages = await runAlarm({
      tier: "pro",
      lastContent: "describe esto\n[IMAGE_URL: https://example.com/pic.png]",
    });

    const last = messages[messages.length - 1];
    expect(Array.isArray(last.content)).toBe(true);
    expect(last.content).toEqual([
      { type: "image", image: PNG, mediaType: "image/png" },
      { type: "text", text: "describe esto" },
    ]);
  });

  it("free tier: leaves the last message as plain text (no multimodal build)", async () => {
    const messages = await runAlarm({
      tier: "free",
      lastContent: "hola normal",
    });

    const last = messages[messages.length - 1];
    expect(last).toEqual({ role: "user", content: "hola normal" });
  });

  it("caches the system prompt as a SystemModelMessage with an ephemeral breakpoint", async () => {
    const { agent, flushWaitUntil } = makeAgent({ tier: "free" });

    streamTextMock.mockReset();
    streamTextMock.mockImplementation(() => makeStreamResult("ok"));

    vi.spyOn(MessagesRepo.prototype, "append").mockResolvedValue(
      undefined as any,
    );
    vi.spyOn(MessagesRepo.prototype, "lastN").mockResolvedValue([
      { role: "user", content: "hola" },
    ] as any);
    vi.spyOn(ConversationsRepo.prototype, "touchLastMessage").mockResolvedValue(
      undefined as any,
    );
    vi.spyOn(senderMod, "pickAdapter").mockReturnValue({
      sendReply: vi.fn(async () => {}),
    } as any);

    agent.state.pendingMessages = [{ text: "hola", receivedAt: Date.now() }];
    await agent.processBuffer();
    await flushWaitUntil();

    const arg = streamTextMock.mock.calls[0][0];
    expect(Array.isArray(arg.system)).toBe(true);
    // La fecha va aparte y sin caché: cambia cada minuto.
    expect(arg.system).toHaveLength(2);
    expect(arg.system[1].content).toContain("<contexto_temporal>");
    expect(arg.system[1].providerOptions).toBeUndefined();
    expect(arg.system[0].role).toBe("system");
    expect(typeof arg.system[0].content).toBe("string");
    expect(arg.system[0].providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
  });

  it("honors model_override=sonnet from settings", async () => {
    stubSettings({ model_override: "sonnet" });
    const { agent, flushWaitUntil } = makeAgent({ tier: "free" });

    streamTextMock.mockReset();
    streamTextMock.mockImplementation(() => makeStreamResult("ok"));

    vi.spyOn(MessagesRepo.prototype, "append").mockResolvedValue(
      undefined as any,
    );
    vi.spyOn(MessagesRepo.prototype, "lastN").mockResolvedValue([
      { role: "user", content: "hola" },
    ] as any);
    vi.spyOn(ConversationsRepo.prototype, "touchLastMessage").mockResolvedValue(
      undefined as any,
    );
    vi.spyOn(senderMod, "pickAdapter").mockReturnValue({
      sendReply: vi.fn(async () => {}),
    } as any);

    agent.state.pendingMessages = [{ text: "hola", receivedAt: Date.now() }];
    await agent.processBuffer();
    await flushWaitUntil();

    const arg = streamTextMock.mock.calls[0][0];
    expect(arg.model).toEqual({ modelId: "claude-sonnet-4-5-20250929" });
  });

  it("si streamText tira 400, manda la respuesta de generateText (no el error genérico)", async () => {
    const { agent, flushWaitUntil } = makeAgent({ tier: "free" });
    const sendReply = vi.fn(async () => {});

    streamTextMock.mockReset();
    streamTextMock.mockImplementation(() => {
      throw Object.assign(new Error("No output generated. Check the stream for errors."), {
        name: "AI_NoOutputGeneratedError",
        cause: Object.assign(new Error("Bad Request"), {
          name: "AI_APICallError",
          statusCode: 400,
        }),
      });
    });
    generateTextMock.mockReset();
    generateTextMock.mockResolvedValue({
      text: "Hola, ¿en qué te ayudo?",
      usage: { inputTokens: 12, outputTokens: 6, cachedInputTokens: 0 },
      steps: [],
    });

    vi.spyOn(MessagesRepo.prototype, "append").mockResolvedValue(undefined as any);
    vi.spyOn(MessagesRepo.prototype, "lastN").mockResolvedValue([
      { role: "user", content: "hola" },
    ] as any);
    vi.spyOn(ConversationsRepo.prototype, "touchLastMessage").mockResolvedValue(undefined as any);
    vi.spyOn(senderMod, "pickAdapter").mockReturnValue({ sendReply } as any);

    agent.state.pendingMessages = [{ text: "hola", receivedAt: Date.now() }];
    await agent.processBuffer();
    await flushWaitUntil();

    expect(generateTextMock).toHaveBeenCalledTimes(1);
    expect(sendReply).toHaveBeenCalled();
    const sent = sendReply.mock.calls.at(0)?.at(0) as { chunks: string[] } | undefined;
    expect(sent?.chunks.join("")).toContain("Hola, ¿en qué te ayudo?");
    expect(sent?.chunks.join("")).not.toMatch(/Algo falló de mi lado/);
  });

  it("returns before the LLM turn finishes so the alarm lock is not held", async () => {
    const { agent, flushWaitUntil } = makeAgent({ tier: "free" });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    streamTextMock.mockReset();
    streamTextMock.mockImplementation(() => makeStreamResult("ok"));
    vi.spyOn(MessagesRepo.prototype, "append").mockImplementation(async () => {
      await gate;
      return "msg-1";
    });
    vi.spyOn(MessagesRepo.prototype, "lastN").mockResolvedValue([
      { role: "user", content: "tour + fecha + 4 pax + hotel" },
    ] as any);
    vi.spyOn(ConversationsRepo.prototype, "touchLastMessage").mockResolvedValue(
      undefined as any,
    );
    vi.spyOn(senderMod, "pickAdapter").mockReturnValue({
      sendReply: vi.fn(async () => {}),
    } as any);

    agent.state.pendingMessages = [
      { text: "tour + fecha + 4 pax + hotel", receivedAt: Date.now() },
    ];

    await expect(agent.processBuffer()).resolves.toBeUndefined();
    expect(agent.state.pendingMessages).toHaveLength(0);
    expect(streamTextMock).not.toHaveBeenCalled();

    release();
    await flushWaitUntil();
    expect(streamTextMock).toHaveBeenCalled();
  });

  it("a second processBuffer during an in-flight turn does not re-send the same buffer", async () => {
    const { agent, flushWaitUntil } = makeAgent({ tier: "free" });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    streamTextMock.mockReset();
    streamTextMock.mockImplementation(() => makeStreamResult("ok"));
    vi.spyOn(MessagesRepo.prototype, "append").mockImplementation(async () => {
      await gate;
      return "msg-1";
    });
    vi.spyOn(MessagesRepo.prototype, "lastN").mockResolvedValue([
      { role: "user", content: "hola" },
    ] as any);
    vi.spyOn(ConversationsRepo.prototype, "touchLastMessage").mockResolvedValue(
      undefined as any,
    );
    const sendReply = vi.fn(async () => {});
    vi.spyOn(senderMod, "pickAdapter").mockReturnValue({ sendReply } as any);

    agent.state.pendingMessages = [{ text: "hola", receivedAt: Date.now() }];
    await agent.processBuffer();
    await agent.processBuffer(); // empty buffer — no second turn
    release();
    await flushWaitUntil();

    expect(sendReply).toHaveBeenCalledTimes(1);
  });

  it("pauseBot sin texto: no manda nada al cliente y conserva la herramienta y su costo", async () => {
    const { agent, flushWaitUntil } = makeAgent({ tier: "free" });
    const sendReply = vi.fn(async () => {});
    const append = vi.fn().mockResolvedValue("msg-id");

    streamTextMock.mockReset();
    streamTextMock.mockImplementation(() =>
      makeStreamResultWithTools("", [{ toolName: "pauseBot", input: { minutes: 60 } }]),
    );
    generateTextMock.mockReset();

    vi.spyOn(MessagesRepo.prototype, "append").mockImplementation(append);
    vi.spyOn(MessagesRepo.prototype, "lastN").mockResolvedValue([
      { role: "user", content: "hola" },
    ] as any);
    vi.spyOn(ConversationsRepo.prototype, "touchLastMessage").mockResolvedValue(undefined as any);
    vi.spyOn(senderMod, "pickAdapter").mockReturnValue({ sendReply } as any);

    agent.state.pendingMessages = [{ text: "hola", receivedAt: Date.now() }];
    await agent.processBuffer();
    await flushWaitUntil();

    const assistantAppends = append.mock.calls.filter((c) => c[1] === "assistant");
    expect(assistantAppends).toHaveLength(1);
    expect(assistantAppends[0][2]).toBe("");
    expect(assistantAppends[0][3]).toMatchObject({ inputTokens: 100, toolCalls: [{ toolName: "pauseBot" }] });
    expect(append).toHaveBeenCalledWith("conv-1", "user", "hola");
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("omite filas vacías del historial para que Anthropic no reciba bloques vacíos", async () => {
    const { agent, flushWaitUntil } = makeAgent({ tier: "free" });

    streamTextMock.mockReset();
    streamTextMock.mockImplementation(() => makeStreamResult("ok"));
    generateTextMock.mockReset();

    vi.spyOn(MessagesRepo.prototype, "append").mockResolvedValue(undefined as any);
    vi.spyOn(MessagesRepo.prototype, "lastN").mockResolvedValue([
      { role: "user", content: "hola" },
      { role: "assistant", content: "" },
      { role: "assistant", content: "   " },
      { role: "user", content: "sigo aquí" },
    ] as any);
    vi.spyOn(ConversationsRepo.prototype, "touchLastMessage").mockResolvedValue(undefined as any);
    vi.spyOn(senderMod, "pickAdapter").mockReturnValue({
      sendReply: vi.fn(async () => {}),
    } as any);

    agent.state.pendingMessages = [{ text: "sigo aquí", receivedAt: Date.now() }];
    await agent.processBuffer();
    await flushWaitUntil();

    const messages = streamTextMock.mock.calls[0][0].messages as { role: string; content: string }[];
    expect(messages.every((m) => String(m.content ?? "").trim().length > 0)).toBe(true);
    expect(messages).toEqual([
      { role: "user", content: "hola" },
      { role: "user", content: "sigo aquí" },
    ]);
  });
});

describe("SupportAgent.ingest — bot_paused (settings)", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("does NOT arm the alarm nor buffer the message when bot_paused=1", async () => {
    stubSettings({ bot_paused: "1" });
    const { agent, storage } = makeAgent({ tier: "free" });
    stubConversations();

    await agent.ingest({
      channel: "telegram",
      channelUserId: "u1",
      text: "hola, estoy pausado?",
    });

    // Se registra en D1, no en el buffer: al reanudar se guardaría dos veces.
    expect(agent.state.pendingMessages).toHaveLength(0);
    // … but the bot stays silent: no alarm scheduled.
    expect(storage.setAlarm).not.toHaveBeenCalled();
  });

  it("records the customer message when bot_paused=1, so the team can see it", async () => {
    stubSettings({ bot_paused: "1" });
    const { agent } = makeAgent({ tier: "free" });
    stubConversations();
    const append = vi
      .spyOn(MessagesRepo.prototype, "append")
      .mockResolvedValue(undefined as any);

    await agent.ingest({
      channel: "telegram",
      channelUserId: "u1",
      text: "hola, hay alguien?",
    });

    expect(append).toHaveBeenCalledWith("conv-1", "user", "hola, hay alguien?");
    expect(agent.state.pendingMessages).toHaveLength(0);
  });

  it("records the customer message when the conversation is paused", async () => {
    stubSettings();
    const { agent, storage } = makeAgent({ tier: "free" });
    stubConversations({ paused: true });
    const append = vi
      .spyOn(MessagesRepo.prototype, "append")
      .mockResolvedValue(undefined as any);

    await agent.ingest({
      channel: "telegram",
      channelUserId: "u1",
      text: "sigo esperando",
    });

    expect(append).toHaveBeenCalledWith("conv-1", "user", "sigo esperando");
    // El bot sigue callado.
    expect(storage.setAlarm).not.toHaveBeenCalled();
  });

  it("records the voice note as text while paused, not as an empty message", async () => {
    stubSettings();
    const { agent } = makeAgent({ tier: "free", aiText: "hola desde un audio" });
    stubConversations({ paused: true });
    const append = vi
      .spyOn(MessagesRepo.prototype, "append")
      .mockResolvedValue(undefined as any);

    await agent.ingest({
      channel: "telegram",
      channelUserId: "u1",
      audioUrl: "https://example.com/voice.ogg",
    });

    // Media runs BEFORE the pause check, so what lands in the dashboard is
    // readable text and not an empty row.
    expect(append).toHaveBeenCalledTimes(1);
    const [convId, role, text] = append.mock.calls[0];
    expect(convId).toBe("conv-1");
    expect(role).toBe("user");
    expect(String(text).length).toBeGreaterThan(0);
  });

  it("arms the alarm when bot is not paused", async () => {
    stubSettings();
    const { agent, storage } = makeAgent({ tier: "free" });
    stubConversations();

    await agent.ingest({
      channel: "telegram",
      channelUserId: "u1",
      text: "hola",
    });

    expect(storage.setAlarm).toHaveBeenCalledTimes(1);
  });

  it("re-arms the alarm when it did not get registered", async () => {
    stubSettings();
    const { agent, storage } = makeAgent({ tier: "free" });
    stubConversations();
    // The platform silently dropped the alarm: nothing is armed afterwards.
    storage.getAlarm.mockResolvedValue(null);

    await agent.ingest({
      channel: "telegram",
      channelUserId: "u1",
      text: "hola",
    });

    expect(storage.setAlarm).toHaveBeenCalledTimes(2);
  });

  it("processes almost immediately when a buffered message is stranded", async () => {
    stubSettings();
    const { agent, storage } = makeAgent({ tier: "free" });
    stubConversations();
    // A previous message never got processed because its alarm was lost.
    agent.setState({
      ...agent.state,
      pendingMessages: [{ text: "hola", receivedAt: Date.now() - 600_000 }],
    });

    const before = Date.now();
    await agent.ingest({
      channel: "telegram",
      channelUserId: "u1",
      text: "hola?",
    });

    const alarmAt = storage.setAlarm.mock.calls[0][0];
    expect(alarmAt - before).toBeLessThan(2_000);
  });
});
