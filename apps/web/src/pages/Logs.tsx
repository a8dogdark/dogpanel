import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { LogSource } from '@dogpanel/shared';
import { qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useQuery } from '../lib/hooks';
import { Alert, Button, Card, Checkbox, ErrorBox, Input, Loading, PageHead, Select } from '../components/ui';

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
  const pre = useRef<HTMLPreElement>(null);

  const shown = useMemo(() => {
    const all = q.data?.lines ?? [];
    if (!filter) return all;
    const f = filter.toLowerCase();
    return all.filter((l) => l.toLowerCase().includes(f));
  }, [q.data, filter]);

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
          </>
        }
      >
        <div style={{ padding: 12 }}>
          {q.error && <ErrorBox error={q.error} />}
          {q.data?.missing && <Alert level="warning">El archivo de log todavía no existe.</Alert>}
          {!q.data && !q.error && source ? (
            <Loading />
          ) : (
            <pre ref={pre} className="code-block log-view">
              {shown.length ? shown.join('\n') : '(sin líneas)'}
            </pre>
          )}
        </div>
      </Card>
    </div>
  );
}
