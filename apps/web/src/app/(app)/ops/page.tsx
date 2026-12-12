'use client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch, friendly, newIdempotencyKey } from '@/lib/api';
import { dateTime } from '@/lib/format';
import type { Dispute, Role } from '@/lib/types';
import { ReauthDialog } from '@/components/ReauthDialog';
import { useSession } from '@/components/useSession';
import { Empty, ErrorBox, Loading, PageHeader, StatusBadge } from '@/components/ui';

type Tab = 'risk' | 'disputes' | 'recon' | 'ledger' | 'ai' | 'jobs';
const TABS: { id: Tab; label: string; roles: Role[] }[] = [
  { id: 'disputes', label: 'Disputes', roles: ['support_agent', 'finance_admin'] },
  { id: 'risk', label: 'Risk alerts', roles: ['operations_analyst', 'finance_admin', 'platform_admin'] },
  { id: 'recon', label: 'Reconciliation', roles: ['operations_analyst', 'finance_admin'] },
  { id: 'ledger', label: 'Ledger health', roles: ['operations_analyst', 'finance_admin', 'platform_admin'] },
  { id: 'ai', label: 'AI controls', roles: ['operations_analyst', 'platform_admin'] },
  { id: 'jobs', label: 'Failed jobs', roles: ['operations_analyst', 'platform_admin'] },
];

export default function OpsPage() {
  const { session } = useSession();
  const role = session?.user.role as Role;
  const tabs = TABS.filter((t) => t.roles.includes(role));
  const [tab, setTab] = useState<Tab | null>(null);
  const active = tab ?? tabs[0]?.id;
  if (!tabs.length) return <ErrorBox message="Your role has no operations access." />;
  return (
    <>
      <PageHeader title="Operations" />
      <div role="tablist" aria-label="Operations sections" className="mb-6 flex flex-wrap gap-2">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={active === t.id} className={active === t.id ? 'btn' : 'btn-secondary'} onClick={() => setTab(t.id)}>{t.label}</button>
        ))}
      </div>
      <div role="tabpanel">
        {active === 'risk' && <RiskTab canReview={role === 'operations_analyst'} />}
        {active === 'disputes' && <DisputesTab role={role} />}
        {active === 'recon' && <ReconTab />}
        {active === 'ledger' && <LedgerTab />}
        {active === 'ai' && <AiTab canToggle={role === 'platform_admin'} />}
        {active === 'jobs' && <JobsTab />}
      </div>
    </>
  );
}

