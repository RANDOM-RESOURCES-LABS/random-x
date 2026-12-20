// Standard 5-field cron ("minute hour day-of-month month day-of-week") in local time, for schedules (G7).
// Supports *, lists (1,15), ranges (1-5), steps (*/15, 0-30/10), names (mon, jan) and 7 for Sunday.
// Day-of-month and day-of-week follow cron's rule: when both are restricted, either one matching is enough.

export interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function field(raw: string, min: number, max: number, names?: string[]): Set<number> {
  const out = new Set<number>();
  const num = (t: string): number => {
    const lower = t.toLowerCase();
    const idx = names?.indexOf(lower) ?? -1;
    if (idx >= 0) return idx + (min === 1 ? 1 : 0);
    if (!/^\d+$/.test(t)) throw new Error(`"${t}" is not a number`);
    return Number(t);
  };
  for (const part of raw.split(",")) {
    const [range, stepRaw] = part.split("/");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step in "${part}"`);
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (range.includes("-")) {
      const [a, b] = range.split("-");
      lo = num(a);
      hi = num(b);
    } else {
      lo = num(range);
      hi = stepRaw === undefined ? lo : max;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`"${part}" is outside ${min}-${max}`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): CronSpec {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("Use five parts: minute hour day month weekday (e.g. 0 9 * * 1-5).");
  const dow = field(parts[4], 0, 7, DAYS);
  if (dow.has(7)) {
    dow.delete(7);
    dow.add(0);
  }
  return {
    minute: field(parts[0], 0, 59),
    hour: field(parts[1], 0, 23),
    dom: field(parts[2], 1, 31),
    month: field(parts[3], 1, 12, MONTHS),
    dow,
    domAny: parts[2] === "*",
    dowAny: parts[4] === "*",
  };
}

/** Plain-language check for the schedule editor; null when valid. */
export function cronError(expr: string): string | null {
  if (expr.trim() === "once") return null;
  try {
    parseCron(expr);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

function dayMatches(s: CronSpec, d: Date): boolean {
  const domOk = s.dom.has(d.getDate());
  const dowOk = s.dow.has(d.getDay());
  if (s.domAny && s.dowAny) return true;
  if (s.domAny) return dowOk;
  if (s.dowAny) return domOk;
  return domOk || dowOk;
}

/** The first matching minute strictly after `after` (ms), or null within ~4 years. */
export function nextRun(expr: string, after: number): number | null {
  const s = parseCron(expr);
  const d = new Date(after);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = after + 4 * 366 * 24 * 3600 * 1000;
  while (d.getTime() <= limit) {
    if (!s.month.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(s, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!s.hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!s.minute.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d.getTime();
  }
  return null;
}

/** Short plain description for common patterns ("Every day at 09:00"); the expression otherwise. */
export function describeCron(expr: string): string {
  if (expr.trim() === "once") return "Once";
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [mi, h, dom, mon, dow] = p;
  const at = /^\d+$/.test(mi) && /^\d+$/.test(h) ? `${h.padStart(2, "0")}:${mi.padStart(2, "0")}` : null;
  if (at && dom === "*" && mon === "*" && dow === "*") return `Every day at ${at}`;
  if (at && dom === "*" && mon === "*" && dow === "1-5") return `Weekdays at ${at}`;
  if (at && dom === "*" && mon === "*" && /^\d$/.test(dow))
    return `Every ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][Number(dow)]} at ${at}`;
  if (/^\*\/\d+$/.test(mi) && h === "*" && dom === "*" && mon === "*" && dow === "*")
    return `Every ${mi.slice(2)} minutes`;
  if (mi === "0" && h === "*" && dom === "*" && mon === "*" && dow === "*") return "Every hour";
  return expr;
}
