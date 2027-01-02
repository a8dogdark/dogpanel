import type { SoftwareState } from '@dogpanel/shared';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { percent } from '@dogpanel/shared';
import { errorMessage } from '../lib/api';
import { Icon, type IconName } from './Icon';

// ───────────── Botón ─────────────

type BtnVariant = 'default' | 'primary' | 'danger' | 'ghost';
export function Button({
  variant = 'default',
  size,
  icon,
  loading,
  children,
  className = '',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: 'sm'; icon?: IconName; loading?: boolean }) {
  const cls = ['btn', variant !== 'default' && `btn--${variant}`, size && `btn--${size}`, !children && 'btn--icon', className]
    .filter(Boolean)
    .join(' ');
  return (
    <button type="button" className={cls} disabled={loading || rest.disabled} {...rest}>
      {loading ? <span className="spinner" /> : icon ? <Icon name={icon} size={size === 'sm' ? 15 : 17} /> : null}
      {children}
    </button>
  );
}

// ───────────── Botón de icono con descripción ─────────────

/**
 * Descripción emergente para botones que solo muestran un icono: al pasar el cursor, al recibir
 * el foco del teclado y, en pantallas táctiles, manteniendo pulsado (sin ejecutar la acción).
 * Se posiciona sobre la ventana para que las tablas con desplazamiento no la recorten.
 */
export function Tip({ text, children }: { text: string; children: ReactNode }) {
  const [at, setAt] = useState<{ x: number; y: number; below: boolean } | null>(null);
  const press = useRef<number | undefined>(undefined);
  const held = useRef(false);
  const show = (el: Element) => {
    const r = el.getBoundingClientRect();
    const below = r.top < 44;
    setAt({ x: Math.min(Math.max(r.left + r.width / 2, 80), window.innerWidth - 80), y: below ? r.bottom + 8 : r.top - 8, below });
  };
  const hide = () => (window.clearTimeout(press.current), setAt(null));
  useEffect(() => () => window.clearTimeout(press.current), []);
  return (
    <span
      className="tip"
      onPointerEnter={(e) => e.pointerType !== 'touch' && show(e.currentTarget)}
      onPointerLeave={(e) => e.pointerType !== 'touch' && hide()}
      onFocus={(e) => e.target.matches(':focus-visible') && show(e.currentTarget)}
      onBlur={hide}
      onTouchStart={(e) => {
        const el = e.currentTarget;
        held.current = false;
        press.current = window.setTimeout(() => ((held.current = true), show(el)), 450);
      }}
      onTouchMove={hide}
      onTouchEnd={() => {
        window.clearTimeout(press.current);
        if (held.current) window.setTimeout(() => setAt(null), 1500);
      }}
      onContextMenu={(e) => held.current && e.preventDefault()}
      onClickCapture={(e) => {
        if (held.current) {
          held.current = false;
          e.preventDefault();
          e.stopPropagation();
        } else setAt(null);
      }}
    >
      {children}
      {at && (
        <span className={`tip__bubble ${at.below ? 'tip__bubble--below' : ''}`} role="tooltip" style={{ left: at.x, top: at.y }}>
          {text}
        </span>
      )}
    </span>
  );
}

/** Botón que solo muestra su icono; el nombre de la acción queda en la descripción. */
export function IconButton({ label, ...rest }: Omit<Parameters<typeof Button>[0], 'children' | 'aria-label' | 'title'> & { label: string }) {
  return (
    <Tip text={label}>
      <Button size="sm" aria-label={label} {...rest} />
    </Tip>
  );
}

/** Casilla de selección de una fila (o de todas, con estado intermedio). */
export function SelectBox({ checked, some, label, onChange }: { checked: boolean; some?: boolean; label: string; onChange: (v: boolean) => void }) {
  return (
    <input
      type="checkbox"
      className="select-box"
      aria-label={label}
      checked={checked}
      ref={(el) => {
        if (el) el.indeterminate = !checked && !!some;
      }}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}

/** Selección múltiple sobre los elementos visibles; lo que desaparece de la lista deja de contar. */
export function useSelection<T>(visible: T[]) {
  const [chosen, setChosen] = useState<ReadonlySet<T>>(new Set());
  const selected = visible.filter((k) => chosen.has(k));
  return {
    selected,
    has: (k: T) => chosen.has(k),
    toggle: (k: T, on: boolean) =>
      setChosen((s) => {
        const next = new Set(s);
        if (on) next.add(k);
        else next.delete(k);
        return next;
      }),
    all: (on: boolean) => setChosen(new Set(on ? visible : [])),
    clear: () => setChosen(new Set()),
    allChecked: visible.length > 0 && selected.length === visible.length,
    someChecked: selected.length > 0,
  };
}

// ───────────── Tarjeta ─────────────

export function Card({ title, icon, actions, children, flush, className = '' }: { title?: ReactNode; icon?: IconName; actions?: ReactNode; children: ReactNode; flush?: boolean; className?: string }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <header className="card__head">
          <h3>
            {icon && <Icon name={icon} />}
            {title}
          </h3>
          {actions && <div className="row">{actions}</div>}
        </header>
      )}
      <div className={flush ? 'card__body card__body--flush' : 'card__body'}>{children}</div>
    </section>
  );
}