function RiskTab({ canReview }: { canReview: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['alerts'], queryFn: async () => (await apiFetch<any[]>('/v1/ops/risk/alerts')).data });
  const report = useQuery({ queryKey: ['risk-report'], queryFn: async () => (await apiFetch<any>('/v1/ops/risk/report')).data, retry: false });
  async function review(id: string, status: string) {
    await apiFetch(`/v1/ops/risk/alerts/${id}/review`, { method: 'POST', body: { status, note: `Reviewed in console: ${status}` } });
    qc.invalidateQueries({ queryKey: ['alerts'] });
  }
  return (
    <div className="space-y-6">
      <p className="rounded-lg bg-slate-100 p-3 text-sm text-slate-700">Risk scores are decision support from synthetic-data rules. They are <strong>not proof of fraud</strong>; every alert needs analyst review.</p>
      {report.data && (
        <div className="card grid grid-cols-2 gap-4 md:grid-cols-4">
          <Stat k="Transfers (30d)" v={report.data.transfer_count} /><Stat k="Completed volume" v={report.data.completed_volume} />
          <Stat k="Failure rate" v={report.data.failure_rate} /><Stat k="Statuses" v={Object.entries(report.data.by_status).map(([a, b]) => `${a}:${b}`).join(' ')} />
        </div>
      )}
      {report.error && <ErrorBox message={`Analytics report unavailable: ${friendly(report.error)}`} />}
      <section className="card overflow-x-auto">
        {q.isLoading ? <Loading /> : !q.data?.length ? <Empty>No alerts.</Empty> : (
          <table>
            <thead><tr><th>Opened</th><th>Customer</th><th>Score</th><th>Flags</th><th>Status</th><th /></tr></thead>
            <tbody>
              {q.data.map((a) => (
                <tr key={a.id}>
                  <td>{dateTime(a.createdAt)}</td><td>{a.customerName}</td><td>{a.score}</td><td className="text-xs">{a.flags.join(', ')}</td><td>{a.status}</td>
                  <td className="space-x-1">{canReview && a.status === 'open' && (<><button className="btn-secondary" onClick={() => review(a.id, 'acknowledged')}>Ack</button><button className="btn-secondary" onClick={() => review(a.id, 'escalated')}>Escalate</button><button className="btn-secondary" onClick={() => review(a.id, 'dismissed')}>Dismiss</button></>)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function DisputesTab({ role }: { role: Role }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['disputes', 'staff'], queryFn: async () => (await apiFetch<Dispute[]>('/v1/disputes')).data });
  const [error, setError] = useState<string | null>(null);
  const [run, setRun] = useState<any>(null);
  const [pending, setPending] = useState<null | ((t: string) => Promise<void>)>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['disputes'] });

  async function setStatus(d: Dispute, status: string, reverse = false, reauthToken?: string) {
    setError(null);
    try {
      await apiFetch(`/v1/disputes/${d.id}`, { method: 'PATCH', body: { status, note: `Set to ${status} from console`, reverseTransfer: reverse }, reauthToken });
      refresh();
    } catch (e) {
      setError(friendly(e));
    }
  }
  async function triage(d: Dispute) {
    setError(null);
    try {
      setRun((await apiFetch('/v1/ai/agent/runs', { method: 'POST', body: { disputeId: d.id } })).data);
    } catch (e) {
      setError(`AI triage unavailable (${friendly(e)}). You can still resolve the dispute manually.`);
    }
  }
  async function decide(decision: 'approved' | 'rejected', reauthToken: string) {
    try {
      setRun((await apiFetch(`/v1/ai/agent/runs/${run.run_id}/decision`, { method: 'POST', body: { approvalId: run.approval_id, decision }, reauthToken, idempotencyKey: newIdempotencyKey() })).data);
      refresh();
    } catch (e) {
      setError(friendly(e));
    }
  }

  return (
    <div className="space-y-6">
      {error && <ErrorBox message={error} />}
      {run && (
        <section className="card space-y-2" aria-label="AI triage result">
          <h3 className="font-semibold">AI triage <span className="rounded bg-violet-100 px-1 text-xs text-violet-800">AI-generated recommendation</span></h3>
          <p className="text-sm">Status: <strong>{run.status}</strong> · Recommendation: <strong>{run.assessment?.recommendation ?? '—'}</strong></p>
          <p className="text-sm text-slate-600">{run.assessment?.summary}</p>
          <p className="text-xs text-slate-500">Signals: {run.assessment?.signals?.join(', ') || 'none'} · Policies: {run.policy_refs?.join(', ') || 'none'} · {run.disclaimer}</p>
          {run.status === 'awaiting_approval' && run.proposal && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
              <p>Proposed action: <strong>reverse transfer</strong> {run.proposal.transfer_id.slice(0, 8)}… — {run.proposal.reason}</p>
              {role === 'finance_admin' ? (
                <div className="mt-2 flex gap-2">
                  <button className="btn" onClick={() => setPending(() => (t: string) => decide('approved', t))}>Approve & execute</button>
                  <button className="btn-secondary" onClick={() => setPending(() => (t: string) => decide('rejected', t))}>Reject</button>
                </div>
              ) : <p className="mt-1 text-xs">Waiting for a finance administrator to approve.</p>}
            </div>
          )}
          {run.result && <p className="text-sm">Result: {JSON.stringify(run.result)}</p>}
        </section>
      )}
      <section className="card overflow-x-auto">
        {q.isLoading ? <Loading /> : !q.data?.length ? <Empty>Queue is empty.</Empty> : (
          <table>
            <thead><tr><th>Opened</th><th>Reason</th><th>Description</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {q.data.map((d) => (
                <tr key={d.id}>
                  <td>{dateTime(d.createdAt)}</td><td>{d.reasonCode}</td><td className="max-w-xs truncate">{d.description}</td><td><StatusBadge status={d.status} /></td>
                  <td className="space-x-1 whitespace-nowrap">
                    {d.status === 'open' && <button className="btn-secondary" onClick={() => setStatus(d, 'investigating')}>Investigate</button>}
                    {d.status === 'investigating' && <button className="btn-secondary" onClick={() => setStatus(d, 'escalated')}>Escalate</button>}
                    {['open', 'investigating', 'escalated'].includes(d.status) && <button className="btn-secondary" onClick={() => triage(d)}>AI triage</button>}
                    {role === 'finance_admin' && ['investigating', 'escalated'].includes(d.status) && (
                      <>
                        <button className="btn-secondary" onClick={() => setPending(() => (t: string) => setStatus(d, 'resolved_customer_favor', !!d.transferId, t))}>Refund</button>
                        <button className="btn-secondary" onClick={() => setStatus(d, 'resolved_rejected')}>Reject</button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {pending && <ReauthDialog onCancel={() => setPending(null)} onDone={async (t) => { const fn = pending; setPending(null); await fn(t); }} />}
    </div>
  );
}

function ReconTab() {
  const qc = useQueryClient();
  const runs = useQuery({ queryKey: ['recon'], queryFn: async () => (await apiFetch<any[]>('/v1/ops/reconciliation/runs')).data });
  const [items, setItems] = useState<any[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  async function runNow() {
    setMsg(null);
    try {
      const r = await apiFetch('/v1/ops/reconciliation/runs', { method: 'POST', body: { periodStart: new Date(Date.now() - 7 * 864e5).toISOString(), periodEnd: new Date(Date.now() + 6e4).toISOString() } });
      setItems(r.data.items);
      qc.invalidateQueries({ queryKey: ['recon'] });
    } catch (e) {
      setMsg(friendly(e));
    }
  }
  async function settle(outcome: 'paid' | 'failed') {
    setMsg(null);
    try {
      await apiFetch('/v1/sandbox/settlements', { method: 'POST', body: { outcome } });
      setMsg(`Simulated provider settlement: ${outcome}.`);
    } catch (e) {
      setMsg(friendly(e));
    }
  }
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-2">
        <button className="btn" onClick={runNow}>Run reconciliation (7 days)</button>
        <button className="btn-secondary" onClick={() => settle('paid')}>Sandbox: settle payments</button>
        <button className="btn-secondary" onClick={() => settle('failed')}>Sandbox: fail settlement</button>
      </div>
      {msg && <p role="status" className="text-sm">{msg}</p>}
      {items && (
        <section className="card overflow-x-auto">
          <table>
            <thead><tr><th>Category</th><th>Provider ref</th><th>Internal</th><th>Provider</th><th>Detail</th></tr></thead>
            <tbody>{items.map((i, n) => <tr key={n} className={i.category === 'matched' ? '' : 'bg-red-50'}><td>{i.category}</td><td className="text-xs">{i.provider_ref}</td><td>{i.internal_amount}</td><td>{i.provider_amount}</td><td className="text-xs">{i.detail}</td></tr>)}</tbody>
          </table>
        </section>
      )}
      <section className="card">
        <h3 className="mb-2 font-semibold">Recent runs</h3>
        {runs.isLoading ? <Loading /> : !runs.data?.length ? <Empty>No runs yet.</Empty> : (
          <ul className="text-sm">{runs.data.map((r) => <li key={r.id}>{dateTime(r.created_at)} — <strong>{r.status}</strong> {r.summary?.breaks !== undefined && `(${r.summary.breaks} breaks)`}</li>)}</ul>
        )}
      </section>
    </div>
  );
}

function LedgerTab() {
  const q = useQuery({ queryKey: ['invariants'], queryFn: async () => (await apiFetch<any>('/v1/ops/ledger/invariants')).data });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox message={friendly(q.error)} />;
  const d = q.data;
  return (
    <section className="card space-y-2">
      <p className={`text-lg font-semibold ${d.ok ? 'text-green-700' : 'text-red-700'}`}>{d.ok ? 'Ledger balanced ✓' : 'Ledger invariant violation!'}</p>
      <p className="text-sm">Total debits {d.totalDebits} · total credits {d.totalCredits}</p>
      <p className="text-sm">Unbalanced journals: {d.unbalancedJournals.length} · Wallet projection drift: {d.walletsWithDrift.length} · Hold drift: {d.walletsWithHoldDrift.length}</p>
      <button className="btn-secondary" onClick={() => q.refetch()}>Re-check</button>
    </section>
  );
}

function AiTab({ canToggle }: { canToggle: boolean }) {
  const qc = useQueryClient();
  const flags = useQuery({ queryKey: ['ai-flags'], queryFn: async () => (await apiFetch<any[]>('/v1/ops/ai/flags')).data });
  const metrics = useQuery({ queryKey: ['ai-metrics'], queryFn: async () => (await apiFetch<any>('/v1/ops/ai/metrics')).data });
  async function toggle(key: string, enabled: boolean) {
    await apiFetch(`/v1/ops/ai/flags/${key}`, { method: 'PUT', body: { enabled } });
    qc.invalidateQueries({ queryKey: ['ai-flags'] });
  }
  return (
    <div className="grid gap-6 md:grid-cols-2">
      <section className="card">
        <h3 className="mb-3 font-semibold">Feature flags (kill switches)</h3>
        {flags.data?.map((f) => (
          <div key={f.key} className="flex items-center justify-between border-b border-slate-100 py-2 text-sm">
            <span>{f.key}</span>
            {canToggle ? <button className={f.enabled ? 'btn' : 'btn-secondary'} onClick={() => toggle(f.key, !f.enabled)} aria-pressed={f.enabled}>{f.enabled ? 'On' : 'Off'}</button> : <span>{f.enabled ? 'On' : 'Off'}</span>}
          </div>
        ))}
        <p className="mt-2 text-xs text-slate-500">Turning AI off never affects wallets, transfers, payments or disputes.</p>
      </section>
      <section className="card overflow-x-auto">
        <h3 className="mb-3 font-semibold">Last 24h</h3>
        {metrics.data && (
          <table>
            <thead><tr><th>Outcome</th><th>Count</th><th>p95 ms</th><th>Tokens in/out</th><th>Cost USD</th></tr></thead>
            <tbody>{metrics.data.last24h.map((m: any) => <tr key={m.outcome}><td>{m.outcome}</td><td>{m.n}</td><td>{m.p95_latency_ms}</td><td>{m.input_tokens}/{m.output_tokens}</td><td>{m.cost_usd}</td></tr>)}</tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function JobsTab() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['jobs'], queryFn: async () => (await apiFetch<any>('/v1/ops/jobs/failed')).data });
  async function requeue(id: string) {
    await apiFetch(`/v1/ops/jobs/failed/${id}/requeue`, { method: 'POST' });
    qc.invalidateQueries({ queryKey: ['jobs'] });
  }
  return (
    <section className="card overflow-x-auto">
      {q.isLoading ? <Loading /> : !q.data?.failed?.length ? <Empty>No dead-letter jobs.</Empty> : (
        <table>
          <thead><tr><th>Failed at</th><th>Job</th><th>Attempts</th><th>Error</th><th /></tr></thead>
          <tbody>{q.data.failed.map((j: any) => <tr key={j.id}><td>{dateTime(j.failed_at)}</td><td>{j.job_name}</td><td>{j.attempts}</td><td className="text-xs">{j.error}</td><td><button className="btn-secondary" onClick={() => requeue(j.id)}>Requeue</button></td></tr>)}</tbody>
        </table>
      )}
    </section>
  );
}

function Stat({ k, v }: { k: string; v: any }) {
  return <div><p className="text-xs text-slate-500">{k}</p><p className="font-semibold">{String(v)}</p></div>;
}
