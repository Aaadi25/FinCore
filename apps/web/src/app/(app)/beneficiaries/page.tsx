'use client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { apiFetch, friendly } from '@/lib/api';
import type { Beneficiary } from '@/lib/types';
import { ReauthDialog } from '@/components/ReauthDialog';
import { Empty, ErrorBox, Loading, PageHeader } from '@/components/ui';

const schema = z.object({ recipientEmail: z.email('Enter a valid email'), displayName: z.string().trim().min(1, 'Name is required').max(80), currency: z.enum(['USD', 'EUR', 'INR']) });

export default function BeneficiariesPage() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['beneficiaries'], queryFn: async () => (await apiFetch<Beneficiary[]>('/v1/beneficiaries')).data });
  const [form, setForm] = useState({ recipientEmail: '', displayName: '', currency: 'USD' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [needReauth, setNeedReauth] = useState(false);

  async function save(reauthToken: string) {
    setNeedReauth(false);
    try {
      await apiFetch('/v1/beneficiaries', { method: 'POST', body: form, reauthToken });
      setForm({ recipientEmail: '', displayName: '', currency: 'USD' });
      qc.invalidateQueries({ queryKey: ['beneficiaries'] });
    } catch (e) {
      setError(friendly(e));
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const r = schema.safeParse(form);
    if (!r.success) {
      setErrors(Object.fromEntries(r.error.issues.map((i) => [String(i.path[0]), i.message])));
      return;
    }
    setErrors({});
    setNeedReauth(true); // sensitive action => step-up auth
  }

  async function remove(id: string) {
    await apiFetch(`/v1/beneficiaries/${id}`, { method: 'DELETE' }).catch((e) => setError(friendly(e)));
    qc.invalidateQueries({ queryKey: ['beneficiaries'] });
  }

  return (
    <>
      <PageHeader title="Beneficiaries" />
      <div className="grid gap-6 md:grid-cols-[360px_1fr]">
        <form className="card space-y-4" onSubmit={submit} noValidate aria-label="Add beneficiary">
          <h2 className="font-semibold">Add a beneficiary</h2>
          {error && <ErrorBox message={error} />}
          {(['recipientEmail', 'displayName'] as const).map((f) => (
            <div key={f}>
              <label className="label" htmlFor={f}>{f === 'recipientEmail' ? 'Recipient email' : 'Display name'}</label>
              <input id={f} className="input" value={form[f]} aria-invalid={!!errors[f]} onChange={(e) => setForm({ ...form, [f]: e.target.value })} />
              {errors[f] && <p className="field-error">{errors[f]}</p>}
            </div>
          ))}
          <div>
            <label className="label" htmlFor="currency">Currency</label>
            <select id="currency" className="input" value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value })}>
              <option>USD</option><option>EUR</option><option>INR</option>
            </select>
          </div>
          <button className="btn w-full">Add (requires confirmation)</button>
        </form>
        <section className="card">
          <h2 className="mb-3 font-semibold">Saved beneficiaries</h2>
          {list.isLoading ? <Loading /> : !list.data?.length ? <Empty>No beneficiaries yet.</Empty> : (
            <ul className="divide-y divide-slate-100">
              {list.data.map((b) => (
                <li key={b.id} className="flex items-center justify-between py-3">
                  <div><p className="font-medium">{b.displayName}</p><p className="text-xs text-slate-500">{b.maskedRecipient} · {b.currency}</p></div>
                  <button className="btn-secondary" onClick={() => remove(b.id)} aria-label={`Remove ${b.displayName}`}>Remove</button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      {needReauth && <ReauthDialog onDone={save} onCancel={() => setNeedReauth(false)} />}
    </>
  );
}
