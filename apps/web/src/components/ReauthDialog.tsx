'use client';
import { useState } from 'react';
import { apiFetch, friendly } from '@/lib/api';
import { ErrorBox } from './ui';

/** Step-up authentication: password -> OTP -> short-lived reauth token for one sensitive action. */
export function ReauthDialog({ onDone, onCancel }: { onDone: (token: string) => void; onCancel: () => void }) {
  const [step, setStep] = useState<'password' | 'otp'>('password');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [challenge, setChallenge] = useState<{ challengeId: string; devOtp?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (step === 'password') {
        const r = await apiFetch('/v1/auth/reauth', { method: 'POST', body: { password } });
        setChallenge(r.data);
        setStep('otp');
      } else {
        const r = await apiFetch('/v1/auth/reauth/verify', { method: 'POST', body: { challengeId: challenge!.challengeId, code } });
        onDone(r.data.reauthToken);
      }
    } catch (err) {
      setError(friendly(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="reauth-title" className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <form onSubmit={submit} className="card w-full max-w-sm space-y-4">
        <h2 id="reauth-title" className="text-lg font-semibold">Confirm it&apos;s you</h2>
        {error && <ErrorBox message={error} />}
        {step === 'password' ? (
          <div>
            <label className="label" htmlFor="reauth-pw">Password</label>
            <input id="reauth-pw" type="password" className="input" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} required />
          </div>
        ) : (
          <div>
            <label className="label" htmlFor="reauth-otp">Verification code (simulated SMS)</label>
            <input id="reauth-otp" inputMode="numeric" pattern="\d{6}" className="input" autoFocus value={code} onChange={(e) => setCode(e.target.value)} required />
            {challenge?.devOtp && <p className="mt-1 text-xs text-slate-500">Demo code: {challenge.devOtp}</p>}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onCancel}>Cancel</button>
          <button className="btn" disabled={busy}>{step === 'password' ? 'Continue' : 'Verify'}</button>
        </div>
      </form>
    </div>
  );
}
