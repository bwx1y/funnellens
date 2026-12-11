import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { apiRequest, refreshSessionToken } from './lib/supabase.js';

const LOCAL_SESSION_KEY = 'funnellens_session';
const REFRESH_INTERVAL_MS = 15 * 60 * 1000;

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [session, setSession] = useState(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const saved = localStorage.getItem(LOCAL_SESSION_KEY);
    if (saved) {
      try {
        setSession(JSON.parse(saved));
      } catch {
        localStorage.removeItem(LOCAL_SESSION_KEY);
      }
    }
    setReady(true);

    const onUpdated = (e) => {
      if (e?.detail) setSession(e.detail);
    };
    const onExpired = () => {
      localStorage.removeItem(LOCAL_SESSION_KEY);
      setSession(null);
    };
    window.addEventListener('funnellens:session-updated', onUpdated);
    window.addEventListener('funnellens:session-expired', onExpired);
    return () => {
      window.removeEventListener('funnellens:session-updated', onUpdated);
      window.removeEventListener('funnellens:session-expired', onExpired);
    };
  }, []);

  useEffect(() => {
    if (!session?.refresh_token) return undefined;
    const id = setInterval(() => {
      refreshSessionToken().catch(() => {});
    }, REFRESH_INTERVAL_MS);
    return () => clearInterval(id);
  }, [session?.refresh_token]);

  const value = useMemo(() => ({
    session,
    ready,
    configured: true,
    signIn: async (email, password) => {
      const cleanEmail = email.trim().toLowerCase();
      try {
        const res = await apiRequest('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email: cleanEmail, password }),
        });
        // BE returns token as { key, exp, refreshToken }; extract the JWT string from .key
        const tokenObj = res?.token || res?.data?.token;
        const tokenStr = typeof tokenObj === 'string' ? tokenObj : tokenObj?.key;
        if (!tokenStr) {
          return { data: null, error: { message: 'Token autentikasi tidak diterima dari server.' } };
        }
        const nextSession = {
          access_token: tokenStr,
          refresh_token: res?.refreshToken || tokenObj?.refreshToken || null,
          token_exp: tokenObj?.exp || null,
          user: {
            id: res.id,
            email: res.email || cleanEmail,
            fullName: res.fullName || cleanEmail,
            role: res.role || 'ADMIN',
            tenant: res.tenant || null,
            user_metadata: { name: res.fullName || cleanEmail },
          },
        };
        localStorage.setItem(LOCAL_SESSION_KEY, JSON.stringify(nextSession));
        setSession(nextSession);
        return { data: { session: nextSession }, error: null };
      } catch (err) {
        return { data: null, error: { message: err.message || 'Gagal masuk ke server.' } };
      }
    },
    register: async ({ fullName, email, password, confirmPassword, tenantName, tenantAddress }) => {
      try {
        const res = await apiRequest('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            fullName,
            email: email.trim().toLowerCase(),
            password,
            confirmPassword,
            tenant: {
              name: tenantName,
              address: tenantAddress || '-',
            },
          }),
        });
        return { data: res, error: null };
      } catch (err) {
        return { data: null, error: { message: err.message || 'Gagal mendaftar.' } };
      }
    },
    signOut: async () => {
      const refreshToken = session?.refresh_token;
      localStorage.removeItem(LOCAL_SESSION_KEY);
      setSession(null);
      if (refreshToken) {
        apiRequest('/api/auth/logout', {
          method: 'POST',
          body: JSON.stringify({ refreshToken }),
        }).catch(() => {});
      }
    },
  }), [session, ready]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);
