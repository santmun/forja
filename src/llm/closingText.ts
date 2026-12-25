import { generateText } from "ai";

/** Tools cuyo efecto ES callarse: después de usarlas no se le escribe nada al cliente. */
const SILENT_TOOLS = new Set(["pauseBot", "snoozeUser", "pauseSuspectedBot"]);

export function isSilentTurn(toolNames: string[]): boolean {
  return toolNames.some((t) => SILENT_TOOLS.has(t));
}

export interface ClosingToolResult {
  tool: string;
  output: string;
}

/**
 * El modelo a veces ejecuta una tool (capturar el prospecto, avisar al dueño) y
 * termina el turno sin escribirle nada al cliente, que se queda en visto. Aquí se
 * le pide SOLO la frase de cierre. Las tools ya corrieron: se le cuentan como
 * texto en vez de repetir el turno, que las ejecutaría dos veces.
 */
export async function writeClosingText(args: {
  model: any;
  system: any;
  messages: any[];
  toolNames: string[];
  toolResults: ClosingToolResult[];
}): Promise<{ text: string; usage: any }> {
  const hecho = args.toolResults.length
    ? args.toolResults.map((t) => `- ${t.tool}: ${t.output.slice(0, 2000)}`).join("\n")
    : args.toolNames.map((t) => `- ${t}`).join("\n");
  const r = await generateText({
    model: args.model,
    system: args.system,
    messages: [
      ...args.messages,
      {
        role: "user",
        content:
          `[Nota del sistema, el cliente no la ve. En este turno ya ejecutaste:\n${hecho}\n` +
          `Escribe ahora SOLO el mensaje para el cliente, en su idioma, breve y acorde a esos resultados. ` +
          `No menciones herramientas ni esta nota.]`,
      },
    ],
  });
  return { text: (r.text ?? "").trim(), usage: r.usage };
}
