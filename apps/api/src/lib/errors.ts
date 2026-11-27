import { ZodError, type ZodType, type z } from 'zod';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what = 'Recurso') => new HttpError(404, 'NOT_FOUND', `${what} no encontrado`);
export const conflict = (msg: string) => new HttpError(409, 'CONFLICT', msg);
export const badRequest = (msg: string, details?: unknown) => new HttpError(400, 'BAD_REQUEST', msg, details);

/** Valida con zod y lanza 422 con detalle por campo. */
export function parse<S extends ZodType>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data);
  if (!r.success) throw zodToHttp(r.error);
  return r.data;
}

export function zodToHttp(e: ZodError): HttpError {
  const fields: Record<string, string> = {};
  for (const i of e.issues) {
    const k = i.path.join('.') || '_';
    fields[k] ??= i.message;
  }
  return new HttpError(422, 'VALIDATION', Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('; '), { fields });
}

/** Detecta violaciones de unicidad de PostgreSQL. */
export function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';
}