export function PageHead({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {actions && <div className="page-head__actions">{actions}</div>}
    </div>
  );
}

// ───────────── Indicadores ─────────────

export function Badge({ tone, children, plain }: { tone?: 'ok' | 'warn' | 'danger' | 'info' | 'brand'; children: ReactNode; plain?: boolean }) {
  return <span className={`badge ${tone ? `badge--${tone}` : ''} ${plain ? 'badge--plain' : ''}`}>{children}</span>;
}

const SOFTWARE_STATES: Record<SoftwareState, ['ok' | 'warn' | 'danger' | 'info' | undefined, string]> = {
  not_installed: [undefined, 'No instalado'],
  installed: ['info', 'Instalado'],
  stopped: ['warn', 'Instalado, detenido'],
  running: ['ok', 'Instalado y funcionando'],
  incomplete: ['warn', 'Instalación incompleta'],
  config_error: ['danger', 'Error de configuración'],
  failed: ['danger', 'Servicio fallido'],
  not_applicable: [undefined, 'No aplicable'],
};

export function SoftwareBadge({ state }: { state: SoftwareState }) {
  const [tone, label] = SOFTWARE_STATES[state];
  return <Badge tone={tone}>{label}</Badge>;
}

export function StatusBadge({ status }: { status: string }) {
  const map: Record<string, ['ok' | 'warn' | 'danger' | 'info', string]> = {
    active: ['ok', 'Activo'],
    running: ['info', 'En curso'],
    completed: ['ok', 'Completado'],
    succeeded: ['ok', 'Correcto'],
    disabled: ['warn', 'Desactivado'],
    inactive: ['warn', 'Inactivo'],
    pending: ['info', 'Pendiente'],
    queued: ['info', 'En cola'],
    error: ['danger', 'Error'],
    failed: ['danger', 'Fallido'],
  };
  const [tone, label] = map[status] ?? ['info', status];
  return <Badge tone={tone}>{label}</Badge>;
}

export function Meter({ value, max = 100 }: { value: number; max?: number }) {
  const p = percent(value, max);
  const tone = p >= 90 ? 'meter__fill--danger' : p >= 75 ? 'meter__fill--warn' : '';
  return (
    <div className="meter" role="progressbar" aria-valuenow={Math.round(p)} aria-valuemin={0} aria-valuemax={100}>
      <div className={`meter__fill ${tone}`} style={{ width: `${p}%` }} />
    </div>
  );
}

export function Spinner({ large }: { large?: boolean }) {
  return <span className={`spinner ${large ? 'spinner--lg' : ''}`} role="status" aria-label="Cargando" />;
}

export function Loading() {
  return (
    <div className="center">
      <Spinner large />
    </div>
  );
}

export function Empty({ icon = 'info', title, children }: { icon?: IconName; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <Icon name={icon} size={36} />
      <div style={{ fontWeight: 600, color: 'var(--text)' }}>{title}</div>
      {children && <div className="small mt">{children}</div>}
    </div>
  );
}

export function Alert({ level = 'info', title, children }: { level?: 'info' | 'warning' | 'critical' | 'error'; title?: ReactNode; children?: ReactNode }) {
  const icon: IconName = level === 'info' ? 'info' : 'alert';
  return (
    <div className={`alert alert--${level}`} role={level === 'info' ? 'status' : 'alert'}>
      <Icon name={icon} />
      <div>
        {title && <div className="alert__title">{title}</div>}
        {children && <div className="alert__msg">{children}</div>}
      </div>
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return (
    <Alert level="error" title="No se pudieron cargar los datos">
      {error}
      {onRetry && (
        <div className="mt">
          <Button size="sm" icon="refresh" onClick={onRetry}>
            Reintentar
          </Button>
        </div>
      )}
    </Alert>
  );
}

// ───────────── Formularios ─────────────

export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | null; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {hint && !error && <span className="field__hint">{hint}</span>}
      {error && <span className="field__error">{error}</span>}
    </div>
  );
}

