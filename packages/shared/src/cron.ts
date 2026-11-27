/**
 * Parser de expresiones cron de 5 campos (min hora día-mes mes día-semana)
 * con soporte de *, listas, rangos, pasos y alias (@daily, @hourly...).
 * Se usa para validar tareas cron y para el programador de backups.
 */

export interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
  source: string;
}

const ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function parseValue(v: string, names: string[] | null, offset: number): number {
  if (names) {
    const idx = names.indexOf(v.toLowerCase());
    if (idx >= 0) return idx + offset;
  }
  if (!/^\d+$/.test(v)) throw new Error(`Valor inválido: ${v}`);
  return Number(v);
}

function parseField(field: string, min: number, max: number, names: string[] | null = null, nameOffset = 0): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    if (!part) throw new Error('Campo vacío');
    const [rangePart, stepPart, extra] = part.split('/');
    if (extra !== undefined || rangePart === undefined) throw new Error(`Paso inválido: ${part}`);
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1) throw new Error(`Paso inválido: ${part}`);
      step = Number(stepPart);
    }
    let lo: number;
    let hi: number;
    if (rangePart === '*') {
      lo = min;
      hi = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-');
      if (a === undefined || b === undefined) throw new Error(`Rango inválido: ${part}`);
      lo = parseValue(a, names, nameOffset);
      hi = parseValue(b, names, nameOffset);
    } else {
      lo = parseValue(rangePart, names, nameOffset);
      hi = stepPart !== undefined ? max : lo;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`Fuera de rango (${min}-${max}): ${part}`);
    for (let i = lo; i <= hi; i += step) out.add(i);
  }
  return out;
}

export function parseCron(expr: string): CronSpec {
  const src = expr.trim();
  const normalized = ALIASES[src.toLowerCase()] ?? src;
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) throw new Error('La expresión debe tener 5 campos');
  const [mi, ho, dm, mo, dw] = fields as [string, string, string, string, string];
  const dow = parseField(dw, 0, 7, DAYS, 0);
  if (dow.has(7)) {
    dow.delete(7);
    dow.add(0);
  }
  return {
    minute: parseField(mi, 0, 59),
    hour: parseField(ho, 0, 23),
    dom: parseField(dm, 1, 31),
    month: parseField(mo, 1, 12, MONTHS, 1),
    dow,
    domAny: dm === '*',
    dowAny: dw === '*',
    source: src,
  };
}

export function isValidCron(expr: string): boolean {
  try {
    parseCron(expr);
    return true;
  } catch {
    return false;
  }
}

export function cronMatches(spec: CronSpec, d: Date): boolean {
  if (!spec.minute.has(d.getMinutes()) || !spec.hour.has(d.getHours()) || !spec.month.has(d.getMonth() + 1)) {
    return false;
  }
  const domOk = spec.dom.has(d.getDate());
  const dowOk = spec.dow.has(d.getDay());
  // Semántica clásica de cron: si ambos están restringidos, basta con que se cumpla uno.
  if (!spec.domAny && !spec.dowAny) return domOk || dowOk;
  return domOk && dowOk;
}

/** Próxima ejecución estrictamente posterior a `from` (hora local). */
export function nextCronRun(expr: string | CronSpec, from: Date = new Date()): Date | null {
  const spec = typeof expr === 'string' ? parseCron(expr) : expr;
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  // Límite: 4 años en minutos, con saltos rápidos por hora/día.
  const limit = from.getTime() + 4 * 366 * 24 * 3600 * 1000;
  const daySpec: CronSpec = {
    ...spec,
    minute: new Set(Array.from({ length: 60 }, (_, i) => i)),
    hour: new Set(Array.from({ length: 24 }, (_, i) => i)),
  };
  while (d.getTime() <= limit) {
    if (!spec.month.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!cronMatches(daySpec, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!spec.hour.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!spec.minute.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d;
  }
  return null;
}

export function describeCron(expr: string): string {
  const presets: Record<string, string> = {
    '* * * * *': 'Cada minuto',
    '*/5 * * * *': 'Cada 5 minutos',
    '*/15 * * * *': 'Cada 15 minutos',
    '0 * * * *': 'Cada hora',
    '0 0 * * *': 'Diario a medianoche',
    '0 3 * * *': 'Diario a las 03:00',
    '0 0 * * 0': 'Semanal (domingo)',
    '0 0 1 * *': 'Mensual (día 1)',
  };
  const n = ALIASES[expr.trim().toLowerCase()] ?? expr.trim();
  return presets[n] ?? n;
}
