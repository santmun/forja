import { describe, it, expect, vi } from "vitest";
import {
  reindexKb,
  reindexFixtures,
  VectorizeDimensionError,
  isVectorizeDimensionMismatch,
  type KbChunk,
} from "../../src/kb/reindex";
import type { Env } from "../../src/env";

const DIM = 1024;

function vec(seed: number): number[] {
  return Array.from({ length: DIM }, (_, i) => (seed + i) / 10000);
}

function makeChunks(n: number): KbChunk[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `chunk-${i}`,
    title: `Título ${i}`,
    content: `Contenido del chunk ${i}`,
  }));
}

type UpsertVector = {
  id: string;
  values: number[];
  metadata: { title: string; content: string };
};

// env.AI.run returns one 1024-dim embedding per input text — never hits the net.
function makeEnv() {
  const upsert = vi.fn(async (_vectors: UpsertVector[]) => ({ mutationId: "m1" }));
  const run = vi.fn(async (_model: string, opts: { text: string[] }) => ({
    shape: [opts.text.length, DIM],
    data: opts.text.map((_t, i) => vec(i)),
  }));
  const env = { AI: { run }, KB: { upsert } } as unknown as Env;
  return { env, run, upsert };
}

describe("reindexKb", () => {
  it("returns indexed:0 and never calls AI/upsert for empty chunks", async () => {
    const { env, run, upsert } = makeEnv();

    const result = await reindexKb(env, []);

    expect(result).toEqual({ indexed: 0 });
    expect(run).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("embeds with @cf/baai/bge-m3 and upserts {id, values, metadata:{title,content}}", async () => {
    const { env, run, upsert } = makeEnv();
    const chunks = makeChunks(3);

    const result = await reindexKb(env, chunks);

    expect(result).toEqual({ indexed: 3 });

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("@cf/baai/bge-m3", {
      text: [
        "Contenido del chunk 0",
        "Contenido del chunk 1",
        "Contenido del chunk 2",
      ],
    });

    expect(upsert).toHaveBeenCalledTimes(1);
    const vectors = upsert.mock.calls[0][0];
    expect(vectors).toHaveLength(3);
    expect(vectors[0]).toEqual({
      id: "chunk-0",
      values: vec(0),
      metadata: { title: "Título 0", content: "Contenido del chunk 0" },
    });
    expect(vectors[2].id).toBe("chunk-2");
    expect(vectors[2].values).toHaveLength(DIM);
    expect(vectors[2].metadata).toEqual({
      title: "Título 2",
      content: "Contenido del chunk 2",
    });
  });

  it("defaults a missing title to empty string in metadata", async () => {
    const { env, upsert } = makeEnv();
    const chunks: KbChunk[] = [{ id: "x", content: "sin título" }];

    const result = await reindexKb(env, chunks);

    expect(result).toEqual({ indexed: 1 });
    const vectors = upsert.mock.calls[0][0];
    expect(vectors[0].metadata).toEqual({ title: "", content: "sin título" });
  });

  it("processes chunks in batches of 100", async () => {
    const { env, run, upsert } = makeEnv();
    const chunks = makeChunks(250);

    const result = await reindexKb(env, chunks);

    expect(result).toEqual({ indexed: 250 });
    // 250 -> 100 + 100 + 50 = 3 batches.
    expect(run).toHaveBeenCalledTimes(3);
    expect(upsert).toHaveBeenCalledTimes(3);
    expect(upsert.mock.calls[0][0].length).toBe(100);
    expect(upsert.mock.calls[1][0].length).toBe(100);
    expect(upsert.mock.calls[2][0].length).toBe(50);
  });

  it("accepts describe() when the index is already 1024", async () => {
    const { env, upsert } = makeEnv();
    (env.KB as unknown as { describe: () => Promise<{ dimensions: number }> }).describe =
      async () => ({ dimensions: 1024 });
    await expect(reindexKb(env, makeChunks(1))).resolves.toEqual({ indexed: 1 });
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it("reads dimensions from the beta describe() shape (config.dimensions)", async () => {
    const { env, upsert } = makeEnv();
    (env.KB as unknown as { describe: () => Promise<{ config: { dimensions: number } }> }).describe =
      async () => ({ config: { dimensions: 768 } });
    await expect(reindexKb(env, makeChunks(1))).rejects.toThrow(/768/);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("rejects before upsert when describe() says the index is not 1024", async () => {
    const { env, upsert } = makeEnv();
    (env.KB as unknown as { describe: () => Promise<{ dimensions: number }> }).describe =
      async () => ({ dimensions: 768 });

    await expect(reindexKb(env, makeChunks(1))).rejects.toBeInstanceOf(VectorizeDimensionError);
    await expect(reindexKb(env, makeChunks(1))).rejects.toThrow(/768/);
    await expect(reindexKb(env, makeChunks(1))).rejects.toThrow(/--dimensions=1024 --metric=cosine/);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("translates a Vectorize upsert dimension mismatch into an actionable error", async () => {
    const { env, upsert } = makeEnv();
    upsert.mockRejectedValue(new Error("Vector dimension mismatch: expected 768, got 1024"));

    const err = await reindexKb(env, makeChunks(2)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VectorizeDimensionError);
    expect((err as Error).message).toContain("768");
    expect((err as Error).message).toContain("--dimensions=1024 --metric=cosine");
  });

  it("recognizes a nested 'dimensions do not match' error", () => {
    const err = new Error("upsert failed", {
      cause: new Error("Vector dimensions do not match index configuration"),
    });
    expect(isVectorizeDimensionMismatch(err)).toBe(true);
  });

  it("still rethrows errors that are not a dimension mismatch", async () => {
    const { env, upsert } = makeEnv();
    upsert.mockRejectedValueOnce(new Error("network down"));
    await expect(reindexKb(env, makeChunks(1))).rejects.toThrow("network down");
  });
});

describe("reindexFixtures", () => {
  function env(prev: string[] | null, fail = false) {
    const store: Record<string, string> = prev ? { kb_fixture_ids: JSON.stringify(prev) } : {};
    const orden: string[] = [];
    const e: any = {
      AI: { run: async (_m: string, i: any) => ({ data: i.text.map(() => [0]) }) },
      KB: {
        upsert: vi.fn(async () => { orden.push("upsert"); if (fail) throw new Error("caído"); }),
        deleteByIds: vi.fn(async () => { orden.push("delete"); }),
      },
      DB: {
        prepare: (sql: string) => ({
          bind: (...a: any[]) => ({
            first: async () => (store[a[0]] ? { value: store[a[0]] } : null),
            run: async () => { if (sql.includes("INSERT INTO settings")) store[a[0]] = a[1]; return {}; },
          }),
        }),
      },
    };
    return { e, store, orden };
  }
  const chunk = (id: string) => ({ id, title: id, content: id }) as any;

  it("borra del índice el archivo que se renombró, después de subir el nuevo", async () => {
    const { e, store, orden } = env(["ficha", "horarios"]);
    const r = await reindexFixtures(e, [chunk("ficha-2"), chunk("horarios")]);
    expect(r).toEqual({ indexed: 2, removed: 1 });
    expect(e.KB.deleteByIds).toHaveBeenCalledWith(["ficha"]);
    expect(orden).toEqual(["upsert", "delete"]);
    expect(JSON.parse(store.kb_fixture_ids)).toEqual(["ficha-2", "horarios"]);
  });

  it("si la subida falla no borra nada", async () => {
    const { e, store } = env(["ficha"], true);
    await expect(reindexFixtures(e, [chunk("ficha-2")])).rejects.toThrow();
    expect(e.KB.deleteByIds).not.toHaveBeenCalled();
    expect(JSON.parse(store.kb_fixture_ids)).toEqual(["ficha"]);
  });
});
