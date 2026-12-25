import { Agent } from "agents";
import type { SystemModelMessage } from "ai";
import type { Env } from "./env";
import { Db } from "./db/client";
import { ConversationsRepo } from "./db/conversations";
import { MessagesRepo, usableHistory } from "./db/messages";
import { isPro } from "./config";
import { resolveAgentConfig } from "./settings-loader";
import { buildTools } from "./tools";
import {
  AUDIO_EMPTY,
  AUDIO_NOT_UNDERSTOOD,
  IMAGE_NO_CAPTION,
  PHOTO_UNREADABLE_NOTE,
  imageTurn,
} from "./media/inbound";
import { chunkReply, stripMarkdown } from "./replies/chunker";
import { pickAdapter } from "./replies/sender";
import { selectModel } from "./upgrade/modelSelector";
import type { Tier } from "./upgrade/modelSelector";
import { monthIaCostUsd, applyBudgetGuard } from "./budget";
import { CustomerFactsRepo } from "./db/facts";
import { temporalContext } from "./system-prompt";
import { createModel } from "./llm/provider";
import { formatLlmError } from "./llm/errorDetail";
import { runLlmTurn } from "./llm/runTurn";
import { llmFailureReply } from "./failureReply";
import { isSilentTurn, writeClosingText, type ClosingToolResult } from "./llm/closingText";
import { costOfUsage } from "./pricing";
import type { ChannelId } from "./channels/shared";
import { maskTelegramToken, unmaskTelegramToken } from "./telegramFiles";

export interface SupportAgentState {
  conversationId: string | null;
  channel: string;
  channelUserId: string;
  pendingMessages: { text: string; receivedAt: number }[];
  lastAlarmAt: number;
  lastUserLang: string;
  toolCallsInLast2Turns: number;
  lastSearchKbScore: number;
  imageRetryCount: number;
}

export interface AgentIncomingPayload {
  channel: string;
  channelUserId: string;
  displayName?: string;
  text?: string;
  audioUrl?: string;
  imageUrl?: string;
  isOwnerMessage?: boolean;
}

export class SupportAgent extends Agent<Env, SupportAgentState> {
  initialState: SupportAgentState = {
    conversationId: null,
    channel: "",
    channelUserId: "",
    pendingMessages: [],
    lastAlarmAt: 0,
    lastUserLang: "es",
    toolCallsInLast2Turns: 0,
    lastSearchKbScore: 1,
    imageRetryCount: 0,
  };

  /** Cola de turnos de esta conversación (ver processBuffer). Nunca rechaza. */
  private turnChain: Promise<void> = Promise.resolve();

