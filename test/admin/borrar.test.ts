import { beforeEach, describe, expect, it } from "vitest";
import { createTestMiniflare } from "../helpers/miniflareSetup";
import { Db } from "../../src/db/client";
import { ConversationsRepo } from "../../src/db/conversations";
import { LeadsRepo } from "../../src/db/leads";
import { MessagesRepo } from "../../src/db/messages";

let db: Db;
beforeEach(async () => {
  db = new Db((await (await createTestMiniflare()).getD1Database("DB")) as any);
});

describe("borrar una conversación", () => {
  it("se lleva todo lo suyo, conserva el lead y no toca otras", async () => {
    const convs = new ConversationsRepo(db);
    const msgs = new MessagesRepo(db);
    const a = await convs.getOrCreate("whatsapp", "1");
    const b = await convs.getOrCreate("whatsapp", "2");
    await msgs.append(a.id, "user", "hola");
    await msgs.append(b.id, "user", "hola");
    await db.run("INSERT INTO keyword_hits (keyword, conversation_id, phase, created_at) VALUES ('info', ?, 'x', 1)", [a.id]);
    await db.run("INSERT INTO message_deliveries (wamid, conversation_id, status, status_at, updated_at) VALUES ('w1', ?, 'sent', 1, 1)", [a.id]);
    const lead = await new LeadsRepo(db).create({ conversationId: a.id, channelUserId: "1", name: "Ana", contact: "555", intent: "compra", notes: "" } as any);

    await convs.delete(a.id);

    for (const tabla of ["messages", "keyword_hits", "message_deliveries"]) {
      expect(await db.all(`SELECT 1 FROM ${tabla} WHERE conversation_id = ?`, [a.id]), tabla).toHaveLength(0);
    }
    expect(await convs.getById(a.id)).toBeNull();
    expect(await msgs.lastN(b.id, 5)).toHaveLength(1);
    expect(lead).toBeTruthy();
    expect(await db.all("SELECT 1 FROM leads WHERE conversation_id IS NULL")).toHaveLength(1);
  });

  it("si la base falla, avisa en vez de decir que borró", async () => {
    const roto = { run: async () => { throw new Error("D1_ERROR: overloaded"); } } as unknown as Db;
    await expect(new ConversationsRepo(roto).delete("x")).rejects.toThrow("overloaded");
  });
});
