import { describe, it, expect, vi } from "vitest";

// Mock the member config import
vi.mock("../../member/config.local", () => ({
  catalog: [
    { name: "Concha", price: 25, description: "Pan dulce clásico" },
    { name: "Pan de muerto", price: 45, description: "Solo en temporada" },
  ],
}));

import { catalogQueryTool } from "../../src/tools/catalogQuery";
import { searchCatalog } from "../../src/tools/catalogSearch";

describe("catalogQueryTool", () => {
  it("returns matching products by fuzzy name", async () => {
    const tool = catalogQueryTool({} as any);
    const result = (await tool.execute!({ query: "concha" }, {} as any)) as {
      matches: { name: string; price: number; description?: string; sku?: string }[];
    };
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].name).toBe("Concha");
  });

  it("returns empty matches when nothing matches", async () => {
    const tool = catalogQueryTool({} as any);
    const result = (await tool.execute!({ query: "xyzabc" }, {} as any)) as {
      matches: { name: string; price: number; description?: string; sku?: string }[];
    };
    expect(result.matches).toHaveLength(0);
  });
});

describe("searchCatalog", () => {
  const p = (name: string, description = "", sku?: string) => ({ name, price: 1, description, sku });
  const names = (items: any[], q: string) => searchCatalog(items, q).matches.map((m) => m.name);

  it("plural, acentos y relleno: '¿tienes galpones?' encuentra Galpón", () => {
    const items = [p("Galpón norte"), p("Local centro"), p("Clase de yoga"), p("Luz de techo")];
    expect(names(items, "¿tienes galpones?")).toEqual(["Galpón norte"]);
    expect(names(items, "locales")).toEqual(["Local centro"]);
    expect(names(items, "clases")).toEqual(["Clase de yoga"]);
    expect(names(items, "luces")).toEqual(["Luz de techo"]);
  });

  it("'sin X' no devuelve los que sí tienen X", () => {
    const items = [p("A", "Paga expensas"), p("B", "Sin expensas, luminoso")];
    expect(names(items, "algo sin expensas")).toEqual(["B"]);
  });

  it("la frase completa gana a las palabras sueltas", () => {
    const items = [
      p("A", "Apto crédito"),
      p("B", "Apto profesional, financia el dueño sin crédito bancario"),
    ];
    expect(names(items, "apto crédito")).toEqual(["A"]);
  });

  it("dice cuántos hay aunque solo muestre 5, y el SKU exacto manda", () => {
    const items = Array.from({ length: 8 }, (_, i) => p(`Pan ${i}`, "", `PD-${i}`));
    const r = searchCatalog(items, "pan");
    expect(r.matches).toHaveLength(5);
    expect(r.total).toBe(8);
    expect(names(items, "pd-3")).toEqual(["Pan 3"]);
  });
});
