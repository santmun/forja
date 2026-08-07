import type { Env } from "../../env";
import { Db } from "../../db/client";
import { LeadsRepo, leadMetadata, type Lead } from "../../db/leads";
import { getNiche } from "../../niches";
import { layout } from "./layout";
import { fmtDate, fmtDateTime, isoDateTime, panelTimeZone } from "../format";
import { todayInTz } from "../../time/resolveDate";

// Escapa texto del LLM/cliente antes de meterlo en HTML (el intent y las notas
// pueden traer <, &, links pegados por el cliente, etc.).
function esc(v: string | null | undefined): string {
  return (v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

interface Col {
  h: string;
  w: string;
  cell: (l: Lead, meta: Record<string, string>) => string;
}

export async function renderLeads(env: Env): Promise<string> {
  const niche = getNiche(env);
  const leads = new LeadsRepo(new Db(env.DB));
  const list = await leads.list(100);

  const statusLabel = (s: Lead["status"]) => niche.statusLabels[s];

  // Columnas: núcleo (fecha, nombre, contacto) + o bien las columnas del nicho
  // (leídas de metadata) o bien el "Resumen" genérico + estado (re-etiquetado).
  const cols: Col[] = [
    { h: "Fecha", w: "94px", cell: (l) => `<span class="text-dim">${fmtDate(l.created_at, env)}</span>` },
    { h: "Nombre", w: "minmax(120px,1.1fr)", cell: (l) => `<span class="text-cream" style="display:flex;align-items:center;gap:7px"><i data-lucide="chevron-right" width="13" height="13" class="chev" style="flex:none;transition:transform .12s ease"></i>${esc(l.name) || "(sin nombre)"}</span>` },
    { h: "Contacto", w: "minmax(110px,1fr)", cell: (l) => `<span class="text-muted">${esc(l.contact) || "—"}</span>` },
  ];
  if (niche.columns.length) {
    for (const c of niche.columns) {
      cols.push({ h: c.label, w: "minmax(78px,.85fr)", cell: (_l, meta) => `<span class="text-muted truncate">${esc(meta[c.key]) || "—"}</span>` });
    }
  } else {
    cols.push({ h: "Resumen · click para ver detalle", w: "minmax(200px,1.8fr)", cell: (l) => `<span class="text-muted truncate">${esc(l.intent)}</span>` });
  }
  cols.push({
    h: "Estado",
    w: "132px",
    cell: (l) => `<form method="POST" action="/admin/leads/${l.id}/status" onclick="event.stopPropagation()">
      <select name="status" onchange="this.form.submit()"
              style="width:100%;background:var(--bg);border:1px solid var(--line);color:var(--cream);padding:6px 8px;font-size:11px;outline:none;cursor:pointer">
        ${(["new", "contacted", "sold", "lost"] as const)
          .map((s) => `<option ${l.status === s ? "selected" : ""} value="${s}">${esc(statusLabel(s))}</option>`)
          .join("")}
      </select>
    </form>`,
  });

  // Columna de borrado. Angosta y al final, en gris: es irreversible y no debe
  // competir con el selector de estado, que es la acción del día a día.
  // `event.stopPropagation()` evita que el clic abra el detalle de la fila.
  cols.push({
    h: "",
    w: "56px",
    cell: (l) => `<form method="POST" action="/admin/leads/${l.id}/delete"
          onclick="event.stopPropagation()"
          onsubmit="return confirm('¿Borrar este lead para siempre? No se puede deshacer.')">
      <button class="ghostbtn cursor-pointer" title="Eliminar lead"
              style="padding:5px 9px;font-size:11px">×</button>
    </form>`,
  });

  const gridCols = cols.map((c) => c.w).join(" ");
  const minWidth = 640 + niche.columns.length * 90; // asegura el scroll horizontal cuando hay muchas columnas

  const rows = list
    .map((l) => {
      const meta = leadMetadata(l);
      const fullDate = fmtDateTime(l.created_at, {}, env);
      const convLink = l.conversation_id
        ? `<a href="/admin/conversations?c=${encodeURIComponent(l.conversation_id)}" class="text-accent" style="display:inline-flex;align-items:center;gap:6px;font-size:12px;text-decoration:none">
             <i data-lucide="messages-square" width="13" height="13"></i> Ver conversación completa
           </a>`
        : `<span class="text-dim" style="font-size:11.5px">Sin conversación ligada</span>`;
      // Detalle: todos los campos del nicho (metadata) + resumen IA + notas.
      const metaRows = Object.entries(meta)
        .map(([k, v]) => `<span class="text-muted" style="font-size:12px"><span class="text-dim">${esc(k)}:</span> ${esc(v)}</span>`)
        .join("");
      return `<div class="lead" style="border-top:1px solid var(--line)">
        <div class="leadrow" onclick="var d=this.parentNode.querySelector('.lead-detail');var open=d.style.display==='block';d.style.display=open?'none':'block';this.querySelector('.chev').style.transform=open?'rotate(0deg)':'rotate(90deg)'"
             style="display:grid;grid-template-columns:${gridCols};gap:12px;padding:13px 18px;font-size:12.5px;align-items:center;cursor:pointer">
          ${cols.map((c) => c.cell(l, meta)).join("")}
        </div>
        <div class="lead-detail" style="display:none;padding:4px 18px 20px 18px;background:var(--bg)">
          <div style="max-width:760px;display:flex;flex-direction:column;gap:14px;padding-top:14px">
            ${metaRows ? `<div><div style="font-size:9.5px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);margin-bottom:6px">Datos</div><div style="display:flex;flex-wrap:wrap;gap:6px 18px">${metaRows}</div></div>` : ""}
            <div>
              <div style="font-size:9.5px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);margin-bottom:6px">Resumen de la IA</div>
              <div class="text-cream" style="font-size:13px;line-height:1.55;white-space:pre-wrap">${esc(l.intent)}</div>
            </div>
            ${l.notes ? `<div>
              <div style="font-size:9.5px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);margin-bottom:6px">Notas</div>
              <div class="text-muted" style="font-size:12.5px;line-height:1.5;white-space:pre-wrap">${esc(l.notes)}</div>
            </div>` : ""}
            <div style="display:flex;align-items:center;gap:18px;flex-wrap:wrap;padding-top:2px">
              ${convLink}
              <span class="text-dim" style="font-size:11.5px;display:inline-flex;align-items:center;gap:6px"><i data-lucide="clock" width="12" height="12"></i>${fullDate}</span>
            </div>
          </div>
        </div>
      </div>`;
    })
    .join("");

  const empty = `<div style="padding:40px 18px;text-align:center" class="text-dim text-[12.5px]">Aún no hay ${esc(niche.recordPlural.toLowerCase())}.</div>`;
  const header = cols
    .map((c) => `<span>${esc(c.h)}</span>`)
    .join("");

  const body = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px">
      <h2 class="font-display font-semibold text-[15px] text-cream">${esc(niche.recordPlural)}</h2>
      <a href="/admin/leads/export.csv" class="ghostbtn" style="display:flex;align-items:center;gap:8px;background:var(--panel);border:1px solid var(--line);color:var(--muted);padding:9px 14px;font-size:12.5px;transition:all .12s ease">
        <i data-lucide="download" width="14" height="14"></i> Exportar CSV
      </a>
    </div>
    <div class="bg-panel border border-line" style="overflow-x:auto">
      <div style="min-width:${minWidth}px">
        <div style="display:grid;grid-template-columns:${gridCols};gap:12px;padding:10px 18px;font-size:9.5px;letter-spacing:.14em;text-transform:uppercase;color:var(--dim)">
          ${header}
        </div>
        ${list.length ? rows : empty}
      </div>
    </div>`;
  return layout({ title: niche.recordPlural, activeTab: "leads", body, env });
}

/** "extra_nota" → "Extra Nota", para datos que el giro no declaró como columna. */
function humanizeKey(key: string): string {
  const words = key.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").split(/[_\-\s]+/).filter(Boolean);
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") || key;
}

/**
 * Celda para Excel: entre comillas, en una sola línea y con apóstrofo delante si
 * el valor se ejecutaría como fórmula (lo escribe el cliente, no el dueño).
 */
function csvCell(value: string | null | undefined): string {
  const flat = (value ?? "").replace(/[\r\n\u2028\u2029]+/g, " ");
  const safe = /^\s*[=+\-@\t]/.test(flat) ? `'${flat}` : flat;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function leadsExportFilename(env: Env, now = new Date()): string {
  return `prospectos-${todayInTz(panelTimeZone(env), now)}.csv`;
}

/** CSV que Excel abre bien: BOM para los acentos, CRLF y una columna por dato. */
export async function exportLeadsCsv(env: Env): Promise<string> {
  const niche = getNiche(env);
  const tz = panelTimeZone(env);
  const list = await new LeadsRepo(new Db(env.DB)).list(10_000);
  const rows = list.map((lead) => ({ lead, meta: new Map(Object.entries(leadMetadata(lead))) }));

  const known = niche.columns.map((c) => c.key);
  const extra = [...new Set(rows.flatMap((r) => [...r.meta.keys()]))].filter((k) => !known.includes(k));
  const headers = [
    "Fecha",
    "Hora",
    "Nombre",
    "Contacto",
    ...niche.columns.map((c) => c.label),
    ...extra.map(humanizeKey),
    "Resumen",
    "Notas",
    "Estado",
  ];
  const lines = rows.map(({ lead, meta }) => {
    const when = isoDateTime(lead.created_at, tz);
    return [
      when.date,
      when.time,
      lead.name,
      lead.contact,
      ...[...known, ...extra].map((k) => meta.get(k)),
      lead.intent,
      lead.notes,
      niche.statusLabels[lead.status],
    ];
  });
  return `\uFEFF${[headers, ...lines].map((l) => l.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
