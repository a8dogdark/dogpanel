import { useCallback, useEffect, useRef, useState } from 'react';
import { indentWithTab } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { php } from '@codemirror/lang-php';
import { python } from '@codemirror/lang-python';
import { sql } from '@codemirror/lang-sql';
import { xml } from '@codemirror/lang-xml';
import { yaml } from '@codemirror/lang-yaml';
import { StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { EditorState, type Extension, type Text } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { classHighlighter } from '@lezer/highlight';
import { basicSetup } from 'codemirror';
import { ApiError, api, errorMessage, qs } from '../lib/api';
import { Alert, Button, ConfirmDialog, ErrorBox, Loading, useToast } from '../components/ui';

/** Resaltado según el nombre; sin coincidencia se edita como texto plano. */
function language(name: string): Extension {
  const lower = name.toLowerCase();
  const ext = lower.slice(lower.lastIndexOf('.') + 1);
  if (lower.startsWith('.env')) return StreamLanguage.define(properties);
  if (lower === '.htaccess') return StreamLanguage.define(nginx);
  switch (ext) {
    case 'php':
    case 'phtml':
      return php();
    case 'html':
    case 'htm':
    case 'vue':
    case 'svelte':
    case 'cshtml':
      return html();
    case 'css':
    case 'scss':
    case 'less':
      return css();
    case 'js':
    case 'mjs':
    case 'cjs':
      return javascript();
    case 'jsx':
      return javascript({ jsx: true });
    case 'ts':
      return javascript({ typescript: true });
    case 'tsx':
      return javascript({ jsx: true, typescript: true });
    case 'json':
      return json();
    case 'xml':
    case 'svg':
    case 'config':
    case 'csproj':
      return xml();
    case 'yml':
    case 'yaml':
      return yaml();
    case 'md':
      return markdown();
    case 'py':
      return python();
    case 'sql':
      return sql();
    case 'sh':
    case 'bash':
      return StreamLanguage.define(shell);
    case 'ini':
    case 'env':
    case 'properties':
    case 'toml':
      return StreamLanguage.define(properties);
    case 'conf':
      return StreamLanguage.define(nginx);
    default:
      return [];
  }
}

const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--bg)', color: 'inherit' },
  '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '13px' },
  '.cm-gutters': { backgroundColor: 'var(--bg-elev)', color: 'inherit', opacity: '0.7', border: '0' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--brand) 8%, transparent)' },
  '.cm-cursor': { borderLeftColor: 'var(--brand)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'color-mix(in srgb, var(--brand) 28%, transparent)' },
  '.cm-panels': { backgroundColor: 'var(--bg-elev)', color: 'inherit' },
});

/** Lo que hay que reponer al guardar para no alterar el archivo: marca inicial y finales de línea. */
interface Shape {
  bom: string;
  separator: string;
}

