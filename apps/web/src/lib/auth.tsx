import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { AdminPermission, MeDTO, Permission } from '@dogpanel/shared';
import { useNavigate } from 'react-router-dom';
import { api, ApiError, setCsrfToken, setUnauthenticatedHandler } from './api';

interface AuthState {
  me: MeDTO | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  can: (p: Permission) => boolean;
  /**
   * Restringe controles solo a los administradores secundarios; para la cuenta principal y los clientes
   * es siempre cierto (a estos los limita `can`). La API manda.
   */
  allow: (p: AdminPermission) => boolean;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<MeDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const navigate = useNavigate();

  const refresh = useCallback(async () => {
    try {
      const m = await api.get<MeDTO>('/auth/me');
      setCsrfToken(m.csrfToken);
      setMe(m);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setCsrfToken(null);
        setMe(null);
      } else {
        throw e;
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setUnauthenticatedHandler(() => {
      setCsrfToken(null);
      setMe(null);
    });
    refresh().catch(() => setLoading(false));
  }, [refresh]);

  const login = useCallback(
    async (username: string, password: string) => {
      const r = await api.post<{ csrfToken: string }>('/auth/login', { username, password });
      setCsrfToken(r.csrfToken);
      await refresh();
      // Cada rol empieza en su propio inicio, nunca en la sección que quedó abierta antes.
      navigate('/', { replace: true });
    },
    [refresh, navigate],
  );

  const logout = useCallback(async () => {
    await api.post('/auth/logout').catch(() => {});
    setCsrfToken(null);
    setMe(null);
    navigate('/login', { replace: true });
  }, [navigate]);

  const can = useCallback((p: Permission) => Boolean(me?.permissions.includes(p)), [me]);

  const allow = useCallback((p: AdminPermission) => me?.user.role !== 'staff' || Boolean(me.adminPermissions?.includes(p)), [me]);

  return <Ctx.Provider value={{ me, loading, login, logout, refresh, can, allow }}>{children}</Ctx.Provider>;
}

/** Sesión si la hay; la web pública se muestra sin AuthProvider. */
export function useOptionalAuth(): AuthState | null {
  return useContext(Ctx);
}

export function useAuth(): AuthState {
  const c = useContext(Ctx);
  if (!c) throw new Error('useAuth fuera de AuthProvider');
  return c;
}
