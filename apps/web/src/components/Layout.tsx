import { useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import type { Permission } from '@dogpanel/shared';
import { useAuth } from '../lib/auth';
import { useQuery } from '../lib/hooks';
import { SecurityNotices } from '../pages/Mfa';
import { Icon, Logo, type IconName } from './Icon';
import { Button } from './ui';

interface NavItem {
  to: string;
  label: string;
  icon: IconName;
  perm: Permission;
}

export const NAV: Array<{ group: string; items: NavItem[] }> = [
  {
    group: 'General',
    items: [
      { to: '/', label: 'Dashboard', icon: 'dashboard', perm: 'dashboard:read' },
      { to: '/', label: 'Inicio', icon: 'dashboard', perm: 'my:use' },
    ],
  },
  {
    group: 'Hosting de clientes',
    items: [
      { to: '/clients', label: 'Clientes', icon: 'users', perm: 'accounts:read' },
      { to: '/plans', label: 'Planes', icon: 'package', perm: 'plans:read' },
    ],
  },
  {
    group: 'Hosting',
    items: [
      { to: '/sites', label: 'Sitios web', icon: 'globe', perm: 'sites:read' },
      { to: '/apps', label: 'Aplicaciones', icon: 'app', perm: 'apps:control' },
      { to: '/installer', label: 'Instalador de aplicaciones', icon: 'download', perm: 'sites:read' },
      { to: '/php', label: 'PHP', icon: 'cog', perm: 'sites:read' },
      { to: '/domains', label: 'Dominios y DNS', icon: 'dns', perm: 'domains:read' },
      { to: '/ssl', label: 'SSL / TLS', icon: 'lock', perm: 'ssl:read' },
      { to: '/files', label: 'Archivos', icon: 'folder', perm: 'files:read' },
      { to: '/databases', label: 'Bases de datos', icon: 'database', perm: 'databases:read' },
      { to: '/sftp', label: 'SFTP', icon: 'key', perm: 'sftp:read' },
      { to: '/mail', label: 'Correo', icon: 'mail', perm: 'mail:read' },
    ],
  },
  {
    group: 'Operación',
    items: [
      { to: '/backups', label: 'Backups', icon: 'archive', perm: 'backups:read' },
      { to: '/cron', label: 'Tareas cron', icon: 'clock', perm: 'cron:read' },
      { to: '/logs', label: 'Logs', icon: 'logs', perm: 'logs:read' },
      { to: '/tasks', label: 'Tareas', icon: 'tasks', perm: 'tasks:read' },
    ],
  },
  {
    group: 'Servidor',
    items: [
      { to: '/webserver', label: 'Servidor web', icon: 'server', perm: 'webserver:read' },
      { to: '/services', label: 'Servicios', icon: 'activity', perm: 'services:read' },
      { to: '/security', label: 'Seguridad', icon: 'shield', perm: 'security:read' },
      { to: '/software', label: 'Software', icon: 'package', perm: 'software:read' },
      { to: '/updates', label: 'Actualizaciones', icon: 'refresh', perm: 'software:read' },
    ],
  },
  {
    group: 'Panel',
    items: [
      { to: '/admins', label: 'Administradores', icon: 'users', perm: 'users:read' },
      { to: '/panel-update', label: 'Actualizar DOGPANEL', icon: 'download', perm: 'panel:update' },
      { to: '/settings', label: 'Ajustes', icon: 'cog', perm: 'dashboard:read' },
    ],
  },
];

/** Tema claro/oscuro. Se guarda como texto plano (lo lee public/theme.js antes del primer pintado). */
export function useTheme(): [string, () => void] {
  const [theme, setTheme] = useState<string>(() => document.documentElement.dataset.theme ?? 'dark');
  const toggle = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem('dp-theme', next);
    } catch {
      /* almacenamiento no disponible */
    }
    setTheme(next);
  };
  return [theme, toggle];
}

