import { Fragment, useState } from 'react';
import { NODE_VERSIONS, PHP_EXTRA_VERSIONS, type ServiceStatus, type SoftwareComponent, type SoftwareRuntime, type VersionsDTO } from '@dogpanel/shared';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useInstallConsole } from '../components/InstallConsole';
import { useQuery, waitForTask } from '../lib/hooks';
import { Alert, Badge, Button, Card, ConfirmDialog, Empty, ErrorBox, Loading, Modal, PageHead, Select, SoftwareBadge, useAction, useToast } from '../components/ui';

// ───────────── Servidor web ─────────────

interface NginxStatus {
  version: string | null;
  status: ServiceStatus;
  vhosts: string[];
  test: { ok: boolean; output: string; dryRun: boolean };
}

export function WebServerPage() {
  const { can } = useAuth();
  const q = useQuery<NginxStatus>('/webserver');
  const [test, setTest] = useState<NginxStatus['test'] | null>(null);
  const { run, busy } = useAction();
  const t = test ?? q.data?.test;

  return (
    <div className="stack">
      <PageHead
        title="Servidor web (Nginx)"
        subtitle="Virtual hosts generados por DOGPANEL, validación de sintaxis y recarga segura."
        actions={
          <>
            <Button icon="check" loading={busy === 'test'} onClick={() => void run('test', async () => setTest(await api.post<NginxStatus['test']>('/webserver/test')))}>
              Validar (nginx -t)
            </Button>
            {can('webserver:write') && (
              <Button variant="primary" icon="refresh" loading={busy === 'reload'} onClick={() => void run('reload', () => api.post('/webserver/reload'), 'Nginx recargado')}>
                Recarga segura
              </Button>
            )}
          </>
        }
      />
      {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
      {!q.data ? (
        !q.error && <Loading />
      ) : (
        <div className="grid grid--2">
          <Card title="Estado" icon="server">
            <dl className="kv">
              <dt>Versión</dt>
              <dd className="mono">{q.data.version ?? 'no instalado'}</dd>
              <dt>Servicio</dt>
              <dd>
                <Badge tone={q.data.status.active === 'active' ? 'ok' : 'danger'}>{q.data.status.active}</Badge>
              </dd>
              <dt>Arranque automático</dt>
              <dd>{q.data.status.enabled}</dd>
              <dt>Configuración</dt>
              <dd>{t?.ok ? <Badge tone="ok">válida</Badge> : <Badge tone="danger">con errores</Badge>}</dd>
            </dl>
            {t && <pre className="code-block mt">{t.output || 'sin salida'}</pre>}
            <p className="small muted">La recarga segura ejecuta primero nginx -t y solo recarga si la configuración es válida, sin cortar conexiones.</p>
          </Card>
          <Card title="Virtual hosts de DOGPANEL" icon="globe" flush>
            {q.data.vhosts.length === 0 ? (
              <Empty title="Sin virtual hosts" />
            ) : (
              <table className="table">
                <tbody>
                  {q.data.vhosts.map((v) => (
                    <tr key={v}>
                      <td className="mono small">/etc/nginx/dogpanel/sites/{v}</td>
                      <td className="right">{v.endsWith('.disabled') ? <Badge tone="warn">desactivado</Badge> : <Badge tone="ok">activo</Badge>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}

// ───────────── Servicios ─────────────

interface Diagnosis {
  status: ServiceStatus;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  journal: string[];
}

export function ServicesPage() {
  const { can } = useAuth();
  const q = useQuery<ServiceStatus[]>('/services', { interval: 20_000 });
  const [diag, setDiag] = useState<Diagnosis | null>(null);
  const [confirm, setConfirm] = useState<{ s: ServiceStatus; action: string } | null>(null);
  const { run, busy } = useAction();

  const control = (s: ServiceStatus, action: string) => api.post(`/services/${s.name}/${action}`).then(() => q.reload());

  return (
    <div className="stack">
      <PageHead title="Servicios" subtitle="Estado y control de los servicios permitidos del sistema (systemd)." actions={<Button icon="refresh" onClick={() => void q.reload()}>Actualizar</Button>} />
      <Card flush>
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data ? (
          <Loading />
        ) : q.data.length === 0 ? (
          <Empty icon="activity" title="No se detectaron servicios gestionables" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Servicio</th>
                  <th>Estado</th>
                  <th>Arranque</th>
                  <th>Descripción</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.map((s) => (
                  <tr key={s.name}>
                    <td>
                      <strong>{s.label}</strong>
                      <div className="mono small faint">{s.name}</div>
                    </td>
                    <td>
                      <Badge tone={s.active === 'active' ? 'ok' : s.active === 'failed' ? 'danger' : 'warn'}>
                        {s.active} ({s.sub})
                      </Badge>
                    </td>
                    <td className="small">{s.enabled}</td>
                    <td className="small muted truncate">{s.description}</td>
                    <td className="actions">
                      <Button size="sm" icon="search" loading={busy === `d${s.name}`} onClick={() => void run(`d${s.name}`, async () => setDiag(await api.get<Diagnosis>(`/services/${s.name}/diagnose`)))}>
                        Diagnóstico
                      </Button>
                      {can('services:control') && !s.protected && (
                        <>
                          {s.active !== 'active' && <Button size="sm" variant="ghost" icon="play" aria-label="Iniciar" title="Iniciar" onClick={() => void run(`s${s.name}`, () => control(s, 'start'), `${s.label} iniciado`)} />}
                          <Button size="sm" variant="ghost" icon="restart" aria-label="Reiniciar" title="Reiniciar" onClick={() => setConfirm({ s, action: 'restart' })} />
                          {s.active === 'active' && <Button size="sm" variant="ghost" icon="stop" aria-label="Detener" title="Detener" onClick={() => setConfirm({ s, action: 'stop' })} />}
                        </>
                      )}
                      {s.protected && <Badge plain>protegido</Badge>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {confirm && (
        <ConfirmDialog
          title={`${confirm.action === 'stop' ? 'Detener' : 'Reiniciar'} ${confirm.s.label}`}
          danger={confirm.action === 'stop'}
          message={`¿Seguro que desea ${confirm.action === 'stop' ? 'detener' : 'reiniciar'} ${confirm.s.name}? Los sitios que dependan de él pueden verse afectados.`}
          onClose={() => setConfirm(null)}
          onConfirm={() => control(confirm.s, confirm.action)}
        />
      )}
      {diag && (
        <Modal title={`Diagnóstico: ${diag.status.label}`} onClose={() => setDiag(null)} wide>
          <div className="stack">
            {diag.checks.map((c) => (
              <Alert key={c.name} level={c.ok ? 'info' : 'error'} title={`${c.ok ? '✓' : '✗'} ${c.name}`}>
                {c.detail}
              </Alert>
            ))}
            <h3>Últimas entradas del journal</h3>
            <pre className="code-block log-view">{diag.journal.join('\n') || '(sin entradas o sin permisos para leer el journal)'}</pre>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ───────────── Software ─────────────

function VersionsCard({ onChange }: { onChange: () => Promise<unknown> }) {
  const { can } = useAuth();
  const q = useQuery<VersionsDTO>('/versions');
  const [node, setNode] = useState<string>(NODE_VERSIONS[1]);
  const [php, setPhp] = useState<string>(PHP_EXTRA_VERSIONS[3]);
  const openConsole = useInstallConsole();
  const { run, busy } = useAction();
  if (!q.data) return q.error ? <ErrorBox error={q.error} /> : <Loading />;
  const install = (kind: 'node' | 'php', version: string) =>
    run(
      kind,
      async () => {
        const { taskId } = await api.post<{ taskId: string }>(`/versions/${kind}`, kind === 'php' ? { version, extensions: ['curl', 'gd', 'intl', 'mbstring', 'mysql', 'pgsql', 'xml', 'zip'] } : { version });
        openConsole(taskId);
        const t = await waitForTask(taskId);
        // Se refresca también si falló: puede haber quedado instalado a medias.
        await Promise.all([q.reload(), onChange()]);
        if (t.status === 'failed') throw new Error(t.error ?? 'Falló la instalación');
      },
      'Versión instalada',
    );
  return (
    <Card title="Versiones de PHP y Node.js" icon="package">
      <dl className="kv">
        <dt>PHP instalado</dt>
        <dd>{q.data.php.join(', ') || 'ninguno'}</dd>
        <dt>Node.js</dt>
        <dd>{[q.data.node.system && `${q.data.node.system} (sistema)`, ...q.data.node.installed].filter(Boolean).join(', ') || 'ninguno'}</dd>
        <dt>.NET (ASP.NET Core)</dt>
        <dd>{q.data.dotnet.join(', ') || 'ninguno'}</dd>
        <dt>Equipo</dt>
        <dd>
          {q.data.arch} · {q.data.memoryMb} MB de RAM
        </dd>
      </dl>
      {can('software:write') && (
        <div className="row mt">
          <Select aria-label="Versión de PHP" value={php} onChange={(e) => setPhp(e.target.value)} style={{ width: 130 }}>
            {PHP_EXTRA_VERSIONS.map((v) => (
              <option key={v} value={v}>
                PHP {v}
              </option>
            ))}
          </Select>
          <Button size="sm" loading={busy === 'php'} onClick={() => void install('php', php)}>
            Instalar PHP
          </Button>
          <Select aria-label="Versión de Node.js" value={node} onChange={(e) => setNode(e.target.value)} style={{ width: 130 }}>
            {NODE_VERSIONS.map((v) => (
              <option key={v} value={v}>
                Node.js {v}
              </option>
            ))}
          </Select>
          <Button size="sm" loading={busy === 'node'} onClick={() => void install('node', node)}>
            Instalar Node.js
          </Button>
        </div>
      )}
      <p className="small muted">Las versiones adicionales de PHP vienen del repositorio de Sury (Debian), Ondřej (Ubuntu) o Remi (AlmaLinux).</p>
    </Card>
  );
}

export function SoftwarePage() {
  const { can } = useAuth();
  const q = useQuery<{ components: SoftwareComponent[]; runtimes: SoftwareRuntime[]; phpVersions: string[]; packageManager: string }>('/software', { interval: 30_000 });
  const [confirm, setConfirm] = useState<SoftwareComponent | null>(null);
  const toast = useToast();
  const openConsole = useInstallConsole();

  return (
    <div className="stack">
      <PageHead title="Software" subtitle="Componentes detectados en el servidor e instalación desde los repositorios oficiales de la distribución." />
      {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
      {!q.data ? (
        !q.error && <Loading />
      ) : (
        <>
          <div className="row small muted">
            Gestor de paquetes: <Badge plain>{q.data.packageManager}</Badge> · PHP-FPM instalado: {q.data.phpVersions.length ? q.data.phpVersions.join(', ') : 'ninguno'}
          </div>
          <VersionsCard onChange={q.reload} />
          {q.data.runtimes.length > 0 && (
            <Card title="Versiones detectadas" icon="package">
              <dl className="kv">
                {q.data.runtimes.map((v) => (
                  <Fragment key={`${v.kind}-${v.version}-${v.detail}`}>
                    <dt>
                      {{ php: 'PHP', node: 'Node.js', dotnet: '.NET' }[v.kind]} {v.version}
                    </dt>
                    <dd>
                      <SoftwareBadge state={v.state} /> <span className="small muted">{v.detail}</span>
                      {v.extensions.length > 0 && <div className="small muted">Extensiones: {v.extensions.join(', ')}</div>}
                    </dd>
                  </Fragment>
                ))}
              </dl>
            </Card>
          )}
          <div className="grid grid--3">
            {q.data.components.map((c) => (
              <Card key={c.id} title={c.label} icon="package" actions={<SoftwareBadge state={c.state} />}>
                <dl className="kv">
                  <dt>Versión</dt>
                  <dd className="mono">{c.version ?? '—'}</dd>
                </dl>
                {c.detail && <p className="small muted">{c.detail}</p>}
                {(c.state === 'not_installed' || c.state === 'incomplete') && can('software:write') && c.installable && (
                  <div className="mt">
                    <Button size="sm" variant="primary" icon="download" onClick={() => setConfirm(c)}>
                      {c.state === 'incomplete' ? 'Completar instalación' : 'Instalar'}
                    </Button>
                  </div>
                )}
              </Card>
            ))}
          </div>
        </>
      )}
      {confirm && (
        <ConfirmDialog
          title={`Instalar ${confirm.label}`}
          message="Se instalarán los paquetes oficiales de la distribución con el gestor de paquetes del sistema. Puede tardar varios minutos."
          confirmLabel="Instalar"
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            const { taskId } = await api.post<{ taskId: string }>('/software/install', { component: confirm.id });
            openConsole(taskId);
            void waitForTask(taskId).then((t) => {
              if (t.status === 'failed') toast.error(`${confirm.label}: ${t.error}`);
              else toast.success(`${confirm.label} instalado`);
              void q.reload();
            });
            void q.reload();
          }}
        />
      )}
    </div>
  );
}
