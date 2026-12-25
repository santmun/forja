import type { ModelMessage } from "ai";

/**
 * Única puerta para bajar un archivo que mandó el cliente: transcripción y
 * visión pasan por aquí.
 *
 * - User-Agent de navegador: la CDN de Meta (lookaside, cdninstagram) contesta
 *   una página HTML a los clientes que no lo traen.
 * - Una página HTML o JSON de error no cuenta como archivo.
 */

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  Accept: "image/avif,image/webp,image/apng,image/*,video/*,audio/*,*/*;q=0.8",
};

export class MediaFetchError extends Error {}

export interface InboundMedia {
  bytes: Uint8Array;
  mime: string;
}

/** Baja el archivo o lanza MediaFetchError con un motivo sin URL ni llave. */
export async function fetchInboundMedia(url: string, maxBytes = 25 * 1024 * 1024): Promise<InboundMedia> {
  const res = await fetch(url, { headers: BROWSER_HEADERS, redirect: "follow" });
  if (!res.ok) throw new MediaFetchError(`http_${res.status}`);
  const mime = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (mime === "text/html" || mime === "application/json") throw new MediaFetchError(`no_es_archivo (${mime})`);
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) throw new MediaFetchError("muy_grande");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!bytes.byteLength) throw new MediaFetchError("vacio");
  if (bytes.byteLength > maxBytes) throw new MediaFetchError("muy_grande");
  return { bytes, mime: mime || "application/octet-stream" };
}

/** Tipo real de una imagen por sus primeros bytes: el content-type a veces miente o falta. */
export function sniffImageMime(b: Uint8Array): string | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.slice(from, to));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (ascii(0, 3) === "GIF") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

// ── Avisos que guardamos cuando el archivo no se pudo leer ──────────────────
export const AUDIO_NOT_UNDERSTOOD = "(no pude entender el audio)";
export const AUDIO_EMPTY = "(audio sin transcripción)";
export const IMAGE_NOT_SEEN = "(no pude ver la imagen)";
export const IMAGE_NO_CAPTION = "(imagen sin caption)";

/** Se agrega al texto del turno cuando la foto no se pudo abrir. */
export const PHOTO_UNREADABLE_NOTE =
  "[El cliente mandó una FOTO que no pudiste abrir. Sigue la conversación con naturalidad: " +
  "pídele que te cuente qué se ve en ella y ofrécele ayuda concreta. No menciones fallas técnicas.]";

const OURS = new Set([AUDIO_NOT_UNDERSTOOD, AUDIO_EMPTY, IMAGE_NOT_SEEN, IMAGE_NO_CAPTION]);

/** ¿El mensaje guardado es solo un aviso nuestro, sin una palabra del cliente? */
export function isMediaPlaceholder(text: string): boolean {
  const lines = text
    .replace(/\[(?:IMAGE_URL|MEDIA|FILE): [^\]]*\]/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.every((l) => OURS.has(l));
}

/**
 * Mensaje del turno con la foto adentro, en bytes. Se manda en bytes y no como
 * enlace porque el proveedor de IA no puede abrir los de Meta.
 */
export async function imageTurn(text: string, imageUrl: string): Promise<ModelMessage> {
  try {
    const { bytes, mime } = await fetchInboundMedia(imageUrl);
    const mediaType = sniffImageMime(bytes) ?? (mime.startsWith("image/") ? mime : null);
    if (!mediaType) throw new MediaFetchError(`no_es_imagen (${mime})`);
    return {
      role: "user",
      content: [{ type: "image", image: bytes, mediaType }, ...(text ? [{ type: "text" as const, text }] : [])],
    };
  } catch (e) {
    console.warn(`[media] no pude abrir la foto: ${e instanceof MediaFetchError ? e.message : "error de red"}`);
    return { role: "user", content: `${text}\n${PHOTO_UNREADABLE_NOTE}`.trim() };
  }
}

/**
 * El texto como lo debe ver una persona: el marcador de la foto es interno. No
 * se pinta la imagen porque su enlace caduca y porque el texto lo escribe el
 * cliente: el panel cargaría cualquier dirección que él pusiera.
 */
export function visibleText(content: string): string {
  return content.replace(/^\[\[NOTA\]\]\s*/, "📝 ").replace(IMAGE_NO_CAPTION, "").replace(/\s*\[IMAGE_URL: ?[^\]]*\]/g, "\n📷 Foto").trim();
}
