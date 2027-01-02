import { z } from 'zod';

/** Centro de actualizaciones: paquetes del sistema gestionados con APT o DNF. */

/** Nombre de paquete admitido: nunca empieza por «-», así que no puede colarse como opción. */
export const packageNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9+._-]{0,127}$/, 'Nombre de paquete inválido');
export const packageListSchema = z.array(packageNameSchema).min(1).max(2000);

export interface UpdatePackage {
  name: string;
  installed: string;
  candidate: string;
  repo: string;
  type: 'security' | 'bugfix' | 'enhancement' | 'general';
  /** Importancia del aviso de seguridad, si la distribución la publica. */
  severity: string | null;
  advisory: string | null;
  /** Unidades de systemd que previsiblemente se reinician. */
  services: string[];
  /** true = para que surta efecto conviene reiniciar el servidor. */
  reboot: boolean;
}

export interface UpdateComponent {
  id: string;
  label: string;
  package: string;
  installed: string;
  /** null = no hay versión más nueva en los repositorios configurados. */
  candidate: string | null;
  unit: string | null;
  active: boolean | null;
  /** Solo PHP: versión de la rama y paquetes de extensiones instalados. */
  phpVersion?: string;
  extensions?: number;
}

export interface UpdateCheck {
  distro: string;
  manager: 'apt' | 'dnf';
  checkedAt: string;
  packages: UpdatePackage[];
  components: UpdateComponent[];
  rebootRequired: boolean;
}

export interface UpdatePreview {
  upgrade: Array<{ name: string; from: string | null; to: string }>;
  remove: string[];
  services: string[];
  reboot: boolean;
  database: boolean;
  /** Estado de las copias de las bases de los clientes; solo si se actualiza un motor. */
  backups?: { databases: number; withoutRecent: string[] };
  /** Motivos por los que el panel no ejecutará esta transacción. */
  blocked: string[];
}

export interface UpdateResult {
  changes: Array<{ name: string; from: string | null; to: string }>;
  services: Array<{ unit: string; active: boolean }>;
  rebootRequired: boolean;
}

export interface UpdateHistoryEntry {
  id: string;
  taskId: string | null;
  username: string;
  requested: string[];
  changes: UpdateResult['changes'];
  services: UpdateResult['services'];
  status: 'running' | 'succeeded' | 'failed';
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface UpdatesDTO {
  data: UpdateCheck | null;
  running: { taskId: string; type: string } | null;
  /** Comprobación automática diaria en marcha. */
  checking: boolean;
  lastError: string | null;
  history: UpdateHistoryEntry[];
  /** Sitios que usan cada versión de PHP ("default" = la del sistema). */
  phpSites: Record<string, number>;
}