export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={`input ${p.className ?? ''}`} />;
export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => <select {...p} className={`select ${p.className ?? ''}`} />;
export const Textarea = (p: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...p} className={`textarea ${p.className ?? ''}`} />;

export function Checkbox({ label, checked, onChange }: { label: ReactNode; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="checkbox">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

// ───────────── Pestañas ─────────────

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: Array<{ id: T; label: string }>; value: T; onChange: (v: T) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.id} role="tab" aria-selected={value === t.id} className={`tab ${value === t.id ? 'active' : ''}`} onClick={() => onChange(t.id)}>
          {t.label}
        </button>
      ))}
    </div>
  );
}

// ───────────── Modal ─────────────

export function Modal({ title, onClose, children, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'modal--wide' : ''}`} role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined}>
        <div className="modal__head">
          <h2>{title}</h2>
          <Button variant="ghost" icon="x" onClick={onClose} aria-label="Cerrar" />
        </div>
        <div className="modal__body">{children}</div>
      </div>
    </div>
  );
}

/**
 * Diálogo de confirmación. Si `typeToConfirm` está presente, el usuario debe
 * escribir ese texto exacto para habilitar la acción (operaciones destructivas).
 */
export function ConfirmDialog({
  title,
  message,
  confirmLabel = 'Confirmar',
  danger,
  typeToConfirm,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  typeToConfirm?: string;
  onConfirm: (typed: string) => Promise<void> | void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ok = !typeToConfirm || typed === typeToConfirm;
  return (
    <Modal title={title} onClose={onClose}>
      <div className="stack">
        <div>{message}</div>
        {children}
        {typeToConfirm && (
          <Field label={`Escriba "${typeToConfirm}" para confirmar`}>
            {(id) => <Input id={id} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoFocus />}
          </Field>
        )}
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button
            variant={danger ? 'danger' : 'primary'}
            disabled={!ok}
            loading={busy}
            onClick={async () => {
              setBusy(true);
              setErr(null);
              try {
                await onConfirm(typed);
                onClose();
              } catch (e) {
                setErr(errorMessage(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Muestra una contraseña generada una sola vez. */
export function SecretReveal({ secret, onClose }: { secret: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal title="Contraseña generada" onClose={onClose}>
      <div className="stack">
        <Alert level="warning" title="Guárdela ahora">
          Esta contraseña no se almacena en el panel y no volverá a mostrarse.
        </Alert>
        <pre className="code-block">{secret}</pre>
        <div className="form-actions">
          <Button
            icon={copied ? 'check' : 'file'}
            onClick={() => {
              void navigator.clipboard?.writeText(secret).then(() => setCopied(true));
            }}
          >
            {copied ? 'Copiada' : 'Copiar'}
          </Button>
          <Button variant="primary" onClick={onClose}>
            Entendido
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ───────────── Notificaciones ─────────────

type Toast = { id: number; kind: 'success' | 'error' | 'info'; text: string };
const ToastCtx = createContext<{ push: (kind: Toast['kind'], text: string) => void }>({ push: () => {} });

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const push = useCallback((kind: Toast['kind'], text: string) => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x.slice(-4), { id, kind, text }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), kind === 'error' ? 9000 : 4500);
  }, []);
  return (
    <ToastCtx.Provider value={{ push }}>
      {children}
      <div className="toasts" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast toast--${t.kind}`}>
            <Icon name={t.kind === 'success' ? 'check' : t.kind === 'error' ? 'alert' : 'info'} />
            <div>{t.text}</div>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  const { push } = useContext(ToastCtx);
  return {
    success: (t: string) => push('success', t),
    error: (e: unknown) => push('error', errorMessage(e)),
    info: (t: string) => push('info', t),
  };
}

/**
 * Ejecuta una acción mostrando el resultado en un toast. Devuelve un par
 * [run, busy] para enlazarlo a botones.
 */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const run = useCallback(
    async (key: string, fn: () => Promise<unknown>, successMsg?: string) => {
      setBusy(key);
      try {
        await fn();
        if (successMsg) toast.success(successMsg);
        return true;
      } catch (e) {
        toast.error(e);
        return false;
      } finally {
        setBusy(null);
      }
    },
    [],
  );
  return { run, busy };
}
