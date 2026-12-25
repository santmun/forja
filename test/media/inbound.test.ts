import { describe, it, expect, vi, afterEach } from "vitest";
import { AUDIO_NOT_UNDERSTOOD, fetchInboundMedia, imageTurn, isMediaPlaceholder } from "../../src/media/inbound";

const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const CDN = "https://lookaside.fbsbx.com/x";
const stub = (res: Response) => {
  const mock = vi.fn(async (_u: any, _i?: any) => res);
  vi.stubGlobal("fetch", mock);
  return mock;
};
afterEach(() => vi.unstubAllGlobals());

describe("bajar archivos del cliente (issue 71)", () => {
  it("se identifica como navegador: Meta rechaza a quien no lo hace", async () => {
    const m = stub(new Response(JPG));
    await fetchInboundMedia(CDN);
    expect((m.mock.calls[0][1] as any).headers["User-Agent"]).toMatch(/Mozilla/);
  });

  it("una página HTML de error no es un archivo", async () => {
    stub(new Response("<html>", { headers: { "content-type": "text/html; charset=utf-8" } }));
    await expect(fetchInboundMedia(CDN)).rejects.toThrow("no_es_archivo");
  });

  it("la foto le llega al modelo en bytes, con su tipo real", async () => {
    stub(new Response(JPG, { headers: { "content-type": "application/octet-stream" } }));
    expect(await imageTurn("¿cuánto?", CDN)).toEqual({
      role: "user",
      content: [{ type: "image", image: JPG, mediaType: "image/jpeg" }, { type: "text", text: "¿cuánto?" }],
    });
  });

  it("si la foto no abre, el turno sigue con el texto", async () => {
    stub(new Response("no", { status: 403 }));
    expect((await imageTurn("quiero este", CDN)).content).toMatch(/^quiero este\n\[El cliente mandó una FOTO que no pudiste abrir/);
  });

  it("distingue avisos nuestros de texto del cliente", () => {
    expect(isMediaPlaceholder(`${AUDIO_NOT_UNDERSTOOD}\n${AUDIO_NOT_UNDERSTOOD}`)).toBe(true);
    expect(isMediaPlaceholder(`${AUDIO_NOT_UNDERSTOOD}\nhola?`)).toBe(false);
  });
});