  /**
   * Called by the Worker fetch handler when a webhook arrives for this user.
   * Buffers the message, schedules/resets an alarm.
   */
  async ingest(payload: AgentIncomingPayload): Promise<{ acknowledged: true }> {
    const db = new Db(this.env.DB);
    const convs = new ConversationsRepo(db);
    const conv = await convs.getOrCreate(
      payload.channel,
      payload.channelUserId,
      payload.displayName,
    );
    this.setState({
      ...this.state,
      channel: payload.channel,
      channelUserId: payload.channelUserId,
      conversationId: conv.id,
    });

    // Un mensaje de isOwnerMessage NO pausa el bot. Ese flag solo lo pone
    // Telegram cuando quien escribe es OWNER_TELEGRAM_CHAT_ID, y en un chat 1 a 1
    // el dueño no puede escribir en el hilo de un cliente: siempre es el dueño
    // PROBANDO su bot. Pausar ahí creaba un ciclo (reanudar → probar → pausa).
    // Tomar el control de verdad se hace desde el panel (responder o Pausar).

    // Media is processed BEFORE the pause checks on purpose: a paused
    // conversation still has to leave the customer's message in the panel, and
    // it has to be readable there — the transcript of a voice note, not
    // "(audio)".
    const { processedText, hasImage } = await this.processMedia(payload);

    // Conversation paused (a human took over): the bot stays silent, but the
    // customer's message MUST still be recorded. Otherwise it never shows up in
    // the dashboard and the team has no way to see what it is supposed to
    // answer by hand — which is the whole point of pausing.
    //
    // Seen in production on 2026-07-29: a teammate replied from his own phone
    // while the conversation was paused and his message never reached the
    // dashboard.
    if (await convs.isPaused(conv.id)) {
      await this.recordWithoutReplying(db, conv.id, processedText);
      return { acknowledged: true };
    }

    // Guardrail anti-spam: el mismo mensaje por 3ª vez entre los últimos 5 →
    // la conversación descansa 1 hora, sin respuesta y sin gastar LLM.
    if (payload.text && !payload.audioUrl && !payload.imageUrl) {
      try {
        const { isRepeatSpam, SPAM_SNOOZE_MS, isOverDailyCap, DAILY_CAP_SNOOZE_MS, DAILY_CAP_MESSAGE, REPEAT_PAUSE_MESSAGE } =
          await import("./spam");
        if (await isRepeatSpam(db, conv.id, payload.text)) {
          await convs.setPausedUntil(conv.id, Date.now() + SPAM_SNOOZE_MS);
          await this.recordWithoutReplying(db, conv.id, processedText);
          // Quien repite casi nunca es un bot: es alguien con prisa que cree que
          // no lo leyeron. Se le avisa y queda un ticket para que alguien lo tome.
          try {
            const channel = payload.channel as ChannelId;
            await new MessagesRepo(db).append(conv.id, "assistant", REPEAT_PAUSE_MESSAGE);
            await pickAdapter(channel).sendReply(
              { channel, channelUserId: payload.channelUserId, chunks: [REPEAT_PAUSE_MESSAGE] },
              this.env,
            );
            const { handoffHumanTool } = await import("./tools/handoffHuman");
            await (handoffHumanTool(this.env, () => conv.id) as any).execute({
              reason: "mensajes repetidos",
              summary: `Mandó varias veces "${payload.text.slice(0, 120)}" y el bot quedó en pausa 1 hora. Puede ser alguien con prisa: contéstale tú si hace falta.`,
              category: "other",
            });
          } catch (e) {
            console.warn("[spam-guard] aviso o ticket falló:", e);
          }
          console.warn(`[spam-guard] conv ${conv.id} en cooldown 1h (mensaje repetido)`);
          return { acknowledged: true };
        }
        // Tope diario de turnos: despedida amable UNA vez + descanso 12h. La
        // pausa garantiza que no se repita (los siguientes mensajes mueren en
        // isPaused antes de llegar aquí).
        if (await isOverDailyCap(db, conv.id)) {
          await convs.setPausedUntil(conv.id, Date.now() + DAILY_CAP_SNOOZE_MS);
          await this.recordWithoutReplying(db, conv.id, processedText);
          await new MessagesRepo(db).append(conv.id, "assistant", DAILY_CAP_MESSAGE);
          const channel = payload.channel as ChannelId;
          await pickAdapter(channel).sendReply(
            { channel, channelUserId: payload.channelUserId, chunks: [DAILY_CAP_MESSAGE] },
            this.env,
          );
          console.warn(`[spam-guard] conv ${conv.id} tope diario de turnos → descanso 12h`);
          return { acknowledged: true };
        }
      } catch (e) {
        // El guard es un extra, nunca la ruta crítica: si falla, se responde normal.
        console.warn("[spam-guard] check failed:", e);
      }
    }

    // Resolve effective config (D1 settings overlaid on env defaults).
    // We need at least bot_paused (to decide whether to reply) and the buffer.
    const cfg = await resolveAgentConfig(this.env, []);

    // Bot apagado desde el panel: el mensaje se registra (el dueño lo tiene que
    // poder leer) y no se responde. No entra al buffer: ya quedó en D1, y al
    // reanudar se guardaría por segunda vez.
    if (cfg.botPaused) {
      await this.recordWithoutReplying(db, conv.id, processedText);
      return { acknowledged: true };
    }

    // Append to buffer (we always persist the client's message)
    const pending = [
      ...this.state.pendingMessages,
      { text: processedText, receivedAt: Date.now() },
    ];
    this.setState({
      ...this.state,
      pendingMessages: pending,
      imageRetryCount: hasImage ? 0 : this.state.imageRetryCount,
    });

    // Schedule buffer processing via the agents SDK scheduler.
    // The SDK overrides alarm() to dispatch named callbacks from its
    // cf_agents_schedules table, so raw ctx.storage.setAlarm() alone won't
    // invoke our code. We upsert a fixed 'msg-buffer' row (so rapid messages
    // debounce to a single fire) and set the raw alarm as the trigger.
    // Rescue for stranded messages: a Cloudflare alarm can silently fail to
    // fire. When that happens the customer's message sits in the buffer until
    // they write again — we saw a real customer wait 11 minutes before typing
    // "Hola?". If the oldest buffered message is already older than 2x the
    // normal wait, don't wait a whole buffer window again: process almost
    // immediately.
    const oldestAt = pending[0]?.receivedAt ?? Date.now();
    const hasStranded = Date.now() - oldestAt > cfg.bufferMs * 2;
    const alarmAt = Date.now() + (hasStranded ? 500 : cfg.bufferMs);
    const alarmAtSec = Math.floor(alarmAt / 1000);
    this.sql`
      INSERT OR REPLACE INTO cf_agents_schedules
        (id, callback, payload, type, time, created_at)
      VALUES
        ('msg-buffer', 'processBuffer', '{}', 'delayed', ${alarmAtSec}, unixepoch())
    `;
    await this.ctx.storage.setAlarm(alarmAt);
    // Cheap guard against the lost alarm: if it didn't get registered, retry
    // once and leave a trace in the log.
    if ((await this.ctx.storage.getAlarm()) === null) {
      console.error("[ingest] alarm was not armed — retrying");
      await this.ctx.storage.setAlarm(alarmAt);
    }
    this.setState({ ...this.state, lastAlarmAt: alarmAt });

    return { acknowledged: true };
  }

