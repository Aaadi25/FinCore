'use client';
import { useEffect, useState } from 'react';
import { getSession, onSession, type Session } from '@/lib/session';

export function useSession() {
  const [s, setS] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setS(getSession());
    setReady(true);
    const off = onSession(setS);
    return () => {
      off();
    };
  }, []);
  return { session: s, ready };
}

export const isStaff = (role?: string) => !!role && role !== 'customer';
