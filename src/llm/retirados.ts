/**
 * Modelos que su proveedor ya apagó (o apaga el 14-ene-2027, caso GPT-4o/4.1)
 * → el reemplazo que recomienda ese mismo proveedor. Sin esto, un bot con el
 * modelo viejo guardado en el panel o en una variable deja de contestar el día
 * que lo apagan. Verificado el 2026-12-25 en las páginas de retiro de
 * Anthropic, OpenAI, xAI y Google.
 */
const REEMPLAZOS: Record<string, string> = {
  "claude-sonnet-4-5-20250929": "claude-sonnet-5",
  "claude-sonnet-4-5": "claude-sonnet-5",
  "claude-sonnet-4-20250514": "claude-sonnet-5",
  "claude-3-5-haiku-20241022": "claude-haiku-4-5-20251001",
  "gpt-4o": "gpt-6-luna",
  "gpt-4o-mini": "gpt-6-luna",
  "gpt-4.1": "gpt-6-luna",
  "gpt-4.1-mini": "gpt-6-luna",
  "gpt-5": "gpt-6-luna",
  "gpt-5-mini": "gpt-6-luna",
  "gpt-5-nano": "gpt-6-luna",
  "grok-4-fast-non-reasoning": "grok-4.3",
  "grok-3-mini": "grok-4.3",
  "grok-4": "grok-4.3",
  "gemini-2.5-flash": "gemini-3.5-flash-lite",
  "gemini-2.5-pro": "gemini-3.8-flash",
};

/** El modelo que de verdad se debe llamar: el mismo, o su reemplazo si ya no existe. */
export function modeloVigente(modelId: string): string {
  return REEMPLAZOS[modelId.trim()] ?? modelId;
}
