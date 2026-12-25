import type { Env } from "../env";
import { businessTimeZone, DEFAULT_TZ, todayInTz } from "../time/resolveDate";

// El Worker corre en UTC: sin `timeZone` explícito, cada fecha del panel sale
// corrida (6 h en México). Todo lo que el panel enseña pasa por aquí.

/** Zona del panel: BOT_TIMEZONE o la del bot. Una mal escrita se salta. */
export function panelTimeZone(env: Pick<Env, "BOT_TIMEZONE" | "CALCOM_TIMEZONE">): string {
  const valid = (tz: string | undefined) => {
    try {
      Intl.DateTimeFormat("en-US", { timeZone: tz });
      return !!tz;
    } catch {
      return false;
    }
  };
  const options = [env.BOT_TIMEZONE?.trim(), env.CALCOM_TIMEZONE?.trim(), businessTimeZone({}), DEFAULT_TZ];
  return options.find(valid)!;
}

export function fmtDateTime(ts: number, opts: Intl.DateTimeFormatOptions, env: Env): string {
  return new Date(ts).toLocaleString("es-MX", { ...opts, timeZone: panelTimeZone(env) });
}

export function fmtDate(ts: number, env: Env): string {
  return new Date(ts).toLocaleDateString("es-MX", { timeZone: panelTimeZone(env) });
}

/** "YYYY-MM-DD" y "HH:MM" de un instante en la zona dada (para exportar). */
export function isoDateTime(ts: number, timeZone: string): { date: string; time: string } {
  const at = new Date(ts);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return { date: todayInTz(timeZone, at), time: time.format(at) };
}

/**
 * Segundos que hay que sumarle a UTC para agrupar por día u hora local en SQL
 * (D1 no conoce zonas). Usa la diferencia de hoy: con cambio de horario, los
 * días de antes del cambio quedan corridos una hora.
 */
export function tzOffsetSeconds(env: Env, now = Date.now()): number {
  const { date, time } = isoDateTime(now, panelTimeZone(env));
  const local = Date.parse(`${date}T${time}:00Z`);
  return Math.round((local - Math.floor(now / 60_000) * 60_000) / 1000);
}
