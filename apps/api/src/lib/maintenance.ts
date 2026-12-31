import type { PanelAgentStatus } from '@dogpanel/shared';
import type { AgentClient } from './agent-client.js';

/**
 * Mientras se actualiza el panel no se admiten cambios: si la actualización se revirtiera,
 * la base de datos volvería a la copia previa y se perderían.
 */
export function createMaintenance(agent: AgentClient) {
  let active = false;
  let checkedAt = 0;
  const refresh = async () => {
    checkedAt = Date.now();
    try {
      const s = await agent.call<PanelAgentStatus>('panel.status', {}, { timeoutMs: 10_000 });
      active = s?.operation?.state === 'running';
    } catch {
      /* el agente se está reiniciando: se conserva el estado conocido */
    }
    return active;
  };
  return {
    /** Reserva sin esperas: de dos autorizaciones simultáneas solo una la obtiene. */
    claim() {
      if (active) return false;
      active = true;
      checkedAt = Date.now();
      return true;
    },
    stop() {
      active = false;
    },
    refresh,
    /** Consulta al agente como mucho cada 2 s, y solo mientras haya una actualización. */
    async isActive() {
      if (active && Date.now() - checkedAt > 2000) await refresh();
      return active;
    },
  };
}
export type Maintenance = ReturnType<typeof createMaintenance>;
