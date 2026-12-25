// Búsqueda en el catálogo: palabras, no la frase literal. Antes "¿tienes
// galpones?" no encontraba "Galpón" porque se buscaba el texto tal cual.

export interface CatalogItem {
  name: string;
  price: number;
  description?: string;
  sku?: string;
}

// "sin" y "no" NO van aquí: quitarlas convierte "sin gluten" en "gluten" y
// devuelve justo lo contrario de lo que pidió el cliente.
const STOPWORDS = new Set(
  ("a al algo alguna algun algunos algunas con cual cuales cuanto cuanta cuantos cuantas cuesta cuestan de del donde " +
    "el ella en es esa ese eso esta este esto estan hay la las lo los me mi necesito o para por precio precios que quiero " +
    "busco se ser son su sus te tenes tengo tiene tienen tienes tu un una unas unos vale valen venden vendes y " +
    "an and any are do does for have how i is it much of price sell the to want with you your").split(" "),
);

function words(text: string): string[] {
  return (
    text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .match(/[a-z0-9]+/g) ?? []
  );
}

/** Iguala singular y plural: galpón/galpones, clase/clases, luz/luces. */
function stem(w: string): string {
  if (w.length <= 3) return w;
  if (w.endsWith("ces")) return w.slice(0, -3) + "z";
  return w.replace(/(es|s|e)$/, "");
}

const matches = (docWord: string, term: string) =>
  docWord === term || (term.length >= 3 && docWord.startsWith(term));

/** ¿Aparece `seq` seguido, en ese orden? */
function hasSequence(doc: string[], seq: string[]): boolean {
  for (let i = 0; i + seq.length <= doc.length; i++) {
    if (seq.every((t, j) => matches(doc[i + j], t))) return true;
  }
  return false;
}

/**
 * Devuelve los productos del más al menos parecido, y el TOTAL encontrado (para
 * que el bot no diga "tengo 5" cuando hay 12 y solo ve los primeros).
 */
export function searchCatalog<T extends CatalogItem>(
  items: readonly T[],
  query: string,
  limit = 5,
): { matches: T[]; total: number } {
  const sku = query.trim().toLowerCase();
  const exact = items.filter((p) => p.sku && p.sku.toLowerCase() === sku);
  if (exact.length) return { matches: exact.slice(0, limit), total: exact.length };

  const terms = words(query).filter((w) => !STOPWORDS.has(w)).map(stem);
  // "¿qué venden?": no nombró nada en particular.
  if (terms.length === 0) return { matches: items.slice(0, limit), total: items.length };

  // Lo que va después de "sin" tiene que estar negado también en la ficha.
  const negated = terms.flatMap((t, i) => (t === "sin" && terms[i + 1] ? [["sin", terms[i + 1]]] : []));
  const positive = terms.filter((t) => t !== "sin" && t !== "no");

  const scored = items
    .map((item) => {
      const name = words(item.name).map(stem);
      const doc = [...name, ...words(item.description ?? "").map(stem)];
      if (negated.some((seq) => !hasSequence(doc, seq))) return null;
      const hits = positive.filter((t) => doc.some((w) => matches(w, t)));
      if (hits.length === 0) return null;
      return {
        item,
        phrase: hasSequence(doc, terms),
        all: hits.length === positive.length,
        score: hits.length + 2 * positive.filter((t) => name.some((w) => matches(w, t))).length,
      };
    })
    .filter((r) => r !== null);

  // Si alguna ficha trae la frase completa, las que solo cruzan palabras sueltas
  // sobran: "apto crédito" no debe traer "apto profesional… sin crédito".
  const phrase = scored.filter((r) => r.phrase);
  const all = scored.filter((r) => r.all);
  const best = terms.length > 1 && phrase.length ? phrase : all.length ? all : scored;
  best.sort((a, b) => b.score - a.score);
  return { matches: best.slice(0, limit).map((r) => r.item), total: best.length };
}
