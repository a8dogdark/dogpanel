import { describe, expect, it } from 'vitest';
import { cronMatches, describeCron, isValidCron, nextCronRun, parseCron } from '@dogpanel/shared';

describe('parser cron', () => {
  it('valida expresiones', () => {
    for (const ok of ['* * * * *', '*/5 * * * *', '0 3 * * *', '0 0 1,15 * *', '30 2 * * mon-fri', '@daily', '0 0 * * 7']) expect(isValidCron(ok), ok).toBe(true);
    for (const bad of ['', '* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '*/0 * * * *', '5-1 * * * *', '0\n0 * * *x', 'a b c d e']) {
      expect(isValidCron(bad), JSON.stringify(bad)).toBe(false);
    }
  });
  it('rangos, pasos y nombres', () => {
    const s = parseCron('0-10/5 * * jan-mar sun');
    expect([...s.minute]).toEqual([0, 5, 10]);
    expect([...s.month]).toEqual([1, 2, 3]);
    expect([...s.dow]).toEqual([0]);
  });
  it('coincidencia', () => {
    const s = parseCron('30 14 * * *');
    expect(cronMatches(s, new Date(2026, 0, 5, 14, 30))).toBe(true);
    expect(cronMatches(s, new Date(2026, 0, 5, 14, 31))).toBe(false);
  });
  it('semántica OR entre día del mes y día de la semana', () => {
    const s = parseCron('0 0 1 * mon');
    expect(cronMatches(s, new Date(2026, 5, 1, 0, 0))).toBe(true); // día 1
    expect(cronMatches(s, new Date(2026, 5, 8, 0, 0))).toBe(true); // lunes
    expect(cronMatches(s, new Date(2026, 5, 9, 0, 0))).toBe(false);
  });
  it('próxima ejecución', () => {
    const from = new Date(2026, 0, 1, 10, 15, 30);
    expect(nextCronRun('*/15 * * * *', from)).toEqual(new Date(2026, 0, 1, 10, 30));
    expect(nextCronRun('0 3 * * *', from)).toEqual(new Date(2026, 0, 2, 3, 0));
    expect(nextCronRun('0 0 29 2 *', from)).toEqual(new Date(2028, 1, 29, 0, 0));
  });
  it('descripción', () => expect(describeCron('@hourly')).toBe('Cada hora'));
});
