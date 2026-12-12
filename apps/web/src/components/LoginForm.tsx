'use client';
import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { apiFetch, friendly } from '@/lib/api';
import { setSession } from '@/lib/session';
import { ErrorBox } from './ui';

const credsSchema = z.object({ email: z.email('Enter a valid email'), password: z.string().min(1, 'Password is required') });
const otpSchema = z.object({ code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code') });

export function LoginForm() {
  const router = useRouter();
  const [mfa, setMfa] = useState<{ mfaToken: string; devOtp?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const creds = useForm<z.infer<typeof credsSchema>>({ resolver: zodResolver(credsSchema) });
  const otp = useForm<z.infer<typeof otpSchema>>({ resolver: zodResolver(otpSchema) });

  const submitCreds = creds.handleSubmit(async (v) => {
    setError(null);
    try {
      const r = await apiFetch('/v1/auth/login', { method: 'POST', body: v, auth: false });
      setMfa(r.data);
    } catch (e) {
      setError(friendly(e));
    }
  });

  const submitOtp = otp.handleSubmit(async (v) => {
    setError(null);
    try {
      const r = await apiFetch('/v1/auth/mfa/verify', { method: 'POST', body: { mfaToken: mfa!.mfaToken, code: v.code }, auth: false });
      setSession({ accessToken: r.data.accessToken, refreshToken: r.data.refreshToken, user: r.data.user });
      router.replace(r.data.user.role === 'customer' ? '/dashboard' : '/ops');
    } catch (e) {
      setError(friendly(e));
    }
  });

  return (
    <div className="card w-full max-w-md space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">Sign in to FinCore</h1>
        <p className="text-sm text-slate-500">Simulated banking — demo users are listed in RUN.md.</p>
      </div>
      {error && <ErrorBox message={error} />}
      {!mfa ? (
        <form onSubmit={submitCreds} noValidate className="space-y-4" aria-label="Sign in">
          <div>
            <label className="label" htmlFor="email">Email</label>
            <input id="email" type="email" autoComplete="username" className="input" aria-invalid={!!creds.formState.errors.email} {...creds.register('email')} />
            {creds.formState.errors.email && <p className="field-error">{creds.formState.errors.email.message}</p>}
          </div>
          <div>
            <label className="label" htmlFor="password">Password</label>
            <input id="password" type="password" autoComplete="current-password" className="input" aria-invalid={!!creds.formState.errors.password} {...creds.register('password')} />
            {creds.formState.errors.password && <p className="field-error">{creds.formState.errors.password.message}</p>}
          </div>
          <button className="btn w-full" disabled={creds.formState.isSubmitting}>{creds.formState.isSubmitting ? 'Checking…' : 'Continue'}</button>
        </form>
      ) : (
        <form onSubmit={submitOtp} noValidate className="space-y-4" aria-label="Verify code">
          <div>
            <label className="label" htmlFor="code">Verification code (sent by simulated SMS)</label>
            <input id="code" inputMode="numeric" autoComplete="one-time-code" className="input" autoFocus {...otp.register('code')} />
            {otp.formState.errors.code && <p className="field-error">{otp.formState.errors.code.message}</p>}
            {mfa.devOtp && <p className="mt-1 text-xs text-slate-500">Demo mode code: <code>{mfa.devOtp}</code></p>}
          </div>
          <button className="btn w-full" disabled={otp.formState.isSubmitting}>Verify and sign in</button>
        </form>
      )}
    </div>
  );
}
