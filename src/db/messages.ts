import { Db } from "./client";

export type MessageRole = "user" | "assistant" | "tool" | "owner";

export interface Message {
  id: string;
  conversation_id: string;
  role: MessageRole;
  content: string;
  tool_calls: string | null;
  model_used: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  audio_seconds: number | null;
  image_count: number | null;
  created_at: number;
}

export interface AppendOptions {
  toolCalls?: unknown[];
  modelUsed?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  audioSeconds?: number;
  imageCount?: number;
  createdAt?: number;
}

/** Anthropic rejects empty text blocks; whitespace-only is equally poison. */
export function hasMessageText(content: string | null | undefined): boolean {
  return Boolean(content?.trim());
}

/** Drop blank rows before sending history to an LLM. */
export function usableHistory<T extends { content?: string | null }>(rows: T[]): T[] {
  return rows.filter((m) => hasMessageText(m.content));
}

/**
 * NOTAS INTERNAS — lo que el equipo le cuenta AL BOT y el cliente nunca ve. Se
 * guardan como mensaje del dueño con esta marca, para no confundirlas con algo
 * que sí se envió. Las notas viejas (sin marca) se siguen viendo como antes.
 */
export const MARCA_NOTA = "[[NOTA]]";

export function esNotaInterna(contenido: string): boolean {
  return contenido.startsWith(MARCA_NOTA);
}

export function sinMarcaNota(contenido: string): string {
  return esNotaInterna(contenido) ? contenido.slice(MARCA_NOTA.length).trim() : contenido;
}

/** Un mensaje guardado, como lo lee el modelo. Una nota interna no es algo que el bot dijo. */
export function paraElModelo(m: { role: string; content: string }): { role: "user" | "assistant"; content: string } {
  if (m.role === "owner" && esNotaInterna(m.content)) {
    return { role: "user", content: `(Nota interna del equipo. El cliente NO vio esto: ${sinMarcaNota(m.content)})` };
  }
  return { role: m.role === "owner" || m.role === "assistant" ? "assistant" : "user", content: m.content };
}

export class MessagesRepo {
  constructor(private readonly db: Db) {}

  async append(
    conversationId: string,
    role: MessageRole,
    content: string,
    opts: AppendOptions = {},
  ): Promise<string> {
    const id = crypto.randomUUID();
    const createdAt = opts.createdAt ?? Date.now();
    await this.db.run(
      `INSERT INTO messages (
        id, conversation_id, role, content, tool_calls, model_used,
        input_tokens, output_tokens, cached_input_tokens,
        audio_seconds, image_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        conversationId,
        role,
        content,
        opts.toolCalls ? JSON.stringify(opts.toolCalls) : null,
        opts.modelUsed ?? null,
        opts.inputTokens ?? null,
        opts.outputTokens ?? null,
        opts.cachedInputTokens ?? null,
        opts.audioSeconds ?? null,
        opts.imageCount ?? null,
        createdAt,
      ],
    );
    return id;
  }

  /**
   * Últimos N mensajes CON texto. Un turno que solo usó una herramienta
   * (pauseBot…) queda con content "" — sirve para costos y estadísticas, pero
   * los modelos rechazan bloques vacíos y no debe ocupar lugar en el historial.
   */
  async lastN(conversationId: string, n: number): Promise<Message[]> {
    // Dos mensajes pueden caer en el mismo milisegundo: rowid conserva el orden real.
    const rows = await this.db.all<Message>(
      `SELECT * FROM messages
       WHERE conversation_id = ? AND TRIM(content) <> ''
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
      [conversationId, n],
    );
    return rows.reverse();
  }

  async purgeOlderThan(cutoffMs: number): Promise<number> {
    const res = await this.db.run(
      "DELETE FROM messages WHERE created_at < ?",
      [cutoffMs],
    );
    return res.meta.changes ?? 0;
  }
}
