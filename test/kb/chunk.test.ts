import { describe, it, expect } from "vitest";
import { chunkContent, CHUNK_CHARS, MAX_CHUNKS, MAX_DOC_CHARS, MAX_FILE_CHUNKS } from "../../src/kb/chunk";

describe("chunkContent (F1: chunker compartido member/kb/ + panel)", () => {
  it("un texto corto queda como un solo chunk", () => {
    expect(chunkContent("Hola. Un párrafo corto.")).toEqual(["Hola. Un párrafo corto."]);
  });

  it("un párrafo largo se parte en varios chunks acotados a CHUNK_CHARS", () => {
    const chunks = chunkContent("a".repeat(CHUNK_CHARS + 500));
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= CHUNK_CHARS)).toBe(true);
  });

  it("respeta el tope de MAX_CHUNKS aunque el doc sea enorme", () => {
    const enorme = Array.from({ length: MAX_CHUNKS + 20 }, (_, i) =>
      `Párrafo ${i} `.repeat(200),
    ).join("\n\n");
    expect(chunkContent(enorme).length).toBeLessThanOrEqual(MAX_CHUNKS);
  });

  it("no pierde contenido de un documento válido aunque los párrafos no quepan juntos", () => {
    const content = Array.from({ length: 30 }, (_, i) =>
      `FAQ${String(i + 1).padStart(2, "0")}: ${"x".repeat(690)}!`,
    ).join("\n\n");
    expect(content.length).toBeLessThanOrEqual(MAX_DOC_CHARS);

    const chunks = chunkContent(content);
    expect(chunks.length).toBeLessThanOrEqual(MAX_CHUNKS);
    expect(chunks.every((c) => c.length <= CHUNK_CHARS)).toBe(true);
    expect(chunks.join("")).toBe(content);
  });

  it("compacta respetando un tope de chunks personalizado", () => {
    const content = Array.from({ length: 4 }, (_, i) =>
      `${i}: ${"texto ".repeat(110).trim()}`,
    ).join("\n\n");
    const chunks = chunkContent(content, 3);
    expect(chunks.length).toBeLessThanOrEqual(3);
    expect(chunks.every((c) => c.length <= CHUNK_CHARS)).toBe(true);
    expect(chunks.join("")).toBe(content);
  });

  it("no parte pares sustitutos al compactar un documento válido", () => {
    const plain = Array(30).fill("x".repeat(698)).join("\n\n");
    const content = plain.slice(0, 11_699) + "😀" + plain.slice(11_701);
    const chunks = chunkContent(content);
    expect(chunks.length).toBeLessThanOrEqual(MAX_CHUNKS);
    expect(chunks.every((c) => c.length <= CHUNK_CHARS)).toBe(true);
    expect(chunks.every((c) => !/[\uD800-\uDFFF]/u.test(c))).toBe(true);
    expect(chunks.join("")).toBe(content);
  });

  it("recompacta sin fronteras preferidas si el presupuesto es ajustado", () => {
    const plain = [900, 900, 900, 893].map((n) => "x".repeat(n)).join("\n\n");
    const withSpace = plain.slice(0, 1198) + " " + plain.slice(1199);
    const content = withSpace.slice(0, 2398) + "😀" + withSpace.slice(2400);
    const chunks = chunkContent(content, 3);
    expect(chunks.length).toBeLessThanOrEqual(3);
    expect(chunks.every((c) => c.length <= CHUNK_CHARS)).toBe(true);
    expect(chunks.every((c) => !/[\uD800-\uDFFF]/u.test(c))).toBe(true);
    expect(chunks.join("")).toBe(content);
  });

  it("rechaza el documento si no puede ocupar toda la capacidad sin partir un par sustituto", () => {
    const plain = [798, 798, 800].map((n) => "x".repeat(n)).join("\n\n");
    const content = plain.slice(0, 1199) + "😀" + plain.slice(1201);
    expect(content.length).toBe(2 * CHUNK_CHARS);
    expect(() => chunkContent(content, 2)).toThrow(/surrogate pair/i);
  });

  it("rechaza también un archivo de tamaño exacto que no cabe en cortes seguros", () => {
    const content = "x".repeat(CHUNK_CHARS - 1) + "😀" +
      "x".repeat(MAX_FILE_CHUNKS * CHUNK_CHARS - CHUNK_CHARS - 1);
    expect(content.length).toBe(MAX_FILE_CHUNKS * CHUNK_CHARS);
    expect(() => chunkContent(content, MAX_FILE_CHUNKS)).toThrow(/surrogate pair/i);
  });

  it("conserva el truncado seguro si el contenido sí supera el presupuesto total", () => {
    const content = "x".repeat(CHUNK_CHARS - 1) + "😀" +
      "x".repeat(CHUNK_CHARS);
    expect(content.length).toBeGreaterThan(2 * CHUNK_CHARS);
    const chunks = chunkContent(content, 2);
    expect(chunks).toHaveLength(2);
    expect(chunks.every((c) => c.length <= CHUNK_CHARS)).toBe(true);
    expect(chunks.every((c) => !/[\uD800-\uDFFF]/u.test(c))).toBe(true);
    expect(chunks.join("")).toBe(content.slice(0, 2 * CHUNK_CHARS - 1));
  });

  it("no parte pares sustitutos en un párrafo largo", () => {
    const content = "x".repeat(CHUNK_CHARS - 1) + "😀" + "y".repeat(10);
    const chunks = chunkContent(content);
    expect(chunks.every((c) => c.length <= CHUNK_CHARS)).toBe(true);
    expect(chunks.every((c) => !/[\uD800-\uDFFF]/u.test(c))).toBe(true);
    expect(chunks.join("")).toBe(content);
  });

  it("agrupa por fronteras de párrafo sin perder contenido", () => {
    const joined = chunkContent("Uno.\n\nDos.\n\nTres.").join(" ");
    expect(joined).toContain("Uno.");
    expect(joined).toContain("Tres.");
  });
});
