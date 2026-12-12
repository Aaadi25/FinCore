'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { setSession } from '@/lib/session';
import type { Role } from '@/lib/types';
import { useSession } from './useSession';
import { Loading } from './ui';

const NAV: { href: string; label: string; roles: Role[] }[] = [
  { href: '/dashboard', label: 'Dashboard', roles: ['customer'] },
  { href: '/transfers', label: 'Transfers', roles: ['customer'] },
  { href: '/beneficiaries', label: 'Beneficiaries', roles: ['customer'] },
  { href: '/disputes', label: 'Disputes', roles: ['customer', 'support_agent', 'finance_admin'] },
  { href: '/statements', label: 'Statements', roles: ['customer'] },
  { href: '/assistant', label: 'Assistant', roles: ['customer', 'support_agent', 'operations_analyst', 'finance_admin'] },
  { href: '/ops', label: 'Operations', roles: ['support_agent', 'operations_analyst', 'finance_admin', 'platform_admin'] },
  { href: '/security', label: 'Security', roles: ['customer', 'support_agent', 'operations_analyst', 'finance_admin', 'platform_admin'] },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const { session, ready } = useSession();
  const router = useRouter();
  const path = usePathname();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (ready && !session) router.replace('/login');
  }, [ready, session, router]);
  if (!ready || !session) return <Loading />;
  const items = NAV.filter((n) => n.roles.includes(session.user.role));

  async function logout() {
    try {
      await apiFetch('/v1/auth/logout', { method: 'POST', body: { refreshToken: session!.refreshToken }, auth: false });
    } finally {
      setSession(null);
      router.replace('/login');
    }
  }

  return (
    <div className="min-h-screen">
      <div className="bg-amber-50 px-4 py-1 text-center text-xs text-amber-900" role="note">
        Training environment — all balances and payments are <strong>simulated</strong>. No real money moves.
      </div>
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3">
          <Link href={items[0]?.href ?? '/'} className="text-lg font-bold text-blue-700">FinCore</Link>
          <button className="btn-secondary md:hidden" aria-expanded={open} aria-controls="main-nav" onClick={() => setOpen((v) => !v)}>Menu</button>
          <nav id="main-nav" aria-label="Main" className={`${open ? 'flex' : 'hidden'} absolute left-0 right-0 top-24 z-40 flex-col gap-1 bg-white p-4 shadow md:static md:flex md:flex-row md:p-0 md:shadow-none`}>
            {items.map((n) => (
              <Link key={n.href} href={n.href} onClick={() => setOpen(false)} aria-current={path.startsWith(n.href) ? 'page' : undefined}
                className={`rounded-md px-3 py-1.5 text-sm ${path.startsWith(n.href) ? 'bg-blue-50 font-medium text-blue-700' : 'text-slate-600 hover:bg-slate-100'}`}>
                {n.label}
              </Link>
            ))}
          </nav>
          <div className="hidden items-center gap-3 text-sm md:flex">
            <span className="text-slate-500">{session.user.email} · <span className="font-medium">{session.user.role.replace('_', ' ')}</span></span>
            <button className="btn-secondary" onClick={logout}>Sign out</button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-8">{children}</main>
    </div>
  );
}
