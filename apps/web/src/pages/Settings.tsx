import { useState } from 'react';
import { LOGGED_TASKS, useInstallConsole } from '../components/InstallConsole';
import type { SessionDTO, SystemInfo, TaskDTO } from '@dogpanel/shared';
import { formatBytes } from '@dogpanel/shared';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, timeAgo, useQuery } from '../lib/hooks';
import { useTheme } from '../components/Layout';
import { Badge, Button, Card, ConfirmDialog, Empty, ErrorBox, IconButton, Loading, PageHead, SelectBox, StatusBadge, Tabs, useAction, useSelection, useToast } from '../components/ui';
import { PasswordForm } from './Auth';
import { MfaSettings } from './Mfa';
import { CloudflareCard } from './Cloudflare';

interface PanelSettings {
  version: string;
  publicUrl: string | null;
  sessionTtlHours: number;
  sessionIdleMinutes: number;
  maxUploadMb: number;
  database: string;
}

const SETTINGS_TABS: Array<{ id: 'general' | 'integrations'; label: string }> = [
  { id: 'general', label: 'General' },
  { id: 'integrations', label: 'Integraciones' },
];

export function SettingsPage() {
  const { me, allow } = useAuth();
  const settings = useQuery<PanelSettings>('/settings');
  const info = useQuery<SystemInfo>(allow('server.status') || allow('config.view') ? '/system/info' : null);
  const sessions = useQuery<SessionDTO[]>('/auth/sessions');
  const [theme, toggle] = useTheme();
  const { run } = useAction();
  const { can } = useAuth();
  const [tab, setTab] = useState<'general' | 'integrations'>('general');

  if (tab === 'integrations') {
    return (
      <div className="stack">
        <PageHead title="Ajustes" subtitle="Integraciones del panel con servicios externos." />
        <Tabs value={tab} onChange={setTab} tabs={SETTINGS_TABS} />
        <CloudflareCard base="/integrations/cloudflare" title="Integraciones → Cloudflare" write />
      </div>
    );
  }

  return (
    <div className="stack">
      <PageHead title="Ajustes" subtitle="Su cuenta, sesiones activas e información del panel." />
      {can('settings:write') && <Tabs value={tab} onChange={setTab} tabs={SETTINGS_TABS} />}
      <div className="grid grid--2">
        <Card title="Cambiar contraseña" icon="lock">
          <PasswordForm />
        </Card>
        <MfaSettings />
        <div className="stack">
          <Card title="Preferencias" icon="cog">
            <div className="row row--between">
              <span>Tema de la interfaz</span>
              <Button icon={theme === 'dark' ? 'sun' : 'moon'} onClick={toggle}>
                {theme === 'dark' ? 'Usar tema claro' : 'Usar tema oscuro'}
              </Button>
            </div>
          </Card>
          <Card title="Panel" icon="info">
            {settings.data ? (
              <dl className="kv">
                <dt>Versión</dt>
                <dd>DOGPANEL {settings.data.version}</dd>
                <dt>Usuario</dt>
                <dd>
                  {me?.user.username} <Badge plain>{me?.user.role === 'admin' ? 'cuenta principal' : 'administrador'}</Badge>
                </dd>
                <dt>URL de acceso</dt>
                <dd className="mono">{settings.data.publicUrl ?? window.location.origin}</dd>
                <dt>Sesión</dt>
                <dd>
                  máx. {settings.data.sessionTtlHours} h · inactividad {settings.data.sessionIdleMinutes} min
                </dd>
                <dt>Subida máx.</dt>
                <dd>{settings.data.maxUploadMb} MB</dd>
                {info.data && (
                  <>
                    <dt>Servidor</dt>
                    <dd>
                      {info.data.hostname} · {info.data.os.prettyName} · {info.data.arch}
                    </dd>
                    <dt>Recursos</dt>
                    <dd>
                      {info.data.cores} CPU · {formatBytes(info.data.memoryTotal)} RAM
                    </dd>
                    <dt>Agente</dt>
                    <dd>
                      v{info.data.agentVersion} · {info.data.agentMode === 'sandbox' ? <Badge tone="warn">sandbox</Badge> : <Badge tone="ok">producción</Badge>}
                    </dd>
                    <dt>Direcciones IP</dt>
                    <dd className="mono small">
                      {info.data.ips
                        .filter((i) => !i.internal)
                        .map((i) => `${i.address} (${i.iface})`)
                        .join(', ') || '—'}
                    </dd>
                  </>
                )}
              </dl>
            ) : (
              <Loading />
            )}
          </Card>
        </div>
      </div>
      <Card title="Sesiones activas" icon="user" flush>
        {sessions.error && <ErrorBox error={sessions.error} />}
        {!sessions.data ? (
          <Loading />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>IP</th>
                  <th>Navegador</th>
                  <th>Inicio</th>
                  <th>Última actividad</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {sessions.data.map((s) => (
                  <tr key={s.id}>
                    <td className="mono">{s.ip}</td>
                    <td className="small truncate" title={s.userAgent ?? ''}>
                      {s.userAgent}
                    </td>
                    <td className="small">{fmtDate(s.createdAt)}</td>
                    <td className="small">{timeAgo(s.lastSeenAt)}</td>
                    <td className="actions">
                      {s.current ? (
                        <Badge tone="ok">actual</Badge>
                      ) : (
                        <Button size="sm" onClick={() => void run('rev', () => api.del(`/auth/sessions/${s.id}`), 'Sesión cerrada').then(() => sessions.reload())}>
                          Cerrar
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

export function TasksPage() {
  const q = useQuery<TaskDTO[]>('/tasks', { interval: 5000 });
  const openConsole = useInstallConsole();
  const [only, setOnly] = useState<'all' | 'installs'>('all');
  // Las dos pestañas son la misma lista de tareas: «Historial de instalaciones» solo la filtra.
  const rows = (q.data ?? []).filter((t) => only === 'all' || LOGGED_TASKS.includes(t.type));
  const { can } = useAuth();
  const write = can('tasks:delete');
  const finished = (t: TaskDTO) => t.status === 'succeeded' || t.status === 'failed';
  const selection = useSelection(rows.filter(finished).map((t) => t.id));
  const toast = useToast();
  const [purge, setPurge] = useState<{ ids: string[] } | { all: true; installsOnly: boolean } | null>(null);
  const remove = async (body: NonNullable<typeof purge>) => {
    const r = await api.del<{ deleted: number; skipped: number }>('/tasks', body);
    toast.success(`${r.deleted} registro(s) eliminados`);
    if (r.skipped) toast.info(`${r.skipped} no se eliminaron: siguen en curso`);
    selection.clear();
    await q.reload();
  };
  return (
    <div className="stack">
      <PageHead title="Tareas" subtitle="Operaciones largas en segundo plano: backups, certificados, instalaciones." />
      <Tabs
        tabs={[
          { id: 'all', label: 'Todas' },
          { id: 'installs', label: 'Historial de instalaciones' },
        ]}
        value={only}
        onChange={(v) => (selection.clear(), setOnly(v))}
      />
      <Card flush>
        {write && rows.length > 0 && (
          <div className="bulkbar" aria-live="polite">
            <span className="small muted">{selection.selected.length ? `${selection.selected.length} seleccionada(s)` : 'Nada seleccionado'}</span>
            {selection.someChecked && <IconButton label="Eliminar seleccionadas" icon="trash" variant="danger" onClick={() => setPurge({ ids: selection.selected })} />}
            <span style={{ flex: 1 }} />
            <Button size="sm" icon="trash" onClick={() => setPurge({ all: true, installsOnly: only === 'installs' })}>
              {only === 'installs' ? 'Limpiar historial de instalaciones' : 'Limpiar historial'}
            </Button>
          </div>
        )}
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data ? (
          <Loading />
        ) : rows.length === 0 ? (
          <Empty icon="tasks" title="Sin tareas recientes" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  {write && (
                    <th className="select-col">
                      <SelectBox label="Seleccionar todas las tareas terminadas" checked={selection.allChecked} some={selection.someChecked} onChange={selection.all} />
                    </th>
                  )}
                  <th>Tarea</th>
                  <th>Estado</th>
                  <th>Usuario</th>
                  <th>Inicio</th>
                  <th>Fin</th>
                  <th>Detalle</th>
                  <th>Registro</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((t) => (
                  <tr key={t.id}>
                    {write && (
                      <td className="select-col">
                        {finished(t) && <SelectBox label={`Seleccionar ${t.title}`} checked={selection.has(t.id)} onChange={(v) => selection.toggle(t.id, v)} />}
                      </td>
                    )}
                    <td>
                      <strong>{t.title}</strong>
                      <div className="mono small faint">{t.type}</div>
                    </td>
                    <td>
                      <StatusBadge status={t.status} />
                    </td>
                    <td>{t.createdBy}</td>
                    <td className="small">{fmtDate(t.createdAt)}</td>
                    <td className="small">{fmtDate(t.finishedAt)}</td>
                    <td className="small truncate" title={t.error ?? JSON.stringify(t.result)}>
                      {t.error ?? (t.result ? JSON.stringify(t.result).slice(0, 120) : '')}
                    </td>
                    <td>
                      {LOGGED_TASKS.includes(t.type) && (
                        <Button size="sm" onClick={() => openConsole(t.id)}>
                          Ver consola
                        </Button>
                      )}
                      {write && finished(t) && <IconButton label="Eliminar registro" variant="ghost" icon="trash" onClick={() => setPurge({ ids: [t.id] })} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {purge && (
        <ConfirmDialog
          title="Eliminar tareas del historial"
          danger
          confirmLabel="Eliminar"
          message={
            'all' in purge
              ? `Se eliminarán todas las tareas terminadas${purge.installsOnly ? ' de instalación' : ''}, con su consola. Las que estén en curso no se tocan.`
              : `Se eliminarán ${purge.ids.length} tarea(s) terminadas, con su consola.`
          }
          onClose={() => setPurge(null)}
          onConfirm={() => remove(purge)}
        />
      )}
    </div>
  );
}
