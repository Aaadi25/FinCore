'use client';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch, API_URL, friendly } from '@/lib/api';
import { getSession } from '@/lib/session';
import { dateTime, money } from '@/lib/format';
import type { Wallet } from '@/lib/types';
import { Empty, ErrorBox, Loading, PageHeader, SimulatedBadge } from '@/components/ui';

const iso = (d: Date) => d.toISOString().slice(0, 10);

export default function StatementsPage() {
  const wallets = useQuery({ queryKey: ['wallets'], queryFn: async () => (await apiFetch<Wallet[]>('/v1/wallets')).data });
  const [from, setFrom] = useState(iso(new Date(Date.now() - 30 * 864e5)));
  const [to, setTo] = useState(iso(new Date(Date.now() + 864e5)));
  const w = wallets.data?.[0];
  const stmt = useQuery({
    queryKey: ['statement', w?.id, from, to],
    enabled: !!w && from < to,
    queryFn: async () => (await apiFetch(`/v1/wallets/${w!.id}/statement?from=${from}&to=${to}`)).data,
  });
  const [dlError, setDlError] = useState<string | null>(null);

  async function downloadCsv() {
    setDlError(null);
    const res = await fetch(`${API_URL}/v1/wallets/${w!.id}/statement?from=${from}&to=${to}&format=csv`, { headers: { authorization: `Bearer ${getSession()?.accessToken}` } });
    if (!res.ok) return setDlError('Could not export statement.');
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = `fincore-statement-${from}-${to}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <>
      <PageHeader title="Statements"><SimulatedBadge /></PageHeader>
      <div className="card mb-6 flex flex-wrap items-end gap-4">
        <div><label className="label" htmlFor="from">From</label><input id="from" type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
        <div><label className="label" htmlFor="to">To</label><input id="to" type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} /></div>
        <button className="btn-secondary" onClick={downloadCsv} disabled={!w}>Export CSV</button>
        {from >= to && <p className="field-error">End date must be after start date.</p>}
      </div>
      {dlError && <ErrorBox message={dlError} />}
      {stmt.isLoading ? <Loading /> : stmt.error ? <ErrorBox message={friendly(stmt.error)} /> : stmt.data && (
        <section className="card overflow-x-auto">
          <dl className="mb-4 grid grid-cols-2 gap-4 md:grid-cols-4">
            {[['Opening', stmt.data.openingBalance], ['Credits', stmt.data.totalCredits], ['Debits', stmt.data.totalDebits], ['Closing', stmt.data.closingBalance]].map(([k, v]) => (
              <div key={k}><dt className="text-xs text-slate-500">{k}</dt><dd className="text-lg font-semibold">{money(v, w?.currency)}</dd></div>
            ))}
          </dl>
          {!stmt.data.lines.length ? <Empty>No entries in this period.</Empty> : (
            <table>
              <thead><tr><th>Date</th><th>Description</th><th className="text-right">Amount</th><th className="text-right">Balance</th></tr></thead>
              <tbody>
                {stmt.data.lines.map((l: any) => (
                  <tr key={l.entryId}><td>{dateTime(l.postedAt)}</td><td>{l.description}</td><td className="text-right">{l.direction === 'credit' ? '+' : '−'}{l.amount}</td><td className="text-right">{l.runningBalance}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </>
  );
}
