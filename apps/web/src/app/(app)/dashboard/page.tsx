'use client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { apiFetch, friendly, newIdempotencyKey } from '@/lib/api';
import { dateTime, money } from '@/lib/format';
import type { LedgerLine, Transfer, Wallet } from '@/lib/types';
import { Empty, ErrorBox, Loading, PageHeader, SimulatedBadge, StatusBadge } from '@/components/ui';

export default function Dashboard() {
  const qc = useQueryClient();
  const wallets = useQuery({ queryKey: ['wallets'], queryFn: async () => (await apiFetch<Wallet[]>('/v1/wallets')).data });
  const transfers = useQuery({ queryKey: ['transfers', 'recent'], queryFn: async () => (await apiFetch<Transfer[]>('/v1/transfers?limit=5')).data });
  const main = wallets.data?.[0];
  const ledger = useQuery({
    queryKey: ['ledger', main?.id],
    enabled: !!main,
    queryFn: async () => (await apiFetch<LedgerLine[]>(`/v1/wallets/${main!.id}/transactions?limit=8`)).data,
  });
  const [amount, setAmount] = useState('100.00');
  const [msg, setMsg] = useState<string | null>(null);
  const topUp = useMutation({
    mutationFn: async () => {
      const pi = await apiFetch('/v1/payment-intents', { method: 'POST', body: { walletId: main!.id, amount }, idempotencyKey: newIdempotencyKey() });
      // TEST MODE: complete checkout at the simulated provider, which sends a signed webhook
      await apiFetch(`/v1/payment-intents/${pi.data.id}/simulate`, { method: 'POST', body: { outcome: 'succeeded' } });
      return pi.data;
    },
    onSuccess: () => {
      setMsg('Top-up confirmed by SimPay (test mode).');
      qc.invalidateQueries({ queryKey: ['wallets'] });
      qc.invalidateQueries({ queryKey: ['ledger'] });
    },
    onError: (e) => setMsg(friendly(e)),
  });

  return (
    <>
      <PageHeader title="Dashboard">
        <Link className="btn" href="/transfers">Send money</Link>
      </PageHeader>
      {wallets.isLoading && <Loading />}
      {wallets.error && <ErrorBox message={friendly(wallets.error)} />}
      <section aria-label="Wallets" className="grid gap-4 md:grid-cols-3">
        {wallets.data?.map((w) => (
          <div key={w.id} className="card" data-testid="wallet-card">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-medium text-slate-500">{w.nickname}</h2>
              <SimulatedBadge />
            </div>
            <p className="mt-2 text-3xl font-semibold" aria-label="Available balance">{money(w.availableBalance, w.currency)}</p>
            <p className="mt-1 text-xs text-slate-500">Ledger {money(w.ledgerBalance, w.currency)} · Held {money(w.heldAmount, w.currency)} · {w.status}</p>
          </div>
        ))}
        {main && (
          <form className="card space-y-3" onSubmit={(e) => { e.preventDefault(); setMsg(null); topUp.mutate(); }}>
            <h2 className="font-medium">Top up (SimPay test mode)</h2>
            <label className="label" htmlFor="topup">Amount</label>
            <input id="topup" className="input" value={amount} onChange={(e) => setAmount(e.target.value)} pattern="^\d+(\.\d{1,2})?$" required />
            <button className="btn w-full" disabled={topUp.isPending}>{topUp.isPending ? 'Waiting for provider…' : 'Add simulated funds'}</button>
            {msg && <p role="status" className="text-sm text-slate-600">{msg}</p>}
          </form>
        )}
      </section>

      <div className="mt-8 grid gap-6 md:grid-cols-2">
        <section className="card" aria-labelledby="recent-transfers">
          <h2 id="recent-transfers" className="mb-3 font-semibold">Recent transfers</h2>
          {transfers.isLoading ? <Loading /> : !transfers.data?.length ? <Empty>No transfers yet.</Empty> : (
            <table>
              <thead><tr><th>Date</th><th>Amount</th><th>Status</th></tr></thead>
              <tbody>
                {transfers.data.map((t) => (
                  <tr key={t.id}><td>{dateTime(t.createdAt)}</td><td>{money(t.amount, t.currency)}</td><td><StatusBadge status={t.status} /></td></tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
        <section className="card" aria-labelledby="ledger">
          <h2 id="ledger" className="mb-3 font-semibold">Ledger activity</h2>
          {ledger.isLoading ? <Loading /> : !ledger.data?.length ? <Empty>No activity yet. Top up to get started.</Empty> : (
            <table>
              <thead><tr><th>Date</th><th>Type</th><th className="text-right">Amount</th></tr></thead>
              <tbody>
                {ledger.data.map((l) => (
                  <tr key={l.journalId + l.direction}>
                    <td>{dateTime(l.postedAt)}</td>
                    <td className="capitalize">{l.kind}</td>
                    <td className={`text-right ${l.direction === 'credit' ? 'text-green-700' : 'text-slate-900'}`}>{l.direction === 'credit' ? '+' : '−'}{money(l.amount, main?.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </>
  );
}
