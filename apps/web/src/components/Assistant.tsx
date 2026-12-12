'use client';
import Link from 'next/link';
import { useRef, useState } from 'react';
import { API_URL, apiFetch } from '@/lib/api';
import { getSession } from '@/lib/session';
import { createSseParser } from '@/lib/sse';

interface Msg {
  role: 'user' | 'assistant';
  content: string;
  sources?: { id: string; kind: string; title: string; ref: string }[];
  citations?: string[];
  confidence?: string;
  llmRequestId?: string;
  error?: boolean;
  blocked?: boolean;
  actions?: { label: string; route: string }[];
  feedback?: 'up' | 'down';
}

/**
 * AI assistant with progressive streaming (SSE over fetch), cancellation, history, sources and
 * feedback/correction. It is an optional helper: every task it mentions is also available in the
 * normal screens, and an outage shows a clear fallback instead of blocking the user.
 */
export function Assistant({ fetchImpl = fetch }: { fetchImpl?: typeof fetch }) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [correcting, setCorrecting] = useState<number | null>(null);
  const [correction, setCorrection] = useState('');

  const update = (fn: (m: Msg) => Msg) => setMsgs((all) => all.map((m, i) => (i === all.length - 1 ? fn(m) : m)));

  async function ask(e: React.FormEvent) {
    e.preventDefault();
    const q = input.trim();
    if (!q || busy) return;
    const history = msgs.filter((m) => !m.error).slice(-6).map((m) => ({ role: m.role, content: m.content }));
    setMsgs((m) => [...m, { role: 'user', content: q }, { role: 'assistant', content: '' }]);
    setInput('');
    setBusy(true);
    setStatus('Thinking…');
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await fetchImpl(`${API_URL}/v1/ai/assistant/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${getSession()?.accessToken ?? ''}` },
        body: JSON.stringify({ message: q, history }),
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        const text = j?.error?.message ?? 'The assistant is unavailable right now.';
        if (j?.error?.code === 'AI_DISABLED') setUnavailable(text);
        update((m) => ({ ...m, content: text, error: true }));
        return;
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      const feed = createSseParser(({ type, data }) => {
        if (type === 'status') setStatus(data);
        if (type === 'sources') update((m) => ({ ...m, sources: data.sources }));
        if (type === 'delta') update((m) => ({ ...m, content: m.content + data }));
        if (type === 'done') update((m) => ({ ...m, content: data.answer, citations: data.citations, confidence: data.confidence, llmRequestId: data.llmRequestId, blocked: data.blocked, actions: data.suggestedActions }));
        if (type === 'error') update((m) => ({ ...m, content: data.message, error: true }));
      });
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        feed(value);
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') update((m) => ({ ...m, content: m.content || 'Cancelled.', error: !m.content }));
      else update((m) => ({ ...m, content: 'Network error — the assistant could not be reached. Your banking screens still work.', error: true }));
    } finally {
      setBusy(false);
      setStatus(null);
      abortRef.current = null;
    }
  }

  async function feedback(i: number, rating: 'up' | 'down', text?: string) {
    const m = msgs[i];
    if (!m.llmRequestId) return;
    await apiFetch('/v1/ai/feedback', { method: 'POST', body: { llmRequestId: m.llmRequestId, rating, correction: text || undefined } }).catch(() => undefined);
    setMsgs((all) => all.map((x, j) => (j === i ? { ...x, feedback: rating } : x)));
    setCorrecting(null);
    setCorrection('');
  }

  return (
    <div className="card flex h-[70vh] flex-col">
      {unavailable && (
        <div role="alert" className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          {unavailable} Use <Link className="underline" href="/dashboard">Dashboard</Link>, <Link className="underline" href="/transfers">Transfers</Link> or <Link className="underline" href="/disputes">Disputes</Link> directly.
        </div>
      )}
      <div className="flex-1 space-y-4 overflow-y-auto pr-1" aria-live="polite" aria-label="Conversation">
        {!msgs.length && <p className="text-sm text-slate-500">Ask about your balance, recent transfers, fees or how disputes work. Answers are AI-generated from your records and help articles; the Wallets screen shows the verified figures.</p>}
        {msgs.map((m, i) => (
          <div key={i} className={m.role === 'user' ? 'ml-auto max-w-[80%] rounded-xl bg-blue-600 px-3 py-2 text-sm text-white' : 'max-w-[90%]'}>
            {m.role === 'user' ? m.content : (
              <div className={`rounded-xl border px-3 py-2 text-sm ${m.error ? 'border-red-200 bg-red-50 text-red-800' : 'border-slate-200 bg-slate-50'}`}>
                {/* rendered as plain text: model output is never injected as HTML */}
                <p className="whitespace-pre-wrap">{m.content || '…'}</p>
                {!m.error && m.llmRequestId && (
                  <div className="mt-2 space-y-1 text-xs text-slate-500">
                    <p><span className="rounded bg-violet-100 px-1 text-violet-800">AI-generated</span> confidence: {m.confidence}{m.blocked ? ' · request refused by safety filter' : ''}</p>
                    {!!m.citations?.length && (
                      <p>Sources: {m.sources?.filter((s) => m.citations!.includes(s.id)).map((s) => <span key={s.id} className="mr-2" title={s.ref}>[{s.id}] {s.title} ({s.kind === 'system_record' ? 'your records' : 'help article'})</span>)}</p>
                    )}
                    {m.actions?.map((a) => <Link key={a.route} className="mr-2 text-blue-700 underline" href={a.route}>{a.label}</Link>)}
                    <div className="flex items-center gap-2">
                      {m.feedback ? <span>Thanks for the feedback.</span> : (
                        <>
                          <button className="underline" onClick={() => feedback(i, 'up')} aria-label="Helpful">👍</button>
                          <button className="underline" onClick={() => setCorrecting(i)} aria-label="Not helpful, suggest a correction">👎 Correct this</button>
                        </>
                      )}
                    </div>
                    {correcting === i && (
                      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); feedback(i, 'down', correction); }}>
                        <label className="sr-only" htmlFor={`corr-${i}`}>Correction</label>
                        <input id={`corr-${i}`} className="input" placeholder="What is the correct answer?" value={correction} onChange={(e) => setCorrection(e.target.value)} maxLength={1000} />
                        <button className="btn-secondary">Send</button>
                      </form>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
        {status && <p role="status" className="text-xs text-slate-500">{status}</p>}
      </div>
      <form onSubmit={ask} className="mt-4 flex gap-2" aria-label="Ask the assistant">
        <label htmlFor="ask" className="sr-only">Your question</label>
        <input id="ask" className="input" placeholder="e.g. How much did I send last week?" value={input} onChange={(e) => setInput(e.target.value)} maxLength={1000} disabled={busy} />
        {busy ? <button type="button" className="btn-secondary" onClick={() => abortRef.current?.abort()}>Stop</button> : <button className="btn" disabled={!input.trim()}>Ask</button>}
      </form>
    </div>
  );
}
