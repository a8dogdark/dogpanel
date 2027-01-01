import type { ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import type { Permission } from '@dogpanel/shared';
import { useAuth } from './lib/auth';
import { useQuery } from './lib/hooks';
import { Layout } from './components/Layout';
import { Empty, Loading } from './components/ui';
import { ChangePasswordPage, LoginPage } from './pages/Auth';
import { MfaPage } from './pages/Mfa';
import { DashboardPage } from './pages/Dashboard';
import { AppsPage, SitesPage } from './pages/Sites';
import { DomainsPage, SslPage } from './pages/Domains';
import { FilesPage } from './pages/Files';
import { DatabasesPage } from './pages/Databases';
import { SftpPage } from './pages/Sftp';
import { BackupsPage } from './pages/Backups';
import { CronPage } from './pages/Cron';
import { LogsPage } from './pages/Logs';
import { MailPage } from './pages/Mail';
import { ServicesPage, SoftwarePage, WebServerPage } from './pages/Server';
import { UpdatesPage } from './pages/Updates';
import { PanelUpdatePage } from './pages/PanelUpdate';
import { SecurityPage } from './pages/Security';
import { AdminsPage } from './pages/Admins';
import { ClientsPage } from './pages/Clients';
import { PlansPage } from './pages/Plans';
import { ClientHomePage } from './pages/ClientHome';
import { LandingPage } from './pages/Landing';
import { InstallerPage } from './pages/Installer';
import { PhpPage } from './pages/Php';
import { SettingsPage, TasksPage } from './pages/Settings';

function Guard({ perm, children }: { perm: Permission; children: ReactNode }) {
  const { can } = useAuth();
  if (!can(perm)) return <Empty icon="lock" title="Acceso denegado">Su rol no tiene permiso para ver esta sección.</Empty>;
  return <>{children}</>;
}

/** En el puerto del panel, "/" es el inicio de sesión; el portal de clientes (443) conserva la bienvenida. */
function VisitorHome() {
  const q = useQuery<{ portal: boolean }>('/public/config');
  if (!q.data && !q.error) return <Loading />;
  return q.data?.portal ? <LandingPage /> : <LoginPage />;
}

export function App() {
  const { me, loading } = useAuth();
  if (loading) return <Loading />;
  // Visitantes sin sesión: el inicio de sesión (y la bienvenida en el portal). Nada más.
  if (!me) {
    return (
      <Routes>
        <Route path="/" element={<VisitorHome />} />
        <Route path="*" element={<LoginPage />} />
      </Routes>
    );
  }
  // Sin superar el segundo factor no hay ninguna sección (la API también lo impide).
  if (me.mfa !== 'ok') return <MfaPage />;
  if (me.user.mustChangePassword) return <ChangePasswordPage forced />;
  const routes: Array<[string, Permission, ReactNode]> = [
    ['/', me.user.role === 'client' ? 'my:use' : 'dashboard:read', me.user.role === 'client' ? <ClientHomePage /> : <DashboardPage />],
    ['/clients', 'accounts:read', <ClientsPage />],
    ['/plans', 'plans:read', <PlansPage />],
    ['/sites', 'sites:read', <SitesPage />],
    ['/apps', 'apps:control', <AppsPage />],
    ['/domains', 'domains:read', <DomainsPage />],
    ['/php', 'sites:read', <PhpPage />],
    ['/installer', 'sites:read', <InstallerPage />],
    ['/ssl', 'ssl:read', <SslPage />],
    ['/files', 'files:read', <FilesPage />],
    ['/databases', 'databases:read', <DatabasesPage />],
    ['/sftp', 'sftp:read', <SftpPage />],
    ['/mail', 'mail:read', <MailPage />],
    ['/backups', 'backups:read', <BackupsPage />],
    ['/cron', 'cron:read', <CronPage />],
    ['/logs', 'logs:read', <LogsPage />],
    ['/tasks', 'tasks:read', <TasksPage />],
    ['/webserver', 'webserver:read', <WebServerPage />],
    ['/services', 'services:read', <ServicesPage />],
    ['/security', 'security:read', <SecurityPage />],
    ['/software', 'software:read', <SoftwarePage />],
    ['/updates', 'software:read', <UpdatesPage />],
    ['/panel-update', 'panel:update', <PanelUpdatePage />],
    ['/admins', 'users:read', <AdminsPage />],
    ['/settings', 'dashboard:read', <SettingsPage />],
  ];

  return (
    <Layout>
      <Routes>
        {routes.map(([path, perm, el]) => (
          <Route key={path} path={path} element={<Guard perm={perm}>{el}</Guard>} />
        ))}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Layout>
  );
}
