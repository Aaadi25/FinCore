'use client';
import { zodResolver } from '@hookform/resolvers/zod';
import { useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import type { Beneficiary, Wallet } from '@/lib/types';

export const transferSchema = z.object({
  sourceWalletId: z.string().min(1, 'Choose a wallet'),
  beneficiaryId: z.string().min(1, 'Choose a beneficiary'),
  amount: z
    .string()
    .regex(/^(0|[1-9]\d{0,13})(\.\d{1,2})?$/, 'Use a positive amount with up to 2 decimals, e.g. 25.00')
    .refine((v) => Number(v) > 0, 'Amount must be greater than zero'),
  memo: z.string().max(140, 'Max 140 characters').optional(),
});
export type TransferValues = z.infer<typeof transferSchema>;

/**
 * Client-side validation is for usability only; the API re-validates everything.
 * The idempotency key is generated once per *intent* and reused on retry, so a double-click or a
 * network retry can never send money twice.
 */
export function TransferForm({ wallets, beneficiaries, onSubmit, feeHint }: {
  wallets: Wallet[];
  beneficiaries: Beneficiary[];
  onSubmit: (v: TransferValues, idempotencyKey: string) => Promise<void>;
  feeHint?: string;
}) {
  const keyRef = useRef<string>(`web-${crypto.randomUUID()}`);
  const [submitting, setSubmitting] = useState(false);
  const { register, handleSubmit, formState: { errors }, reset } = useForm<TransferValues>({
    resolver: zodResolver(transferSchema),
    defaultValues: { sourceWalletId: wallets[0]?.id ?? '', beneficiaryId: '', amount: '' },
  });
  const submit = handleSubmit(async (v) => {
    setSubmitting(true);
    try {
      await onSubmit(v, keyRef.current);
      keyRef.current = `web-${crypto.randomUUID()}`; // new intent after a definitive answer
      reset({ ...v, amount: '', memo: '' });
    } catch {
      // keep the same idempotency key so a retry of this intent is safe; parent shows the error
    } finally {
      setSubmitting(false);
    }
  });
  return (
    <form onSubmit={submit} noValidate className="space-y-4" aria-label="New transfer">
      <div>
        <label className="label" htmlFor="sourceWalletId">From</label>
        <select id="sourceWalletId" className="input" {...register('sourceWalletId')}>
          {wallets.map((w) => <option key={w.id} value={w.id}>{w.nickname} — {w.availableBalance} {w.currency} (simulated)</option>)}
        </select>
      </div>
      <div>
        <label className="label" htmlFor="beneficiaryId">To</label>
        <select id="beneficiaryId" className="input" aria-invalid={!!errors.beneficiaryId} {...register('beneficiaryId')}>
          <option value="">Select a beneficiary…</option>
          {beneficiaries.map((b) => <option key={b.id} value={b.id}>{b.displayName} ({b.maskedRecipient})</option>)}
        </select>
        {errors.beneficiaryId && <p className="field-error">{errors.beneficiaryId.message}</p>}
      </div>
      <div>
        <label className="label" htmlFor="amount">Amount</label>
        <input id="amount" inputMode="decimal" className="input" placeholder="0.00" aria-invalid={!!errors.amount} aria-describedby="fee-hint" {...register('amount')} />
        {errors.amount && <p className="field-error">{errors.amount.message}</p>}
        <p id="fee-hint" className="mt-1 text-xs text-slate-500">{feeHint ?? 'Fee: 0.25 + 0.5% (rounded half-even). 1000.00+ needs a verification code.'}</p>
      </div>
      <div>
        <label className="label" htmlFor="memo">Memo (optional)</label>
        <input id="memo" className="input" {...register('memo')} />
        {errors.memo && <p className="field-error">{errors.memo.message}</p>}
      </div>
      <button className="btn w-full" disabled={submitting}>{submitting ? 'Sending…' : 'Send simulated money'}</button>
    </form>
  );
}