  /**
   * Audio → transcription, image → Pro-gated multimodal marker.
   *
   * Extracted from ingest() so the paused paths can record a READABLE message:
   * the transcript of the voice note, not a placeholder.
   */
  private async processMedia(
    payload: AgentIncomingPayload,
  ): Promise<{ processedText: string; hasImage: boolean }> {
    let processedText = payload.text ?? "";
    let hasImage = false;

    if (payload.audioUrl) {
      try {
        const { transcribeAudio } = await import("./media/transcribe");
        const result = await transcribeAudio(payload.audioUrl, this.env);
        processedText = result.text || AUDIO_EMPTY;
      } catch (e) {
        console.error("[ingest] transcription failed:", e);
        processedText = AUDIO_NOT_UNDERSTOOD;
      }
    }

    if (payload.imageUrl) {
      hasImage = true;
      // Pro-only: if free tier, strip the image and inform the bot owner-side
      if (!isPro(this.env)) {
        processedText =
          (processedText || "") +
          "\n(El cliente mandó una imagen, pero tu plan no soporta análisis de imágenes.)";
      } else {
        processedText =
          (processedText || IMAGE_NO_CAPTION) +
          // MASKED: a Telegram file URL carries the bot token inside, and this
          // marker gets persisted in D1 (and shown in the dashboard, and
          // included in exports). See src/telegramFiles.ts.
          `\n[IMAGE_URL: ${maskTelegramToken(payload.imageUrl)}]`;
      }
    }

    return { processedText, hasImage };
  }

  /**
   * The bot is not going to answer this one, but the customer's message still
   * has to end up in the dashboard so a human can pick it up.
   *
   * Best-effort on purpose: if D1 hiccups, the webhook must not fail — losing
   * the record is bad, returning an error to the channel is worse.
   */
  private async recordWithoutReplying(
    db: Db,
    conversationId: string,
    text: string,
  ): Promise<void> {
    if (!text.trim()) return;
    try {
      await new MessagesRepo(db).append(conversationId, "user", text);
      // Sin esto la conversación no sube en la bandeja y nadie ve que escribió.
      await new ConversationsRepo(db).touchLastMessage(conversationId);
    } catch (e) {
      console.error("[ingest] could not record the message while paused:", e);
    }
  }

