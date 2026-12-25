import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ToastProvider } from './components/ui';
import { PublicSiteContext, type PublicSite } from './lib/publicSite';
import { CheckoutPage, PublicHome, SignupPage } from './pages/Public';
import './styles.css';

/** Web pública del servidor. No incluye ninguna pantalla de administración ni de inicio de sesión. */
async function start() {
  // Nginx publica los puertos configurados por el instalador.
  const cfg = await fetch('/public-config.json')
    .then((r) => r.json() as Promise<{ panelPort: number; httpsPort: number }>)
    .catch(() => ({ panelPort: 8443, httpsPort: 443 }));
  const { hostname, protocol } = window.location;
  const panelUrl = `https://${hostname}:${cfg.panelPort}`;
  const site: PublicSite = {
    panelUrl,
    secureUrl: protocol === 'https:' ? '' : cfg.httpsPort ? `https://${hostname}${cfg.httpsPort === 443 ? '' : `:${cfg.httpsPort}`}` : panelUrl,
  };

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <PublicSiteContext.Provider value={site}>
        <BrowserRouter>
          <ToastProvider>
            <Routes>
              <Route path="/" element={<PublicHome />} />
              <Route path="/registro" element={<SignupPage />} />
              <Route path="/pago/:token" element={<CheckoutPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </ToastProvider>
        </BrowserRouter>
      </PublicSiteContext.Provider>
    </StrictMode>,
  );
}

void start();
