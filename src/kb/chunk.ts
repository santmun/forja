/**
 * Chunking compartido del KB. Lo usan las DOS fuentes de KB para que troceen
 * IGUAL (mismo tamaño y límites), y no haya una calidad de retrieval para los
 * docs del panel y otra para los archivos de member/kb/:
 *   - kb/docs.ts        → docs editables desde /admin/kb (D1 kb_docs)
 *   - scripts/generate-fixtures.ts → archivos de member/kb/ (build-time)
 *
 * Sin dependencias (funciones puras de string): seguro de importar tanto en el
 * worker como en el script de build (tsx).
 */

/** Máximo de caracteres por doc del PANEL — acota los chunks (≤ MAX_CHUNKS). */
export const MAX_DOC_CHARS = 24_000;
export const CHUNK_CHARS = 1_200;
/** Tope de chunks de un doc del PANEL (input acotado a MAX_DOC_CHARS). */
export const MAX_CHUNKS = 24;
/** Tope para un ARCHIVO de member/kb/ — referencia curada que puede ser grande
 *  (p. ej. un PDF de decenas de páginas). Alto para no truncar contenido, pero
 *  acotado para no disparar el costo de embeddings con un archivo patológico. */
export const MAX_FILE_CHUNKS = 500;

/** El texto cabe nominalmente, pero no en cortes UTF-16 válidos. */
export class ChunkCapacityError extends RangeError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ChunkCapacityError";
  }
}

/** Retrocede una unidad UTF-16 si el corte separa un par sustituto. */
function safeCut(text: string, cut: number): number {
  const before = text.charCodeAt(cut - 1);
  const after = text.charCodeAt(cut);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
    ? cut - 1
    : cut;
}

function hardSplit(text: string, cap = Infinity): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length && chunks.length < cap;) {
    const end = safeCut(text, Math.min(i + CHUNK_CHARS, text.length));
    chunks.push(text.slice(i, end));
    i = end;
  }
  return chunks;
}

/** Parte el contenido en piezas de ≤CHUNK_CHARS, priorizando fronteras de párrafo.
 *  `maxChunks` acota el total (24 para docs del panel; alto para archivos).
 *  Si el texto cabe nominalmente pero no con cortes Unicode válidos, lanza
 *  ChunkCapacityError; los textos que superan el presupuesto se truncan. */
export function chunkContent(content: string, maxChunks: number = MAX_CHUNKS): string[] {
  const paras = content.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };
  for (const p of paras) {
    if (p.length > CHUNK_CHARS) {
      push();
      for (const chunk of hardSplit(p)) chunks.push(chunk);
      continue;
    }
    if (current.length + p.length + 2 > CHUNK_CHARS) push();
    current = current ? `${current}\n\n${p}` : p;
  }
  push();
  // Dentro del presupuesto total, las fronteras de párrafo no deben provocar
  // truncado: compacta solo cuando el particionado natural supera el tope.
  // Reserva capacidad para el texto restante antes de elegir otra frontera.
  const cap = Math.floor(maxChunks);
  const text = paras.join("\n\n");
  if (chunks.length > cap && text.length <= cap * CHUNK_CHARS) {
    const packed: string[] = [];
    let remaining = text;
    while (remaining.length > CHUNK_CHARS) {
      const minCut = Math.max(
        1,
        remaining.length - (cap - packed.length - 1) * CHUNK_CHARS,
        Math.ceil(CHUNK_CHARS / 2),
      );
      const paragraph = remaining.lastIndexOf("\n\n", CHUNK_CHARS - 2);
      const word = remaining.lastIndexOf(" ", CHUNK_CHARS - 1);
      const cut = paragraph >= 0 && paragraph + 2 >= minCut
        ? paragraph + 2
        : word >= 0 && word + 1 >= minCut
          ? word + 1
          : safeCut(remaining, CHUNK_CHARS);
      // Si el corte seguro no deja capacidad suficiente, vuelve a empaquetar
      // desde el principio con cortes máximos seguros. Un par sustituto puede
      // hacer imposible ocupar exactamente todo el presupuesto. No descartes
      // contenido silenciosamente de un texto que cabe nominalmente.
      if (cut < minCut) {
        const hardPacked = hardSplit(text, cap);
        if (hardPacked.reduce((size, chunk) => size + chunk.length, 0) !== text.length) {
          throw new ChunkCapacityError(
            `Cannot fit ${text.length} UTF-16 units into ${cap} chunks of ${CHUNK_CHARS} without splitting a surrogate pair. Split the source into smaller documents.`,
          );
        }
        return hardPacked;
      }
      packed.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut);
    }
    if (remaining) packed.push(remaining);
    return packed;
  }
  return chunks.slice(0, maxChunks);
}
