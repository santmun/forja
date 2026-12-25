// USD per million tokens. Update when providers adjust pricing.
export const PRICING = {
  haiku: {
    input: 1.00,
    cacheRead: 0.10,
    output: 5.00,
  },
  sonnet: {
    input: 3.00,
    cacheRead: 0.30,
    output: 15.00,
  },
  // OpenAI alternative (defaults mapped in src/llm/provider.ts).
  "gpt-4o-mini": {
    input: 0.15,
    cacheRead: 0.075,
    output: 0.60,
  },
  "gpt-4o": {
    input: 2.50,
    cacheRead: 1.25,
    output: 10.00,
  },
} as const;

interface Rates {
  input: number;
  cacheRead: number;
  output: number;
}

// Concrete model ids we price natively. Unknown ids fall back to the cheapest
// rate (Haiku) so cost logging never throws — it just under/over-estimates.
const RATES: Record<string, Rates> = {
  "claude-haiku-4-5-20251001": PRICING.haiku,
  "claude-sonnet-4-5-20250929": PRICING.sonnet,
  "gpt-4o-mini": PRICING["gpt-4o-mini"],
  "gpt-4o": PRICING["gpt-4o"],
  // Tarifas oficiales verificadas el 2026-12-25 (USD por millón de tokens).
  "claude-haiku-5-5": { input: 0.1, cacheRead: 0.01, output: 0.5 }, // hasta 100k tokens por mensaje
  "claude-sonnet-5-6": { input: 2.0, cacheRead: 0.1, output: 10.0 },
  "claude-sonnet-5-5": { input: 2.0, cacheRead: 0.1, output: 10.0 },
  "claude-sonnet-5": { input: 2.0, cacheRead: 0.2, output: 10.0 },
  "claude-sonnet-4-6": PRICING.sonnet,
  "claude-opus-5-6": { input: 4.0, cacheRead: 0.2, output: 20.0 },
  "claude-opus-5-5": { input: 4.0, cacheRead: 0.2, output: 20.0 },
  "claude-opus-5": { input: 5.0, cacheRead: 0.5, output: 25.0 },
  "claude-opus-4-6": { input: 5.0, cacheRead: 0.5, output: 25.0 },
  "gpt-6-luna": { input: 0.1, cacheRead: 0.01, output: 0.5 },
  "gpt-6.1-terra": { input: 1.0, cacheRead: 0.05, output: 5.0 },
  "grok-4.3": { input: 1.25, cacheRead: 0.2, output: 2.5 },
  "grok-4.5": { input: 2.0, cacheRead: 0.3, output: 6.0 },
  "grok-4.7": { input: 2.0, cacheRead: 0.5, output: 6.0 },
  // Modelos ya apagados: solo para sumar bien el gasto que quedó registrado.
  "gpt-5": { input: 1.25, cacheRead: 0.125, output: 10.0 },
  "gpt-5-mini": { input: 0.25, cacheRead: 0.025, output: 2.0 },
  "gpt-5-nano": { input: 0.05, cacheRead: 0.005, output: 0.4 },
  "gpt-4.1": { input: 2.0, cacheRead: 0.5, output: 8.0 },
  "gpt-4.1-mini": { input: 0.4, cacheRead: 0.1, output: 1.6 },
  "grok-4": { input: 3.0, cacheRead: 0.75, output: 15.0 },
  // xAI lo retiró el 15-may-2026: el nombre siguió sirviendo, cobrado como grok-4.3.
  "grok-4-fast-non-reasoning": { input: 1.25, cacheRead: 0.2, output: 2.5 },
  "grok-3-mini": { input: 0.3, cacheRead: 0.075, output: 0.5 },
};

// Any concrete model id string (Anthropic or OpenAI). Kept as a string alias so
// env-overridden / custom models still type-check at call sites.
export type ModelId = string;

export interface Usage {
  input: number;
  cached: number;
  output: number;
}

export function costOfUsage(model: ModelId, usage: Usage): number {
  const rates = RATES[model] ?? PRICING.haiku;
  return (
    (usage.input - usage.cached) * (rates.input / 1_000_000) +
    usage.cached * (rates.cacheRead / 1_000_000) +
    usage.output * (rates.output / 1_000_000)
  );
}
