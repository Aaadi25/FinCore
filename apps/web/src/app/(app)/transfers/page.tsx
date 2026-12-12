'use client';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { apiFetch, ApiError, friendly } from '@/lib/api';
import { dateTime, money } from '@/lib/format';
import type { Beneficiary, Transfer, Wallet } from '@/lib/types';
import { TransferForm } from '@/components/TransferForm';
import { Empty, ErrorBox, Loading, PageHeader, StatusBadge } from '@/components/ui';

export default function TransfersPage() {
  const qc = useQueryClient();
  const wallets = useQuery({ queryKey: ['wallets'], queryFn: async () => (await apiFetch<Wallet[]>('/v1/wallets')).data });
  const bens = useQuery({ queryKey: ['beneficiaries'], queryFn: async () => (await apiFetch<Beneficiary[]>('/v1/beneficiaries')).data });
  const [status, setStatus] = useState('');
  const history = useInfiniteQuery({
    queryKey: ['transfers', status],
    initialPageParam: '' as string,
    queryFn: async ({ pageParam }) => {
      const r = await apiFetch<Transfer[]>(`/v1/transfers?limit=10${status ? `&status=${status}` : ''}${pageParam ? `&cursor=${pageParam}` : ''}`);
      return { items: r.data, next: r.meta?.nextCursor as string | null };
    },
    getNextPageParam: (p) => p.next ?? undefined,
  });
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirm, setConfirm] = useState<{ transferId: string; challengeId: string; devOtp?: string } | null>(null);
  const [code, setCode] = useState('');

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['transfers'] });
    qc.invalidateQueries({ queryKey: ['wallets'] });
  };

  async function send(v: any, key: string) {
    setResult(null);
    try {
      const r = await apiFetch('/v1/transfers', { method: 'POST', body: { ...v, memo: v.memo || undefined }, idempotencyKey: key });
      if (r.data.confirmation?.required) {
        setConfirm({ transferId: r.data.transfer.id, challengeId: r.data.confirmation.challengeId, devOtp: r.data.confirmation.devOtp });
      } else {
        setResult({ ok: true, text: `Sent ${money(r.data.transfer.amount, r.data.transfer.currency)} (fee ${r.data.transfer.fee}). Status: completed.` });
      }
      refresh();
    } catch (e) {
      setResult({ ok: false, text: friendly(e) + (e instanceof ApiError && e.requestId ? ` (ref ${e.requestId.slice(0, 8)})` : '') });
      refresh();
    }
  }

  async function doConfirm(e: React.FormEvent) {
    e.preventDefault();
    try {
      await apiFetch(`/v1/transfers/${confirm!.transferId}/confirm`, { method: 'POST', body: { challengeId: confirm!.challengeId, code } });
      setResult({ ok: true, text: 'Large transfer confirmed and completed.' });
      setConfirm(null);
      setCode('');
      refresh();
    } catch (err) {
      setResult({ ok: false, text: friendly(err) });
    }
  }

  const items = history.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      <PageHeader title="Transfers" />
      <div className="grid gap-6 md:grid-cols-[360px_1fr]">
        <section className="card">
          <h2 className="mb-4 font-semibold">New transfer</h2>
          {wallets.isLoading || bens.isLoading ? <Loading /> : !bens.data?.length ? (
            <Empty>Add a <Link className="text-blue-700 underline" href="/beneficiaries">beneficiary</Link> first.</Empty>
          ) : (
            <TransferForm wallets={wallets.data ?? []} beneficiaries={bens.data} onSubmit={send} />
          )}
          {result && <div className="mt-4">{result.ok ? <p role="status" className="rounded-lg bg-green-50 p-3 text-sm text-green-800">{result.text}</p> : <ErrorBox message={result.text} />}</div>}
          {confirm && (
            <form onSubmit={doConfirm} className="mt-4 space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3">
              <label className="label" htmlFor="confirm-code">Enter the verification code to confirm this large transfer</label>
              <input id="confirm-code" className="input" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} required />
              {confirm.devOtp && <p className="text-xs text-slate-600">Demo code: {confirm.devOtp}</p>}
              <button className="btn">Confirm transfer</button>
            </form>
          )}
        </section>
        <section className="card overflow-x-auto">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold">History</h2>
            <label className="text-sm">
              <span className="sr-only">Filter by status</span>
              <select className="input" value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="">All statuses</option>
                {['completed', 'pending_confirmation', 'failed', 'reversed'].map((s) => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
              </select>
            </label>
          </div>
          {history.isLoading ? <Loading /> : history.error ? <ErrorBox message={friendly(history.error)} /> : !items.length ? <Empty>No transfers match.</Empty> : (
            <table>
              <thead><tr><th>Date</th><th>Amount</th><th>Fee</th><th>Status</th><th>Memo</th></tr></thead>
              <tbody>
                {items.map((t) => (
                  <tr key={t.id}>
                    <td>{dateTime(t.createdAt)}</td><td>{money(t.amount, t.currency)}</td><td>{t.fee}</td>
                    <td><StatusBadge status={t.status} />{t.failureCode && <span className="ml-1 text-xs text-red-700">{t.failureCode}</span>}</td>
                    <td className="max-w-[160px] truncate">{t.memo}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {history.hasNextPage && <button className="btn-secondary mt-3" onClick={() => history.fetchNextPage()} disabled={history.isFetchingNextPage}>Load more</button>}
        </section>
      </div>
    </>
  );
}
