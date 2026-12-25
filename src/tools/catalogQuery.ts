import { tool } from "ai";
import { z } from "zod";
import type { Env } from "../env";
import { catalog } from "../../member/config.local";
import { searchCatalog } from "./catalogSearch";

export function catalogQueryTool(_env: Env) {
  return tool({
    description:
      "Busca productos en el catálogo del negocio por nombre o palabras clave. Devuelve hasta 5 con su precio y `total`: cuántos hay en realidad. Si total es mayor que los que ves, dilo o pide más detalle.",
    inputSchema: z.object({
      query: z.string().min(1),
    }),
    execute: async ({ query }) => searchCatalog(catalog, query),
  });
}
