import { describe, expect, it } from 'vitest';
import { AGENT_ACTIONS, AGENT_ACTION_NAMES, isAgentAction } from '@dogpanel/shared';
import { HANDLERS } from '../../apps/agent/src/registry';

describe('protocolo del agente', () => {
  it('no existe ninguna acción de ejecución arbitraria', () => {
    for (const a of AGENT_ACTION_NAMES) expect(a).not.toMatch(/exec|shell|command|run|eval/i);
    expect(isAgentAction('system.exec')).toBe(false);
    expect(isAgentAction('__proto__')).toBe(false);
    expect(isAgentAction('constructor')).toBe(false);
  });
  it('cada acción tiene manejador y viceversa', () => {
    expect(Object.keys(HANDLERS).sort()).toEqual([...AGENT_ACTION_NAMES].sort());
  });
  it('los esquemas rechazan claves desconocidas', () => {
    expect(AGENT_ACTIONS['services.control'].safeParse({ name: 'nginx', action: 'restart', extra: 1 }).success).toBe(false);
    expect(AGENT_ACTIONS['files.list'].safeParse({ slug: 'a', path: '../../etc' }).success).toBe(false);
    expect(AGENT_ACTIONS['db.create'].safeParse({ engine: 'mariadb', name: 'x; DROP DATABASE y' }).success).toBe(false);
    expect(AGENT_ACTIONS['services.control'].safeParse({ name: 'nginx; reboot', action: 'restart' }).success).toBe(false);
    expect(AGENT_ACTIONS['logs.read'].safeParse({ source: '/etc/shadow' }).success).toBe(false);
  });
});