  /**
   * Called by the agents SDK scheduler when the msg-buffer task fires.
   * Drains the buffer (keeps burst coalescing) and detaches the LLM turn
   * from the alarm lock — see `runBufferedTurn`.
   */
  async processBuffer(): Promise<void> {
    const buffered = [...this.state.pendingMessages];
    this.setState({ ...this.state, pendingMessages: [] });
    if (buffered.length === 0) return;

    const combined = buffered.map((m) => m.text).join("\n").trim();
    if (!combined) return;

    // agents@0.1.x runs scheduled callbacks from constructor `alarm()` inside
    // `ctx.blockConcurrencyWhile`. Cloudflare cancels that after ~30s and
    // resets the DO — a tool-heavy LLM turn dies with no reply and no DB row.
    // https://github.com/cloudflare/agents/issues/600
    // Drain first (above) so a second fire sees an empty buffer; run the turn
    // via waitUntil so the lock is released immediately.
    //
    // Fuera del candado ya nada serializa los turnos: si el cliente escribe
    // mientras se genera la respuesta anterior, el segundo turno espera su
    // vez. Sin la cadena, los dos corren a la vez y las respuestas se cruzan.
    const work = this.turnChain.then(() => this.runBufferedTurn(combined));
    this.turnChain = work;
    if (typeof this.ctx.waitUntil === "function") {
      this.ctx.waitUntil(work);
      return;
    }
    await work;
  }

  /**
   * LLM turn for already-drained buffer text. Public so tests can await it
   * when they want the result instead of flushing `waitUntil`.
   */
  async runBufferedTurn(combined: string): Promise<void> {
    try {
      await this.runBufferedTurnInner(combined);
    } catch (e: unknown) {
      console.error("[SupportAgent.runBufferedTurn] unhandled:", formatLlmError(e));
    }
  }

