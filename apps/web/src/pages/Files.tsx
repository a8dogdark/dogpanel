import { useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { formatBytes, type FileEntry, type SiteDTO } from '@dogpanel/shared';
import { ApiError, api, errorMessage, qs } from '../lib/api';
import { uploadFile } from '../lib/upload';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery } from '../lib/hooks';
import { Icon } from '../components/Icon';
import { Alert, Button, Card, Checkbox, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead, Select, Textarea, useAction, useToast } from '../components/ui';

const join = (a: string, b: string) => (a ? `${a}/${b}` : b);

interface UploadItem {
  key: number;
  name: string;
  size: number;
  sent: number;
  state: 'waiting' | 'sending' | 'done' | 'error';
  error?: string;
  cancel: () => void;
}
let uploadKey = 0;

function Editor({ siteId, path, onClose }: { siteId: string; path: string; onClose: () => void }) {
  const { can } = useAuth();
  const q = useQuery<{ content: string; size: number }>(`/files/read${qs({ siteId, path })}`);
  const [text, setText] = useState<string | null>(null);
  const { run, busy } = useAction();
  const value = text ?? q.data?.content ?? '';
  return (
    <Modal title={path} onClose={onClose} wide>
      {q.error ? (
        <ErrorBox error={q.error} />
      ) : !q.data ? (
        <Loading />
      ) : (
        <div className="stack">
          <Textarea value={value} onChange={(e) => setText(e.target.value)} style={{ minHeight: '55vh' }} spellCheck={false} readOnly={!can('files:write')} />
          <div className="form-actions">
            <Button onClick={onClose}>Cerrar</Button>
            {can('files:write') && (
              <Button variant="primary" loading={busy === 'save'} disabled={text === null} onClick={() => void run('save', () => api.put('/files/write', { siteId, path, content: value }), 'Archivo guardado')}>
                Guardar
              </Button>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

export function FilesPage() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const sites = useQuery<SiteDTO[]>('/sites');
  const siteId = params.get('site') ?? sites.data?.[0]?.id ?? '';
  const site = sites.data?.find((s) => s.id === siteId);
  // La carpeta pública del dominio elegido (public_html, o public en sitios anteriores).
  const home = site?.docRoot ?? '';
  // Se abre la raíz del sitio; la carpeta actual vive en la dirección y sobrevive a recargar.
  const path = params.get('dir') ?? '';
  const setPath = (dir: string) => setParams({ ...(siteId ? { site: siteId } : {}), ...(dir ? { dir } : {}) });
  const root = useQuery<{ entries: FileEntry[] }>(site && path ? `/files/list${qs({ siteId, path: '' })}` : null);
  const list = useQuery<{ entries: FileEntry[] }>(site && siteId ? `/files/list${qs({ siteId, path })}` : null);
  const [editing, setEditing] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<FileEntry | null>(null);
  const [chmodding, setChmodding] = useState<FileEntry | null>(null);
  const [transfer, setTransfer] = useState<FileEntry | null>(null);
  const [dest, setDest] = useState('');
  const [deleting, setDeleting] = useState<FileEntry | null>(null);
  const [extracting, setExtracting] = useState<string | null>(null);
  const [replace, setReplace] = useState(false);
  const [newName, setNewName] = useState('');
  const [mode, setMode] = useState('');
  const [mkdir, setMkdir] = useState(false);
  const [over, setOver] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const { run, busy } = useAction();
  const toast = useToast();
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [result, setResult] = useState<{ name: string; dir: string; added: number; files: string[]; skippedCount: number; skipped: string[]; links: number } | null>(null);
  const write = can('files:write');
  // La cola sigue aunque se cambie de carpeta: se recarga la que esté a la vista.
  const reload = useRef<() => void>(() => {});
  reload.current = () => void list.reload();

  const crumbs = path ? path.split('/') : [];
  // Los temporales de subidas y extracciones en curso no se muestran.
  const entries = list.data?.entries.filter((e) => !/^\.dp-(upload|extract)-/.test(e.name)) ?? [];

  const patch = (key: number, change: Partial<UploadItem>) => setUploads((all) => all.map((u) => (u.key === key ? { ...u, ...change } : u)));

  /** Los archivos se suben de uno en uno, en el orden en que se eligieron. */
  function upload(files: FileList | null) {
    if (!path) return toast.error('En la raíz no se pueden subir archivos: abra public_html u otra carpeta');
    const target = { siteId, path, overwrite };
    for (const file of Array.from(files ?? [])) {
      const key = ++uploadKey;
      const controller = new AbortController();
      setUploads((all) => [...all, { key, name: file.name, size: file.size, sent: 0, state: 'waiting', cancel: () => controller.abort() }]);
      queue.current = queue.current.then(async () => {
        if (controller.signal.aborted) return patch(key, { state: 'error', error: 'Subida cancelada' });
        patch(key, { state: 'sending' });
        try {
          await uploadFile(file, target, (sent) => patch(key, { sent }), controller.signal);
          patch(key, { state: 'done' });
          reload.current();
        } catch (e) {
          const network = e instanceof ApiError && e.status === 0 && !controller.signal.aborted;
          patch(key, { state: 'error', error: controller.signal.aborted ? 'Subida cancelada' : `${errorMessage(e)}${network ? '. Vuelva a elegir el archivo para continuar donde quedó' : ''}` });
        }
      });
    }
  }

  /** Descomprime en la misma carpeta del archivo y dice qué no se pudo incorporar. */
  async function extract(name: string) {
    await run('extract', async () => {
      const r = await api.post<{ added: number; files: string[]; skippedCount: number; skipped: string[]; links: number }>('/files/extract', { siteId, path: join(path, name), overwrite: replace });
      setResult({ name, dir: path, ...r });
    });
    await list.reload();
  }

  return (
    <div className="stack">
      <PageHead
        title="Administrador de archivos"
        subtitle="Acceso confinado a la carpeta de cada sitio. Los archivos creados pertenecen al usuario del sitio."
        actions={
          <Select value={siteId} onChange={(e) => (setUploads([]), setParams({ site: e.target.value }))} style={{ width: 280 }} aria-label="Sitio">
            {(
              [
                ['domain', 'Dominios'],
                ['subdomain', 'Subdominios'],
              ] as const
            ).map(([kind, label]) => {
              const list = sites.data?.filter((s) => s.kind === kind) ?? [];
              return list.length ? (
                <optgroup key={kind} label={label}>
                  {list.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.domain}
                    </option>
                  ))}
                </optgroup>
              ) : null;
            })}
          </Select>
        }
      />
      {sites.data?.length === 0 && (
        <Card>
          <Empty icon="folder" title="No hay dominios">
            Registre un dominio en «Dominios» para gestionar sus archivos.
          </Empty>
        </Card>
      )}
      {site && (
        <Card
          flush
          title={
            <span className="breadcrumb">
              <button onClick={() => setPath('')}>/</button>
              {crumbs.map((c, i) => (
                <span key={i} className="row" style={{ gap: 4 }}>
                  <button onClick={() => setPath(crumbs.slice(0, i + 1).join('/'))}>{c}</button>/
                </span>
              ))}
            </span>
          }
          actions={
            <>
              {(
                [
                  [home, 'Carpeta pública (visible en Internet)'],
                  ['deploy', 'Privada: proyectos y código fuente'],
                ] as const
              )
                .filter(([dir]) => dir === home || (path ? root.data : list.data)?.entries.some((e) => e.name === dir && e.type === 'dir'))
                .map(([dir, title]) => (
                  <Button key={dir} size="sm" variant="ghost" title={title} onClick={() => setPath(dir)}>
                    {dir}
                  </Button>
                ))}
              <Button size="sm" icon="arrowUp" disabled={!path} onClick={() => setPath(crumbs.slice(0, -1).join('/'))} aria-label="Subir un nivel" />
              <Button size="sm" icon="refresh" onClick={() => void list.reload()} aria-label="Actualizar" />
              {write && (
                <>
                  <Button
                    size="sm"
                    icon="shield"
                    disabled={!path}
                    loading={busy === 'perm'}
                    title="Carpetas 2750 y archivos 640: usted y su PHP escriben, el servidor web solo lee"
                    onClick={() => void run('perm', () => api.post('/files/fix-permissions', { siteId, path }), 'Permisos recomendados aplicados').then(list.reload)}
                  >
                    Reparar permisos
                  </Button>
                  <Button size="sm" icon="folder" onClick={() => (setNewName(''), setMkdir(true))}>
                    Carpeta
                  </Button>
                  <Button size="sm" icon="upload" variant="primary" disabled={!path} title={path ? undefined : 'Abra una carpeta para subir archivos'} onClick={() => fileInput.current?.click()}>
                    Subir archivo
                  </Button>
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => {
                      upload(e.target.files);
                      e.target.value = '';
                    }}
                  />
                </>
              )}
            </>
          }
        >
          {write && !path && (
            <div style={{ padding: 12 }}>
              <Alert level="info">
                Esta es la raíz de su alojamiento. Los archivos de la web van en <code>{home}</code>.
              </Alert>
            </div>
          )}
          {write && path && (
            <div
              className={`dropzone ${over ? 'over' : ''}`}
              style={{ margin: 12 }}
              onDragOver={(e) => (e.preventDefault(), setOver(true))}
              onDragLeave={() => setOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setOver(false);
                upload(e.dataTransfer.files);
              }}
            >
              <div className="row" style={{ justifyContent: 'center' }}>
                <Icon name="upload" /> Arrastre archivos aquí para subirlos a <code>/{path}</code>
                <Checkbox label="sobrescribir existentes" checked={overwrite} onChange={setOverwrite} />
              </div>
            </div>
          )}
          {uploads.length > 0 && (
            <ul className="uploads" aria-label="Subidas">
              {uploads.map((u) => (
                <li key={u.key}>
                  <span className="uploads__name">{u.name}</span>
                  <span className="small muted">{formatBytes(u.size)}</span>
                  <progress max={u.size || 1} value={u.state === 'done' ? u.size || 1 : u.sent} aria-label={`Progreso de ${u.name}`} />
                  <span className={`small ${u.state === 'error' ? 'field__error' : ''}`} role="status">
                    {u.state === 'waiting' && 'En espera'}
                    {u.state === 'sending' && (u.sent < u.size ? `Subiendo ${Math.floor((u.sent / u.size) * 100)} %` : 'Guardando…')}
                    {u.state === 'done' && 'Subido'}
                    {u.error}
                  </span>
                  {u.state === 'sending' || u.state === 'waiting' ? (
                    <Button size="sm" variant="ghost" onClick={u.cancel}>
                      Cancelar
                    </Button>
                  ) : (
                    <Button size="sm" variant="ghost" icon="x" aria-label={`Quitar ${u.name} de la lista`} onClick={() => setUploads((all) => all.filter((x) => x.key !== u.key))} />
                  )}
                </li>
              ))}
            </ul>
          )}
          {list.error && (
            <div style={{ padding: 12 }}>
              <ErrorBox error={list.error} onRetry={list.reload} />
            </div>
          )}
          {!list.data ? (
            !list.error && <Loading />
          ) : entries.length === 0 ? (
            <Empty icon="folder" title="Carpeta vacía" />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Nombre</th>
                    <th>Tamaño</th>
                    <th>Permisos</th>
                    <th>Propietario</th>
                    <th>Modificado</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {entries.map((f) => {
                    const p = join(path, f.name);
                    return (
                      <tr key={f.name}>
                        <td>
                          <button
                            className="row"
                            style={{ background: 'none', border: 0, color: 'inherit', cursor: 'pointer', font: 'inherit', padding: 0 }}
                            onClick={() => (f.type === 'dir' ? setPath(p) : f.type === 'file' ? setEditing(p) : undefined)}
                          >
                            <Icon name={f.type === 'dir' ? 'folder' : f.type === 'symlink' ? 'link' : 'file'} />
                            <span style={{ fontWeight: f.type === 'dir' ? 600 : 400 }}>{f.name}</span>
                          </button>
                        </td>
                        <td className="small">{f.type === 'dir' ? '—' : formatBytes(f.size)}</td>
                        <td className="mono small">{f.mode}</td>
                        <td className="small">{f.owner}</td>
                        <td className="small muted">{fmtDate(new Date(f.mtime).toISOString())}</td>
                        <td className="actions">
                          {f.type === 'file' && (
                            <a className="btn btn--sm btn--ghost btn--icon" href={`/api/files/download${qs({ siteId, path: p })}`} aria-label="Descargar" title="Descargar">
                              <Icon name="download" size={15} />
                            </a>
                          )}
                          {write && (
                            <>
                              <Button size="sm" variant="ghost" icon="copy" title="Copiar o mover" aria-label="Copiar o mover" onClick={() => (setDest(p), setTransfer(f))} />
                              {/\.(zip|tar|tar\.gz|tgz|tar\.bz2|tar\.xz)$/i.test(f.name) && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  icon="archive"
                                  title="Descomprimir aquí"
                                  aria-label="Extraer"
                                  onClick={() => (setReplace(false), setExtracting(f.name))}
                                />
                              )}
                              <Button size="sm" variant="ghost" icon="edit" title="Renombrar" aria-label="Renombrar" onClick={() => (setNewName(f.name), setRenaming(f))} />
                              <Button size="sm" variant="ghost" icon="lock" title="Permisos" aria-label="Permisos" onClick={() => (setMode(f.mode.slice(-3)), setChmodding(f))} />
                              <Button size="sm" variant="ghost" icon="trash" title="Eliminar" aria-label="Eliminar" onClick={() => setDeleting(f)} />
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
      {editing && <Editor siteId={siteId} path={editing} onClose={() => (setEditing(null), void list.reload())} />}
      {(mkdir || renaming) && (
        <Modal title={mkdir ? 'Nueva carpeta' : `Renombrar ${renaming?.name}`} onClose={() => (setMkdir(false), setRenaming(null))}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const fn = mkdir
                ? () => api.post('/files/mkdir', { siteId, path: join(path, newName) })
                : () => api.post('/files/rename', { siteId, path: join(path, renaming!.name), newName });
              void run('name', fn, mkdir ? 'Carpeta creada' : 'Renombrado').then((ok) => {
                if (ok) {
                  setMkdir(false);
                  setRenaming(null);
                  void list.reload();
                }
              });
            }}
          >
            <Field label="Nombre">{(id) => <Input id={id} value={newName} onChange={(e) => setNewName(e.target.value)} required autoFocus />}</Field>
            <div className="form-actions">
              <Button type="submit" variant="primary" loading={busy === 'name'}>
                Aceptar
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {transfer && (
        <Modal title={`Copiar o mover ${transfer.name}`} onClose={() => setTransfer(null)}>
          <form onSubmit={(e) => e.preventDefault()}>
            <Field label="Destino (ruta completa dentro del sitio)">{(id) => <Input id={id} value={dest} onChange={(e) => setDest(e.target.value)} required autoFocus className="mono" />}</Field>
            <div className="form-actions">
              {(['copy', 'move'] as const).map((action) => (
                <Button
                  key={action}
                  variant={action === 'copy' ? 'primary' : 'default'}
                  loading={busy === action}
                  onClick={() =>
                    void run(action, () => api.post(`/files/${action}`, { siteId, path: join(path, transfer.name), dest }), action === 'copy' ? 'Copiado' : 'Movido').then((ok) => {
                      if (ok) {
                        setTransfer(null);
                        void list.reload();
                      }
                    })
                  }
                >
                  {action === 'copy' ? 'Copiar' : 'Mover'}
                </Button>
              ))}
            </div>
          </form>
        </Modal>
      )}
      {chmodding && (
        <Modal title={`Permisos de ${chmodding.name}`} onClose={() => setChmodding(null)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run('chmod', () => api.post('/files/chmod', { siteId, path: join(path, chmodding.name), mode }), 'Permisos actualizados').then((ok) => {
                if (ok) {
                  setChmodding(null);
                  void list.reload();
                }
              });
            }}
          >
            <Field label="Modo octal" hint="Ej.: 644 archivos, 755 carpetas. No se permite escritura para «otros» (x2, x3, x6, x7) ni bits especiales.">
              {(id) => <Input id={id} value={mode} onChange={(e) => setMode(e.target.value)} pattern="[0-7]{3}" required className="mono" />}
            </Field>
            <Alert level="info">Las carpetas estructurales (public, app, logs, tmp) están protegidas.</Alert>
            <div className="form-actions">
              <Button type="submit" variant="primary" loading={busy === 'chmod'}>
                Aplicar
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {extracting && (
        <ConfirmDialog
          title="Descomprimir"
          confirmLabel="Descomprimir aquí"
          message={
            <span>
              El contenido de <code>{extracting}</code> se descomprimirá en <code>/{path}</code>.
            </span>
          }
          onClose={() => setExtracting(null)}
          onConfirm={async () => {
            const name = extracting;
            setExtracting(null);
            await extract(name);
          }}
        >
          <Checkbox label="Sobrescribir los archivos que ya existan" checked={replace} onChange={setReplace} />
        </ConfirmDialog>
      )}
      {result && (
        <Modal title={`Resultado de ${result.name}`} onClose={() => setResult(null)}>
          <div className="stack">
            <div>
              {result.added} elemento(s) descomprimidos en <code>/{result.dir}</code>.
            </div>
            {result.files.length > 0 && <pre className="mono small" style={{ maxHeight: 180, overflow: 'auto' }}>{result.files.join('\n')}</pre>}
            {result.skippedCount > 0 && (
              <>
                <Alert level="warning">{result.skippedCount} elemento(s) ya existían y se omitieron. Para reemplazarlos, repita marcando «Sobrescribir».</Alert>
                <pre className="mono small" style={{ maxHeight: 140, overflow: 'auto' }}>{result.skipped.join('\n')}</pre>
              </>
            )}
            {result.links > 0 && <Alert level="warning">{result.links} enlace(s) del archivo se omitieron por seguridad.</Alert>}
            <div className="form-actions">
              <Button variant="primary" onClick={() => setResult(null)}>
                Cerrar
              </Button>
            </div>
          </div>
        </Modal>
      )}
      {deleting && (
        <ConfirmDialog
          title="Eliminar"
          danger
          confirmLabel="Eliminar"
          message={
            <span>
              ¿Eliminar <code>{join(path, deleting.name)}</code>
              {deleting.type === 'dir' ? ' y todo su contenido' : ''}? Esta acción no se puede deshacer.
            </span>
          }
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await api.post('/files/delete', { siteId, path: join(path, deleting.name) });
            await list.reload();
          }}
        />
      )}
    </div>
  );
}
