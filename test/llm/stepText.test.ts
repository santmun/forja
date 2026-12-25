import { describe, it, expect } from "vitest";
import { joinStepTexts } from "../../src/llm/stepText";

const tool = [{ toolName: "x" }];
describe("joinStepTexts", () => {
  it("separa los textos que el stream entrega pegados", () => {
    expect(
      joinStepTexts([{ text: "Te propongo el nuevo horario 💛", toolCalls: tool }, { text: "Ya quedó anotado" }]),
    ).toBe("Te propongo el nuevo horario 💛\n\nYa quedó anotado");
  });
  it("quita el anuncio previo a la herramienta, no el contenido", () => {
    expect(
      joinStepTexts([{ text: "Claro, déjame revisar la agenda.", toolCalls: tool }, { text: "Hay lugar a las 5." }]),
    ).toBe("Hay lugar a las 5.");
  });
  it("si solo hubo un texto no toca nada, aunque sea un anuncio", () => {
    expect(joinStepTexts([{ text: "Déjame revisar.", toolCalls: tool }, { text: "" }])).toBeNull();
    expect(joinStepTexts([])).toBeNull();
  });
});