  /**
   * Aviso INMEDIATO al dueño: un cliente real se quedó sin respuesta. El
   * watchdog solo alerta con 3+ fallos en 30 min; con 1 o 2 nadie se enteraba.
   */
  private async notifyUnanswered(convId: string, lastUserText: string): Promise<void> {
    try {
      const { notifyOwner } = await import("./tools/handoffHuman");
      const lastUser = lastUserText
        .replace(/\[IMAGE_URL: [^\]]+\]/g, "[foto]")
        .replace(/\s+/g, " ")
        .trim();
      await notifyOwner(this.env, {
        reason: "el bot no pudo responder",
        summary:
          `Cliente ${this.state.channelUserId} (${this.state.channel}) se quedó esperando. ` +
          `Escribió: "${lastUser.slice(0, 200)}". Contéstale tú desde el panel.`,
        ticketId: `fallo-${convId}`,
      });
    } catch (e) {
      console.error("[SupportAgent] aviso de fallo al dueño falló:", e);
    }
  }

  /** Guarda el mensaje del cliente; si D1 tropieza, un segundo intento. */
  private async guardarDelCliente(msgs: MessagesRepo, convId: string, text: string): Promise<string | null> {
    for (let intento = 1; ; intento++) {
      try {
        return await msgs.append(convId, "user", text);
      } catch (e) {
        console.error(`[SupportAgent] no se guardó el mensaje del cliente (intento ${intento}):`, e);
        if (intento === 2) return null;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }

  private async runBufferedTurnInner(combined: string): Promise<void> {
    const db = new Db(this.env.DB);
    const msgs = new MessagesRepo(db);
    const convs = new ConversationsRepo(db);
    const convId = this.state.conversationId;
    if (!convId) {
      console.warn("[SupportAgent.processBuffer] no conversation_id in state");
      return;
    }

    // Persist user message
    const guardado = (await this.guardarDelCliente(msgs, convId, combined)) !== null;
    await convs.touchLastMessage(convId).catch((e) => console.warn("[SupportAgent] touchLastMessage:", e));

    // Alguien tomó el control mientras el mensaje esperaba en el buffer: queda
    // registrado para el humano y el bot no se mete.
    if (await convs.isPaused(convId).catch(() => false)) return;

    // Load history (last 20). Skip blank rows: a prior tool-only turn may have
    // persisted role=assistant content="" and Anthropic rejects empty blocks.
    // Si D1 falla aquí, se contesta sin memoria: es mejor que dejarlo en visto.
    const leido = await msgs.lastN(convId, 20).catch((e) => {
      console.error("[SupportAgent] no se pudo leer el historial:", e);
      return null;
    });
    const history = usableHistory(leido ?? []);
    if (!guardado || !leido) {
      history.push({ role: "user", content: combined } as (typeof history)[number]);
    }
    const aiMessages: any[] = history.slice(0, -1).map((m) => ({
      role: (m.role === "tool"
        ? "user"
        : m.role === "owner"
          ? "assistant"
          : m.role) as "user" | "assistant",
      content: m.content,
    }));
    // Build the LAST user message multimodal-aware: if it carries an
    // [IMAGE_URL: ...] marker AND we're on the Pro tier, attach the image.
    const lastUserMsg = history[history.length - 1];
    if (lastUserMsg) {
      const imgMatch = lastUserMsg.content.match(/\[IMAGE_URL: (.+?)\]/);
      if (imgMatch && isPro(this.env)) {
        // The token was masked before storing; it goes back in only here, to
        // fetch the file. It never leaves this call.
        const imageUrl = unmaskTelegramToken(
          imgMatch[1],
          this.env.TELEGRAM_BOT_TOKEN,
        );
        const cleanText = lastUserMsg.content
          .replace(/\n?\[IMAGE_URL: .+?\]/, "")
          .trim();
        aiMessages.push(await imageTurn(cleanText, imageUrl));
      } else {
        aiMessages.push({ role: "user", content: lastUserMsg.content });
      }
    }

    // Build tools registry (tier-gated in buildTools)
    const tools = buildTools({
      env: this.env,
      getConversationId: () => convId,
    });
    const toolNames = Object.keys(tools);

    // Resolve effective config (D1 settings overlaid on env defaults).
    const cfg = await resolveAgentConfig(this.env, toolNames);

    // Honor the dashboard's tool toggles: the prompt already only advertises
    // enabled tools (settings-loader), so the registry must match.
    const enabledTools = Object.fromEntries(
      Object.entries(tools).filter(([name]) => cfg.enabledToolNames.includes(name)),
    );

    // Select tier: honor an explicit override, otherwise auto-select. The active
    // provider (Anthropic default | OpenAI) maps the tier to a concrete model id.
    let tier: Tier =
      cfg.modelOverride === "haiku"
        ? "fast"
        : cfg.modelOverride === "sonnet"
          ? "smart"
          : selectModel({
              toolCallsInLast2Turns: this.state.toolCallsInLast2Turns,
              lastUserText: combined,
              lastUserLang: this.env.BOT_LANGUAGE,
              hasImage: false,
              imageRetryCount: this.state.imageRetryCount,
              lastSearchKbScore: this.state.lastSearchKbScore,
            });

    // Budget guard: at/over the monthly AI budget the bot keeps answering but
    // only on the cheap tier (never goes silent over money).
    if (cfg.monthlyBudgetUsd !== undefined && tier !== "fast") {
      const spent = await monthIaCostUsd(db);
      const guard = applyBudgetGuard(tier, spent, cfg.monthlyBudgetUsd);
      if (guard.downgraded) {
        console.warn(
          `[SupportAgent] monthly budget reached ($${spent.toFixed(2)}/$${cfg.monthlyBudgetUsd}) — downgrading to fast tier`,
        );
      }
      tier = guard.tier;
    }

    const { model, modelId, supportsPromptCache } = createModel(this.env, tier, cfg.llm);

    // Cache the (large, stable) system prompt with an ephemeral cache breakpoint.
    // Only the system block is cached — messages change every turn. Cache hits
    // show up in usage.cachedInputTokens (read below for cost accounting).
    // Prompt caching is Anthropic-only; on OpenAI we send the plain system block.
    const system: SystemModelMessage[] = [
      {
        role: "system",
        content: cfg.systemPrompt,
        ...(supportsPromptCache
          ? { providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } }
          : {}),
      },
      { role: "system", content: temporalContext(this.env) },
    ];

    // Customer memory (flywheel): facts extracted by the insights analyzer are
    // injected as a small UNCACHED system block, so a returning customer is
    // greeted by a bot that remembers them. The big prompt above stays cached.
    // Memory is an enhancement, never the critical path: if the lookup fails,
    // the reply still goes out.
    try {
      const facts = await new CustomerFactsRepo(db).forConversation(convId, 8);
      if (facts.length > 0) {
        system.push({
          role: "system",
          content: `<cliente>\nLo que ya sabes de este cliente (de conversaciones pasadas):\n${facts
            .map((f) => `- ${f.fact}`)
            .join("\n")}\n</cliente>`,
        });
      }
    } catch (e) {
      console.warn("[SupportAgent] customer facts lookup failed:", e);
    }

    let assistantText = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let toolCallCount = 0;
    let toolCallsMade: { toolName: string; input: unknown }[] = [];
    let toolResults: ClosingToolResult[] = [];
    let usedModelId = modelId;
    let usedModel: any = model;

    // Corre el loop del LLM con un modelo dado; deja los resultados en las vars.
    const attempt = async (m: any) => {
      const turn = await runLlmTurn({
        model: m,
        system,
        messages: aiMessages,
        tools: enabledTools,
        stopWhen: ({ steps }) => steps.length >= 6,
        ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
      });
      // Un error del proveedor A MITAD del stream no llega como excepción: el
      // stream solo termina, sin texto y sin tools. Tratarlo como fallo activa
      // el failover de abajo; sin esto el cliente recibía un mensaje en blanco.
      if (!turn.text.trim() && turn.toolCallCount === 0) {
        throw new Error("el modelo terminó sin texto ni tools (posible error del proveedor)");
      }
      assistantText = turn.text;
      usedModel = m;
      inputTokens = turn.inputTokens;
      outputTokens = turn.outputTokens;
      cachedTokens = turn.cachedTokens;
      toolCallCount = turn.toolCallCount;
      // Persist what the agent DID (not just what it said): tool name + input,
      // feeding the dashboard's thread chips, stats and the Mi Agente counters.
      toolCallsMade = turn.toolCallsMade;
      toolResults = turn.toolResults;
    };

    try {
      await attempt(model);
    } catch (e: any) {
      // FAILOVER con backoff: en ráfagas (historias) el primario suele dar un
      // rate-limit TRANSITORIO — esperar con jitter y reintentar resuelve la
      // mayoría; si no, se prueba el proveedor alterno (también con un segundo
      // intento). El jitter des-sincroniza mensajes que llegaron en el mismo
      // segundo. El bot no puede quedarse mudo el día del evento.
      console.error("[SupportAgent.processBuffer] streamText failed:", formatLlmError(e));
      const backoff = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const { fallbackModel } = await import("./llm/provider");
      const primary = createModel(this.env, tier, cfg.llm);
      const fb = fallbackModel(this.env, tier, primary.provider);
      let ok = false;

      await backoff(2000 + Math.floor(Math.random() * 1500));
      try {
        await attempt(model);
        ok = true;
      } catch (e1: any) {
        console.error("[SupportAgent.processBuffer] primary retry failed:", formatLlmError(e1));
      }

      if (!ok && fb) {
        console.warn(
          `[SupportAgent] failover ${primary.provider} → ${fb.provider}/${fb.modelId}`,
        );
        try {
          await attempt(fb.model);
          usedModelId = fb.modelId;
          ok = true;
        } catch (e2: any) {
          console.error("[SupportAgent.processBuffer] fallback failed:", formatLlmError(e2));
          await backoff(2500 + Math.floor(Math.random() * 1500));
          try {
            await attempt(fb.model);
            usedModelId = fb.modelId;
            ok = true;
          } catch (e3: any) {
            console.error("[SupportAgent.processBuffer] fallback retry failed:", formatLlmError(e3));
          }
        }
      }

      // Turno con FOTO: si ningún modelo pudo con el mensaje multimodal (la
      // imagen no se pudo descargar, el modelo no tiene visión, el proveedor la
      // rechazó), el turno sigue con PURO TEXTO. El cliente casi siempre
      // escribió algo junto a la foto ("quiero info de esta propiedad"): con
      // eso el bot puede conversar y preguntar qué muestra la foto, en vez de
      // tumbar el turno completo por la imagen.
      if (!ok) {
        const last: any = aiMessages[aiMessages.length - 1];
        if (Array.isArray(last?.content)) {
          const textPart = last.content.find((p: any) => p?.type === "text");
          aiMessages[aiMessages.length - 1] = {
            role: "user",
            content:
              `${textPart?.text ?? ""}\n${PHOTO_UNREADABLE_NOTE}`.trim(),
          };
          try {
            await attempt(model);
            ok = true;
            console.warn("[SupportAgent] turno con foto rescatado en modo solo-texto");
          } catch (eTxt: any) {
            console.error("[SupportAgent] reintento solo-texto falló:", formatLlmError(eTxt));
          }
        }
      }

      if (!ok) {
        assistantText = llmFailureReply(this.env.BOT_LANGUAGE);
        await this.notifyUnanswered(convId, combined);
      }
    }

    // Usó tools pero no le escribió nada al cliente: se pide la frase de cierre.
    // Si la tool era justo para callarse (pauseBot, snoozeUser), se respeta.
    const toolNamesUsed = toolCallsMade.map((t) => t.toolName);
    if (!assistantText.trim() && toolNamesUsed.length > 0 && !isSilentTurn(toolNamesUsed)) {
      try {
        const closing = await writeClosingText({
          model: usedModel,
          system,
          messages: aiMessages,
          toolNames: toolNamesUsed,
          toolResults,
        });
        assistantText = closing.text;
        inputTokens += closing.usage?.inputTokens ?? 0;
        outputTokens += closing.usage?.outputTokens ?? 0;
        cachedTokens += closing.usage?.cachedInputTokens ?? 0;
      } catch (e) {
        console.error("[SupportAgent] frase de cierre falló:", formatLlmError(e));
      }
      if (!assistantText.trim()) {
        assistantText = llmFailureReply(this.env.BOT_LANGUAGE);
        await this.notifyUnanswered(convId, combined);
      }
    }

    // Un turno que solo usó una herramienta se guarda con texto vacío: conserva
    // su costo y sus chips en el panel. lastN() lo salta, así que no vuelve al
    // modelo como bloque vacío.
    const replyText = stripMarkdown(assistantText).trim();
    // Si no se puede guardar, la respuesta sale igual: ya está pagada y el cliente espera.
    await msgs.append(convId, "assistant", replyText, {
      modelUsed: usedModelId,
      inputTokens,
      outputTokens,
      cachedInputTokens: cachedTokens,
      toolCalls: toolCallsMade.length > 0 ? toolCallsMade : undefined,
    }).catch((e) => console.error("[SupportAgent] no se guardó la respuesta:", e));

    // Update state for next turn
    this.setState({
      ...this.state,
      toolCallsInLast2Turns: toolCallCount,
    });

    // Nothing to say — don't send an empty chunk (Telegram 400s on it).
    if (!replyText) {
      console.log(
        `[SupportAgent.processBuffer] tool-only turn, no reply sent, model=${usedModelId}, cost=$${costOfUsage(
          usedModelId,
          { input: inputTokens, cached: cachedTokens, output: outputTokens },
        ).toFixed(5)}`,
      );
      return;
    }

    // Chunk + send via the channel adapter
    const chunks = chunkReply(replyText, cfg.maxChunks);
    const channel = this.state.channel as ChannelId;
    const adapter = pickAdapter(channel);
    await adapter.sendReply(
      {
        channel,
        channelUserId: this.state.channelUserId,
        chunks,
        interChunkDelayMs: cfg.interChunkDelayMs,
      },
      this.env,
    );

    console.log(
      `[SupportAgent.processBuffer] sent ${chunks.length} chunks, model=${usedModelId}, cost=$${costOfUsage(
        usedModelId,
        { input: inputTokens, cached: cachedTokens, output: outputTokens },
      ).toFixed(5)}`,
    );
  }
}
