import { tool } from "ai";
import { z } from "zod";
import type { Env } from "../env";
import { Db } from "../db/client";
import { LeadsRepo } from "../db/leads";
import { ConversationsRepo } from "../db/conversations";

/** En WhatsApp el id del cliente ES su teléfono: sirve de contacto si no dio otro. */
async function numeroDeWhatsApp(db: Db, convId: string | null): Promise<string | undefined> {
  const conv = convId ? await new ConversationsRepo(db).getById(convId).catch(() => null) : null;
  if (!conv || (conv.channel !== "whatsapp" && conv.channel !== "twilio")) return undefined;
  const numero = conv.channel_user_id.replace(/^whatsapp:/, "").replace(/^\+/, "");
  return /^\d{8,15}$/.test(numero) ? `+${numero}` : undefined;
}

export function captureLeadTool(env: Env, getConversationId: () => string | null) {
  return tool({
    description:
      "Captura un lead (cliente interesado) para que el dueño venda después. Guarda en D1 + opcionalmente exporta a Google Sheets / Notion / Airtable.",
    inputSchema: z.object({
      name: z.string().optional().describe("Nombre del cliente"),
      contact: z.string().optional().describe("Teléfono o email que dio el cliente. Si escribe por WhatsApp no hace falta pedirle su número"),
      intent: z.string().describe("Qué quiere el cliente, en 1-2 frases"),
      notes: z.string().optional(),
    }),
    execute: async ({ name, contact, intent, notes }) => {
      const convId = getConversationId();
      const db = new Db(env.DB);
      const leads = new LeadsRepo(db);
      const leadId = await leads.create({
        conversationId: convId,
        name,
        contact: contact?.trim() || (await numeroDeWhatsApp(db, convId)),
        channelUserId: null,
        intent,
        notes,
      });

      // Optional external export — Pro-tier feature, skipped if no creds
      // (Implementation deferred to Task 7.4 — adds Google Sheets export)

      return { leadId, message: "Lead capturado." };
    },
  });
}
