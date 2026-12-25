const DEFAULT_MAX_CHUNKS = 3;

/**
 * Texto plano para el cliente. El widget web pinta los símbolos crudos y
 * WhatsApp usa *un* asterisco, no dos: **texto** se ve roto en todos lados. El
 * prompt ya pide texto plano; esto atrapa lo que al modelo se le escapa.
 */
export function stripMarkdown(text: string): string {
  return text
    .replace(/!?\[([^\]\n[]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) =>
      label.trim() === url ? url : `${label.trim()}: ${url}`)
    .replace(/\*\*([^\n]+?)\*\*/g, "$1")
    .replace(/(?<![\w/])__([^\n]+?)__(?!\w)/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^[ \t]*[-*]\s+/gm, "• ");
}

export function chunkReply(text: string, maxChunks: number = DEFAULT_MAX_CHUNKS): string[] {
  const cap = Math.max(1, Math.floor(maxChunks));
  const trimmed = stripMarkdown(text).trim();

  if (cap === 1) return [trimmed];

  // Try paragraph split first (explicit breaks win over length)
  const paras = trimmed.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (paras.length > 1 && paras.length <= cap) {
    return paras;
  }
  if (paras.length > cap) {
    // Keep the first cap-1 paragraphs, merge the tail into the last chunk
    const head = paras.slice(0, cap - 1);
    const tail = paras.slice(cap - 1).join("\n\n");
    return [...head, tail];
  }

  // Single paragraph — try sentence split
  // Con saltos de línea es una lista o un resumen: partirla la vuelve ilegible.
  if (trimmed.includes("\n")) return [trimmed];
  const sentences = trimmed.split(/(?<=[.!?])(?<!\b\d{1,2}\.)\s+/).filter(Boolean);
  if (sentences.length <= 1) return [trimmed];

  // Distribute sentences into <= cap groups
  const chunks: string[] = [];
  const perChunk = Math.ceil(sentences.length / cap);
  for (let i = 0; i < sentences.length; i += perChunk) {
    chunks.push(sentences.slice(i, i + perChunk).join(" "));
  }
  return chunks.slice(0, cap);
}
