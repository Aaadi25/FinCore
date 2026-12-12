'use client';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { apiFetch, friendly } from '@/lib/api';
import { setSession } from '@/lib/session';
import { ErrorBox, PageHeader } from '@/components/ui';

export default function SecurityPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  async function logoutAll() {
    try {
      await apiFetch('/v1/auth/logout-all', { method: 'POST' });
      setSession(null);
      router.replace('/login');
    } catch (e) {
      setError(friendly(e));
    }
  }
  return (
    <>
      <PageHeader title="Security" />
      <section className="card max-w-lg space-y-3">
        <p className="text-sm text-slate-600">Sign-in always requires your password and a one-time code (simulated SMS). Adding beneficiaries and other sensitive actions ask you to confirm again.</p>
        {error && <ErrorBox message={error} />}
        <button className="btn" onClick={logoutAll}>Sign out of all devices</button>
      </section>
    </>
  );
}