export function Layout({ children }: { children: ReactNode }) {
  const { me, logout, can } = useAuth();
  const [open, setOpen] = useState(false);
  const [theme, toggleTheme] = useTheme();
  const loc = useLocation();
  // Avisos de pendientes, solo para administradores. Leen lo ya comprobado: no consultan GitHub ni los repositorios.
  const notice = useQuery<{ version: string | null }>(can('panel:update') ? '/panel-update/notice' : null, { interval: 60_000 });
  const updates = useQuery<{ pending: number }>(can('software:read') ? '/updates/notice' : null, { interval: 60_000 });
  useEffect(() => {
    const refresh = () => (void notice.reload(), void updates.reload());
    window.addEventListener('dp:notices', refresh);
    return () => window.removeEventListener('dp:notices', refresh);
  }, [notice.reload, updates.reload]);
  // Al cambiar de sección se vuelve a mirar: tras actualizar, el color desaparece enseguida.
  useEffect(() => void (notice.reload(), updates.reload()), [loc.pathname]);
  const pending: Record<string, string | null> = {
    '/panel-update': notice.data?.version ? `Versión ${notice.data.version} disponible` : null,
    '/updates': updates.data?.pending ? `${updates.data.pending} paquete(s) por actualizar` : null,
  };
  const current = NAV.flatMap((g) => g.items).find((i) => (i.to === '/' ? loc.pathname === '/' : loc.pathname.startsWith(i.to)));

  return (
    <div className="layout">
      <aside className={`sidebar ${open ? 'open' : ''}`} aria-label="Navegación principal">
        <div className="sidebar__brand">
          <Logo />
          <div>
            DOG<span>PANEL</span>
          </div>
        </div>
        <nav className="nav">
          {NAV.map((g) => {
            const items = g.items.filter((i) => can(i.perm));
            if (!items.length) return null;
            return (
              <div key={g.group}>
                <div className="nav__group">{g.group}</div>
                {items.map((i) => (
                  <NavLink key={i.to} to={i.to} end={i.to === '/'} className={({ isActive }) => `nav__link ${isActive ? 'active' : ''} ${pending[i.to] ? 'nav__link--pending' : ''}`} title={pending[i.to] ?? undefined} onClick={() => setOpen(false)}>
                    <Icon name={i.icon} />
                    {i.label}
                  </NavLink>
                ))}
              </div>
            );
          })}
        </nav>
      </aside>
      {open && <div className="sidebar-backdrop" onClick={() => setOpen(false)} />}
      <div className="main">
        {me?.sandbox && (
          <div className="banner" role="status">
            <Icon name="alert" />
            Modo sandbox: el agente no ejecuta comandos privilegiados; las operaciones del sistema se simulan y se registran.
          </div>
        )}
        <header className="header">
          <Button className="header__menu" variant="ghost" icon="menu" aria-label="Abrir menú" onClick={() => setOpen(true)} />
          <div className="header__title">{me?.user.role === 'client' && loc.pathname === '/' ? 'Inicio' : (current?.label ?? 'DOGPANEL')}</div>
          {me?.service && (
            <Link to="/" className="header__service" title="Servicio que está administrando (cambiar en Inicio)">
              {me.user.username} · {me.service.planName}
              {me.service.domain && ` · ${me.service.domain}`}
            </Link>
          )}
          <div className="header__spacer" />
          <Button variant="ghost" icon={theme === 'dark' ? 'sun' : 'moon'} aria-label="Cambiar tema" title="Cambiar tema" onClick={toggleTheme} />
          <span className="row small muted">
            <Icon name="user" size={16} />
            <strong style={{ color: 'var(--text)' }}>{me?.user.username}</strong>
            <span className="badge badge--plain">{me?.user.role === 'admin' ? 'principal' : me?.user.role === 'staff' ? 'administrador' : 'cliente'}</span>
          </span>
          <Button variant="ghost" icon="logout" aria-label="Cerrar sesión" title="Cerrar sesión" onClick={() => void logout()} />
        </header>
        <main className="content">
          <SecurityNotices />
          {notice.data?.version && loc.pathname !== '/panel-update' && (
            <div className="banner" role="status">
              <Icon name="download" />
              Hay una versión nueva de DOGPANEL ({notice.data.version}).&nbsp;<Link to="/panel-update">Ver los cambios</Link>
            </div>
          )}
          {children}
        </main>
      </div>
    </div>
  );
}
