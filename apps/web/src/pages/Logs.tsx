import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { formatBytes, type LogSource } from '@dogpanel/shared';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useQuery } from '../lib/hooks';
import { Alert, Button, Card, Checkbox, ConfirmDialog, ErrorBox, IconButton, Input, Loading, PageHead, Select, SelectBox, useToast } from '../components/ui';

const GROUPS: Record<LogSource['group'], string> = {
  system: 'Sistema',
  panel: 'Panel',
  nginx: 'Nginx',
  security: 'Seguridad',
  app: 'Sitios y aplicaciones',
  service: 'Servicios',
};

export function LogsPage() {
  const { me } = useAuth();
  const [params, setParams] = useSearchParams();
  const sources = useQuery<LogSource[]>('/logs/sources');
  const source = params.get('source') ?? sources.data?.[0]?.id ?? '';
  const [lines, setLines] = useState(200);
  const [follow, setFollow] = useState(false);
  const [filter, setFilter] = useState('');
  const q = useQuery<{ lines: string[]; missing?: boolean }>(source ? `/logs/read${qs({ source, lines })}` : null, { interval: follow ? 5000 : undefined });
  const pre = useRef<HTMLDivElement>(null);
  const { can } = useAuth();
  const clean = can('logs:delete');
  const current = sources.data?.find((s) => s.id === source);
  // Solo los archivos se pueden editar; el journal de systemd se rota solo.
  const editable = clean && !!current?.file;
  const toast = useToast();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setChosen(new Set()), [source]);
  const [confirm, setConfirm] = useState<'lines' | 'truncate' | null>(null);
  const [rotated, setRotated] = useState(false);
  const sensitive = current?.group === 'security' || current?.group === 'panel';

  const shown = useMemo(() => {
    const all = q.data?.lines ?? [];
    if (!filter) return all;
    const f = filter.toLowerCase();
    return all.filter((l) => l.toLowerCase().includes(f));
  }, [q.data, filter]);

  const selected = shown.filter((l) => chosen.has(l));
  const toggle = (line: string, on: boolean) =>
    setChosen((c) => {
      const next = new Set(c);
      if (on) next.add(line);
      else next.delete(line);
      return next;
    });

  useEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [shown]);

  const grouped = useMemo(() => {
    const m = new Map<string, LogSource[]>();
    for (const s of sources.data ?? []) m.set(s.group, [...(m.get(s.group) ?? []), s]);
    return m;
  }, [sources.data]);

  return (
    <div className="stack">
      <PageHead title="Logs" subtitle={me?.user.role === 'client' ? 'Accesos y errores de sus sitios.' : 'Registros del sistema, Nginx, seguridad, servicios, aplicaciones y del propio panel (solo fuentes permitidas).'} />
      {sources.error && <ErrorBox error={sources.error} onRetry={sources.reload} />}
      <Card
        flush
        title={
          <div className="row">
            <Select value={source} onChange={(e) => setParams({ source: e.target.value })} style={{ width: 280 }} aria-label="Fuente">
              {source && !sources.data?.some((s) => s.id === source) && <option value={source}>{source}</option>}
              {[...grouped.entries()].map(([g, items]) => (
                <optgroup key={g} label={GROUPS[g as LogSource['group']]}>
                  {items.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </Select>
            <Select value={lines} onChange={(e) => setLines(Number(e.target.value))} style={{ width: 120 }} aria-label="Líneas">
              {[100, 200, 500, 1000, 2000].map((n) => (
                <option key={n} value={n}>
                  {n} líneas
                </option>
              ))}
            </Select>
            <Input placeholder="Filtrar…" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ width: 200 }} />
          </div>
        }
        actions={
          <>
            <Checkbox label="Seguir (5 s)" checked={follow} onChange={setFollow} />
            <Button size="sm" icon="refresh" onClick={() => void q.reload()}>
              Actualizar
            </Button>
            {editable && (
              <Button size="sm" icon="trash" variant="danger" onClick={() => (setRotated(false), setConfirm('truncate'))}>
                Vaciar log
              </Button>
            )}
          </>
        }
      >
        <div style={{ padding: 12 }}>
          {q.error && <ErrorBox error={q.error} />}
          {q.data?.missing && <Alert level="warning">El archivo de log todavía no existe.</Alert>}
          {!q.data && !q.error && source ? (
            <Loading />
          ) : editable && shown.length ? (
            <>
              <div className="bulkbar" aria-live="polite">
                <SelectBox
                  label="Seleccionar todas las líneas visibles"
                  checked={selected.length === shown.length}
                  some={selected.length > 0}
                  onChange={(on) => setChosen(new Set(on ? shown : []))}
                />
                <span className="small muted">{selected.length ? `${selected.length} línea(s) seleccionadas` : 'Seleccionar todas'}</span>
                {selected.length > 0 && <IconButton label="Eliminar líneas seleccionadas" icon="trash" variant="danger" onClick={() => setConfirm('lines')} />}
              </div>
              <div ref={pre} className="code-block log-view">
                {shown.map((l, i) => (
                  <label key={i} className="log-line">
                    <input type="checkbox" checked={chosen.has(l)} onChange={(e) => toggle(l, e.target.checked)} />
                    <span>{l}</span>
                  </label>
                ))}
              </div>
            </>
          ) : (
            <div ref={pre} className="code-block log-view">
              {shown.length ? shown.join('\n') : '(sin líneas)'}
            </div>
          )}
          {clean && current && !current.file && <div className="small muted mt">Este registro lo gestiona systemd (journal) y rota solo: no se borra desde el panel.</div>}
        </div>
      </Card>
      {confirm && (
        <ConfirmDialog
          title={confirm === 'truncate' ? 'Vaciar el log' : 'Eliminar líneas'}
          danger
          confirmLabel={confirm === 'truncate' ? 'Vaciar' : 'Eliminar'}
          typeToConfirm={sensitive ? 'BORRAR' : undefined}
          message={
            <span>
              {confirm === 'truncate' ? `Se borrará todo el contenido de «${current?.label}».` : `Se eliminarán ${selected.length} línea(s) de «${current?.label}».`} No se puede deshacer.
              {sensitive && ' Es un registro de seguridad o del panel: puede hacer falta para investigar un incidente.'}
            </span>
          }
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            if (confirm === 'truncate') {
              const r = await api.post<{ freedBytes: number; rotatedRemoved: number }>('/logs/truncate', { source, rotated });
              toast.success(`Log vaciado: ${formatBytes(r.freedBytes)} liberados${r.rotatedRemoved ? `, ${r.rotatedRemoved} copia(s) antiguas eliminadas` : ''}`);
            } else {
              const r = await api.post<{ deleted: number; notFound: number }>('/logs/delete-lines', { source, lines: selected });
              toast.success(`${r.deleted} línea(s) eliminadas`);
              if (r.notFound) toast.info(`${r.notFound} ya no estaban en el archivo`);
            }
            setChosen(new Set());
            await q.reload();
          }}
        >
          {confirm === 'truncate' && <Checkbox label="Eliminar también las copias antiguas ya rotadas" checked={rotated} onChange={setRotated} />}
        </ConfirmDialog>
      )}
    </div>
  );
}
