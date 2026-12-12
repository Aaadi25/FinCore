'use client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch, friendly } from '@/lib/api';
import { dateTime, money } from '@/lib/format';
import type { Dispute, Transfer } from '@/lib/types';
import { useSession } from '@/components/useSession';
import { Empty, ErrorBox, Loading, PageHeader, StatusBadge } from '@/components/ui';

export default function DisputesPage() {
  const { session } = useSession();
  const isCustomer = session?.user.role === 'customer';
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['disputes'], queryFn: async () => (await apiFetch<Dispute[]>('/v1/disputes')).data });
  const transfers = useQuery({ queryKey: ['transfers', 'completed'], enabled: isCustomer, queryFn: async () => (await apiFetch<Transfer[]>('/v1/transfers?status=completed&limit=50')).data });
  const [form, setForm] = useState({ transferId: '', reasonCode: 'unauthorized', description: '' });
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setOk(null);
    if (!form.transferId) return setError('Choose the transfer you want to dispute.');
    if (form.description.trim().length < 10) return setError('Please describe what happened (at least 10 characters).');
    try {
      await apiFetch('/v1/disputes', { method: 'POST', body: form });
      setOk('Dispute submitted. A support agent will review it.');
      setForm({ transferId: '', reasonCode: 'unauthorized', description: '' });
      qc.invalidateQueries({ queryKey: ['disputes'] });
    } catch (err) {
      setError(friendly(err));
    }
  }

  return (
    <>
      <PageHeader title={isCustomer ? 'My disputes' : 'Dispute queue'} />
      <div className={`grid gap-6 ${isCustomer ? 'md:grid-cols-[360px_1fr]' : ''}`}>
        {isCustomer && (
          <form className="card space-y-4" onSubmit={submit} aria-label="Raise a dispute">
            <h2 className="font-semibold">Raise a dispute</h2>
            {error && <ErrorBox message={error} />}
            {ok && <p role="status" className="rounded-lg bg-green-50 p-3 text-sm text-green-800">{ok}</p>}
            <div>
              <label className="label" htmlFor="transferId">Transfer</label>
              <select id="transferId" className="input" value={form.transferId} onChange={(e) => setForm({ ...form, transferId: e.target.value })}>
                <option value="">Select…</option>
                {transfers.data?.map((t) => <option key={t.id} value={t.id}>{dateTime(t.createdAt)} — {money(t.amount, t.currency)}</option>)}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="reasonCode">Reason</label>
              <select id="reasonCode" className="input" value={form.reasonCode} onChange={(e) => setForm({ ...form, reasonCode: e.target.value })}>
                {['unauthorized', 'duplicate', 'not_received', 'incorrect_amount', 'other'].map((r) => <option key={r} value={r}>{r.replace('_', ' ')}</option>)}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="description">What happened?</label>
              <textarea id="description" className="input min-h-24" maxLength={2000} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
            <button className="btn w-full">Submit dispute</button>
          </form>
        )}
        <section className="card overflow-x-auto">
          {list.isLoading ? <Loading /> : list.error ? <ErrorBox message={friendly(list.error)} /> : !list.data?.length ? <Empty>No disputes.</Empty> : (
            <table>
              <thead><tr><th>Opened</th><th>Reason</th><th>Description</th><th>Status</th></tr></thead>
              <tbody>
                {list.data.map((d) => (
                  <tr key={d.id}><td>{dateTime(d.createdAt)}</td><td>{d.reasonCode}</td><td className="max-w-xs truncate">{d.description}</td><td><StatusBadge status={d.status} /></td></tr>
                ))}
              </tbody>
            </table>
          )}
          {!isCustomer && <p className="mt-3 text-xs text-slate-500">Triage and AI-assisted review are on the Operations page.</p>}
        </section>
      </div>
    </>
  );
}
