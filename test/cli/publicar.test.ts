import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { nodeViejo } from "../../cli/bin/cli.js";

const cli = readFileSync("cli/bin/cli.js", "utf8");

describe("instrucciones para publicar", () => {
  it("nunca manda a correr `pnpm deploy`: es otro comando de pnpm y falla", () => {
    expect(cli).not.toMatch(/pnpm deploy\b/);
  });

  it("al actualizar incluye la base de datos: una versión nueva puede traer tablas", () => {
    expect(cli).toContain("pnpm install && pnpm db:apply:remote && pnpm run deploy");
  });

  it("avisa cuando Node es más viejo de lo que pide Wrangler", () => {
    expect(nodeViejo("18.20.0")).toBe(true);
    expect(nodeViejo("22.18.0")).toBe(true);
    expect(nodeViejo("22.19.0")).toBe(false);
    expect(nodeViejo("26.7.0")).toBe(false);
  });
});
