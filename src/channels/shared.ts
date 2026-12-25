export type ChannelId = "manychat" | "telegram" | "twilio" | "messenger" | "instagram" | "whatsapp";

export interface IncomingMessage {
  channel: ChannelId;
  channelUserId: string;
  displayName?: string;
  text?: string;
  audioUrl?: string;
  imageUrl?: string;
  isOwnerMessage?: boolean;
  receivedAt: number;
  rawPayload: unknown;
  /** Id del mensaje en el proveedor. Los canales reenvían el webhook si tardamos: sirve para no contestar dos veces. */
  providerMessageId?: string;
}

export interface OutgoingReply {
  channel: ChannelId;
  channelUserId: string;
  chunks: string[];
  interChunkDelayMs?: number;
  /**
   * Si es true, un rechazo del proveedor lanza en vez de solo loguearse.
   * El panel lo prende para no guardar como enviado un mensaje que no salió.
   * El bot y las campañas no lo prenden: un fallo ahí no debe tumbar el turno.
   */
  strict?: boolean;
}

/** Lo que el canal devuelve cuando el proveedor acepta el envío. */
export interface SendResult {
  /** Id del proveedor. En WhatsApp Cloud es el wamid. */
  providerMessageId?: string;
}

export interface ChannelAdapter {
  parseIncoming(request: Request, env: any): Promise<IncomingMessage>;
  sendReply(reply: OutgoingReply, env: any): Promise<SendResult | void>;
  showTyping?(channelUserId: string, env: any): Promise<void>;
}

/**
 * El update no es un mensaje de un cliente (mensaje editado, botón, el bot
 * entró a un grupo…). El webhook responde 200: con un 500 el canal lo reenvía
 * una y otra vez y atora los mensajes de verdad que vienen detrás.
 */
export class IgnoredUpdate extends Error {
  constructor(reason = "update ignorado") {
    super(reason);
    this.name = "IgnoredUpdate";
  }
}

/**
 * El proveedor rechazó el envío. Siempre se registra; con `strict` (el panel)
 * además lanza, para no guardar como enviado un mensaje que nunca salió.
 */
export async function reportSendFailure(label: string, res: Response, strict?: boolean): Promise<void> {
  const body = await res.text().catch(() => "");
  const detail = `${label} ${res.status}${body ? `: ${body.slice(0, 300)}` : ""}`;
  console.error(detail);
  if (strict) throw new Error(detail);
}
