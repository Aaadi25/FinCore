import type { User } from './types';

/**
 * Session storage. Tokens are kept in memory and mirrored to sessionStorage (tab-scoped, cleared on
 * close) so a refresh keeps the demo usable. Production note (docs/SECURITY.md): move the refresh
 * token to an httpOnly SameSite=strict cookie via a BFF route to remove it from JS reach.
 */
export interface Session {
  accessToken: string;
  refreshToken: string;
  user: User;
}

const KEY = 'fincore.session';
let current: Session | null = null;
const listeners = new Set<(s: Session | null) => void>();

export function getSession(): Session | null {
  if (current) return current;
  if (typeof window === 'undefined') return null;
  const raw = window.sessionStorage.getItem(KEY);
  current = raw ? (JSON.parse(raw) as Session) : null;
  return current;
}

export function setSession(s: Session | null) {
  current = s;
  if (typeof window !== 'undefined') {
    if (s) window.sessionStorage.setItem(KEY, JSON.stringify(s));
    else window.sessionStorage.removeItem(KEY);
  }
  listeners.forEach((l) => l(s));
}

export function onSession(l: (s: Session | null) => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}
