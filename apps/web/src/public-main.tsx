import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ToastProvider } from './components/ui';
import { PublicSiteContext, type PublicSite } from './lib/publicSite';
import { OrderPage, PublicHome, SignupPage, TermsPage } from './pages/Public';
import './styles.css';

/** El inicio de sesión nunca viaja por HTTP: se abre en el portal cifrado. */
function ToPortal({ base, path }: { base: string; path: string }) {
  window.location.replace(`${base}${path}`);
  return null;
}

/** Web pública del servidor. No incluye ninguna pantalla de administración ni de inicio de sesión. */
async function start() {
  // Nginx publica los puertos configurados por el instalador.
  const cfg = await fetch('/public-config.json')
    .then((r) => r.json() as Promise<{ panelPort: number; httpsPort: number }>)
    .catch(() => ({ panelPort: 8443, httpsPort: 443 }));
  const { hostname, protocol } = window.location;
  // Los clientes entran por el portal cifrado (443), no por el puerto de administración, que puede
  // estar restringido por IP. Solo si el 443 no está disponible se usa el del panel.
  const panelUrl = cfg.httpsPort ? `https://${hostname}${cfg.httpsPort === 443 ? '' : `:${cfg.httpsPort}`}` : `https://${hostname}:${cfg.panelPort}`;
  const site: PublicSite = { panelUrl, secureUrl: protocol === 'https:' ? '' : panelUrl };

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <PublicSiteContext.Provider value={site}>
        <BrowserRouter>
          <ToastProvider>
            <Routes>
              <Route path="/" element={<PublicHome />} />
              <Route path="/registro" element={<SignupPage />} />
              <Route path="/pago/:token" element={<OrderPage />} />
              <Route path="/terminos" element={<TermsPage />} />
              <Route path="/login" element={<ToPortal path="/login" base={panelUrl} />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </ToastProvider>
        </BrowserRouter>
      </PublicSiteContext.Provider>
    </StrictMode>,
  );
}

void start();
