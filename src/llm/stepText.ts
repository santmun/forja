// Lo que el modelo escribe ANTES de llamar una herramienta suele ser relleno
// ("Déjame revisar…"). El cliente lo recibe junto con el resultado, así que
// sobra; y al Blindaje le daba pretexto para frenar una respuesta correcta.
const ANNOUNCEMENT =
  /^(claro|perfecto|ok|va|sí|si|muy bien|con gusto|por supuesto|un momento|sure|of course|great|claro que sí)?[\s,.!¡]*(d[ée]jame|perm[íi]teme|dame un|voy a|un momento|ahora (mismo )?(reviso|busco|consulto|verifico)|let me|one moment|i'll (check|look)|deixa eu|vou (verificar|buscar|consultar))/i;
const MAX_ANNOUNCEMENT = 140;

/**
 * Une el texto de los pasos con una línea en blanco: el stream los entrega
 * pegados ("…el nuevo horario 💛Ya quedó anotado"). Con un solo trozo devuelve
 * null para dejar el original intacto.
 */
export function joinStepTexts(steps: any[] | undefined): string | null {
  const parts = (steps ?? [])
    .map((s) => ({
      text: typeof s?.text === "string" ? s.text.trim() : "",
      calledTool: (s?.toolCalls?.length ?? 0) > 0,
    }))
    .filter((p) => p.text);
  if (parts.length < 2) return null;
  const last = parts.length - 1;
  return parts
    .filter(
      (p, i) => i === last || !(p.calledTool && p.text.length <= MAX_ANNOUNCEMENT && ANNOUNCEMENT.test(p.text)),
    )
    .map((p) => p.text)
    .join("\n\n");
}
