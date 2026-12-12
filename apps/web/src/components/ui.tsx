'use client';
import type { TransferStatus } from '@/lib/types';

const STATUS_STYLES: Record<string, string> = {
  completed: 'bg-green-100 text-green-800',
  processing: 'bg-blue-100 text-blue-800',
  pending_confirmation: 'bg-amber-100 text-amber-800',
  failed: 'bg-red-100 text-red-800',
  reversed: 'bg-purple-100 text-purple-800',
  cancelled: 'bg-slate-100 text-slate-700',
  open: 'bg-amber-100 text-amber-800',
  investigating: 'bg-blue-100 text-blue-800',
  escalated: 'bg-orange-100 text-orange-800',
  resolved_customer_favor: 'bg-green-100 text-green-800',
  resolved_rejected: 'bg-slate-200 text-slate-700',
  succeeded: 'bg-green-100 text-green-800',
  requires_payment: 'bg-slate-100 text-slate-700',
};

const LABELS: Record<string, string> = { pending_confirmation: 'Awaiting confirmation', resolved_customer_favor: 'Resolved (refunded)', resolved_rejected: 'Resolved (rejected)' };

export function StatusBadge({ status }: { status: TransferStatus | string }) {
  return (
    <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[status] ?? 'bg-slate-100 text-slate-700'}`} data-testid="status-badge">
      {LABELS[status] ?? status.replace(/_/g, ' ')}
    </span>
  );
}

export function SimulatedBadge() {
  return (
    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-800" title="FinCore uses simulated money only">
      Simulated
    </span>
  );
}

export function ErrorBox({ message }: { message: string }) {
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
      {message}
    </div>
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="py-6 text-center text-sm text-slate-500">{children}</p>;
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p role="status" aria-live="polite" className="py-6 text-center text-sm text-slate-500">
      {label}
    </p>
  );
}

export function PageHeader({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold">{title}</h1>
      {children}
    </div>
  );
}