export default function FileEditor({ siteId, path, readOnly, onClose }: { siteId: string; path: string; readOnly: boolean; onClose: () => void }) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const saved = useRef<Text | null>(null);
  const hash = useRef('');
  const shape = useRef<Shape>({ bom: '', separator: '\n' });
  const saving = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [confirm, setConfirm] = useState<'leave' | 'reload' | 'overwrite' | null>(null);
  const toast = useToast();
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  const read = useCallback(() => api.get<{ content: string; hash: string }>(`/files/read${qs({ siteId, path })}`), [siteId, path]);

  const save = useRef(async () => {});
  save.current = async () => {
    const editor = view.current;
    if (!editor || readOnly || saving.current || !dirtyRef.current) return;
    saving.current = true;
    setBusy(true);
    const doc = editor.state.doc;
    try {
      const r = await api.put<{ hash: string }>('/files/write', { siteId, path, content: shape.current.bom + editor.state.sliceDoc(), baseHash: hash.current });
      hash.current = r.hash;
      saved.current = doc;
      setDirty(!view.current!.state.doc.eq(doc));
      setConflict(false);
      toast.success('Archivo guardado');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CONFLICT') setConflict(true);
      else toast.error(`No se guardó: ${errorMessage(e)}`);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const open = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const file = await read();
      const bom = file.content.startsWith('\uFEFF') ? '\uFEFF' : '';
      const content = file.content.slice(bom.length);
      // Solo si todos los saltos son CRLF se usa ese separador; si están mezclados, \r queda como texto.
      const breaks = content.split('\n').length - 1;
      const separator = breaks > 0 && content.split('\r\n').length - 1 === breaks ? '\r\n' : '\n';
      shape.current = { bom, separator };
      hash.current = file.hash;
      view.current?.destroy();
      const state = EditorState.create({
        doc: content,
        extensions: [
          keymap.of([{ key: 'Mod-s', run: () => (void save.current(), true) }, indentWithTab]),
          basicSetup,
          EditorState.lineSeparator.of(separator),
          language(name),
          syntaxHighlighting(classHighlighter),
          theme,
          EditorState.readOnly.of(readOnly),
          EditorView.contentAttributes.of({ 'aria-label': `Contenido de ${name}` }),
          EditorView.updateListener.of((u) => u.docChanged && setDirty(!u.state.doc.eq(saved.current!))),
        ],
      });
      saved.current = state.doc;
      setDirty(false);
      setConflict(false);
      view.current = new EditorView({ parent: host.current!, state });
      view.current.focus();
    } catch (e) {
      setLoadError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [read, name, readOnly]);

  useEffect(() => {
    void open();
    return () => {
      view.current?.destroy();
      view.current = null;
    };
  }, [open]);

  // Cerrar la pestaña o recargar con cambios pendientes: avisa el navegador.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // El botón «atrás» cierra el editor (preguntando si hay cambios) sin salir del administrador.
  useEffect(() => {
    const mark = () => window.history.pushState({ ...window.history.state, dpEditor: true }, '');
    if (!window.history.state?.dpEditor) mark();
    const back = () => {
      if (!dirtyRef.current) return onClose();
      mark();
      setConfirm('leave');
    };
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, [onClose]);

  /** Cierra y retira la entrada de historial propia del editor. */
  const close = () => (window.history.state?.dpEditor ? window.history.back() : onClose());
  const leave = () => {
    if (dirty) setConfirm('leave');
    else close();
  };
  const discard = () => {
    dirtyRef.current = false;
    setDirty(false);
    close();
  };

  /** Toma la versión actual como base y guarda encima: solo tras confirmarlo. */
  async function overwrite() {
    hash.current = (await read()).hash;
    await save.current();
  }

  return (
    <div className="editor" role="dialog" aria-modal="true" aria-label={`Editor de ${name}`}>
      <div className="editor__head">
        <div style={{ minWidth: 0 }}>
          <div className="editor__name">
            {name}
            {dirty && <span className="editor__dirty">● Cambios sin guardar</span>}
            {readOnly && <span className="small muted">Solo lectura</span>}
          </div>
          <div className="small muted mono editor__path">/{path}</div>
        </div>
        <div className="row">
          <Button onClick={leave}>{dirty ? 'Cancelar' : 'Volver'}</Button>
          {!readOnly && !loadError && (
            <Button variant="primary" loading={busy} disabled={!dirty} onClick={() => void save.current()}>
              Guardar
            </Button>
          )}
        </div>
      </div>
      {conflict && (
        <Alert level="error">
          No se guardó: el archivo cambió en el servidor desde que lo abrió.{' '}
          <span className="row" style={{ display: 'inline-flex' }}>
            <Button size="sm" onClick={() => setConfirm('reload')}>
              Cargar la versión del servidor
            </Button>
            <Button size="sm" variant="danger" onClick={() => setConfirm('overwrite')}>
              Sobrescribir con mi versión
            </Button>
          </span>
        </Alert>
      )}
      {loading && <Loading />}
      {loadError && <ErrorBox error={loadError} />}
      <div className="editor__code" ref={host} hidden={Boolean(loadError)} />
      {confirm && (
        <ConfirmDialog
          title={confirm === 'leave' ? 'Cambios sin guardar' : confirm === 'reload' ? 'Cargar del servidor' : 'Sobrescribir'}
          danger
          confirmLabel={confirm === 'leave' ? 'Salir sin guardar' : confirm === 'reload' ? 'Descartar mis cambios' : 'Sobrescribir'}
          message={
            confirm === 'overwrite'
              ? 'Se perderán los cambios que otro hizo en el archivo.'
              : 'Se perderán los cambios que no ha guardado.'
          }
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            if (confirm === 'leave') discard();
            else if (confirm === 'reload') await open();
            else await overwrite();
          }}
        />
      )}
    </div>
  );
}
