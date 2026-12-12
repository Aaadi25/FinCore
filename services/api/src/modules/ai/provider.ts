import { config } from '../../config/index.js';

export interface LLMRequest {
  system: string;
  user: string;
  model: string;
  maxTokens: number;
  temperature: number;
  signal?: AbortSignal;
}
export interface LLMResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
  model: string;
}
export interface LLMProvider {
  name: string;
  complete(req: LLMRequest): Promise<LLMResponse>;
}

export class ProviderError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly kind: 'timeout' | 'provider_error' | 'rate_limited' = 'provider_error') {
    super(message);
  }
}

const approxTokens = (s: string) => Math.ceil(s.length / 4);

/**
 * OpenAI-compatible Chat Completions client (works with OpenAI, Azure OpenAI-compatible gateways,
 * vLLM, Ollama, LM Studio...). Credentials stay server-side; base URL + model are configuration.
 */
export class OpenAICompatibleProvider implements LLMProvider {
  name = 'openai_compatible';
  async complete(req: LLMRequest): Promise<LLMResponse> {
    let res: Response;
    try {
      res = await fetch(`${config.LLM_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(config.LLM_API_KEY ? { authorization: `Bearer ${config.LLM_API_KEY}` } : {}) },
        body: JSON.stringify({
          model: req.model,
          temperature: req.temperature,
          max_tokens: req.maxTokens,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: req.system },
            { role: 'user', content: req.user },
          ],
        }),
        signal: req.signal,
      });
    } catch (e: any) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new ProviderError('LLM timeout', true, 'timeout');
      throw new ProviderError('LLM network error', true);
    }
    if (res.status === 429) throw new ProviderError('LLM rate limited', true, 'rate_limited');
    if (res.status >= 500) throw new ProviderError(`LLM ${res.status}`, true);
    if (!res.ok) throw new ProviderError(`LLM ${res.status}`, false);
    const json: any = await res.json();
    const text = json?.choices?.[0]?.message?.content ?? '';
    return {
      text,
      inputTokens: json?.usage?.prompt_tokens ?? approxTokens(req.system + req.user),
      outputTokens: json?.usage?.completion_tokens ?? approxTokens(text),
      model: json?.model ?? req.model,
    };
  }
}

/**
 * Deterministic mock model for tests, CI and demos. It composes an answer ONLY from the sources it
 * is given (so it is grounded by construction) and supports failure modes for resilience tests.
 * Mode: MOCK_LLM_MODE = ok | error | timeout | invalid_json | hallucinate
 */
export class MockProvider implements LLMProvider {
  name = 'mock';
  mode = process.env.MOCK_LLM_MODE ?? 'ok';
  async complete(req: LLMRequest): Promise<LLMResponse> {
    const mode = this.mode;
    if (mode === 'error') throw new ProviderError('mock provider outage', true);
    if (mode === 'timeout')
      await new Promise((_, rej) => {
        const t = setTimeout(() => rej(new ProviderError('LLM timeout', true, 'timeout')), 60_000);
        req.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          rej(new ProviderError('LLM timeout', true, 'timeout'));
        });
      });
    if (mode === 'invalid_json') return { text: 'Sure! Here is your answer without JSON', inputTokens: 10, outputTokens: 8, model: 'mock-fin-1' };

    const sources = [...req.user.matchAll(/\[(S\d+)\] \(([^)]*)\) ([^\n]*)/g)].map((m) => ({ id: m[1], kind: m[2], text: m[3] }));
    const question = (req.user.match(/Customer question: (.*)$/m)?.[1] ?? '').toLowerCase();
    const words = question.split(/\W+/).filter((w) => w.length > 3);
    const scored = sources
      .map((s) => ({ s, score: words.filter((w) => s.text.toLowerCase().includes(w)).length + (s.kind === 'system_record' && /balance|transfer|spent|sent|received|money/.test(question) ? 2 : 0) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    let out;
    if (mode === 'hallucinate') out = { answer: 'Your balance is 1,000,000.00 and fees are waived forever.', citations: ['S99'], confidence: 'high', suggested_actions: [] };
    else if (!scored.length) out = { answer: 'I do not have information about that in your FinCore records or help articles.', citations: [], confidence: 'low', suggested_actions: [] };
    else
      out = {
        answer: scored.map((x) => x.s.text.replace(/\s+/g, ' ').slice(0, 400)).join(' '),
        citations: scored.map((x) => x.s.id),
        confidence: scored[0].score >= 2 ? 'medium' : 'low',
        suggested_actions: /transfer|send/.test(question) ? [{ label: 'Open transfers', route: '/transfers' }] : [],
      };
    const text = JSON.stringify(out);
    return { text, inputTokens: approxTokens(req.system + req.user), outputTokens: approxTokens(text), model: req.model };
  }
}

let override: LLMProvider | null = null;
export const setProvider = (p: LLMProvider | null) => (override = p);
export function getProvider(): LLMProvider {
  if (override) return override;
  return config.LLM_PROVIDER === 'openai_compatible' ? new OpenAICompatibleProvider() : new MockProvider();
}

/** USD per 1K tokens (input, output). Unknown models are priced conservatively. */
const PRICES: Record<string, [number, number]> = { 'mock-fin-1': [0, 0], 'gpt-4o-mini': [0.00015, 0.0006], 'llama3.1:8b': [0, 0] };
export function estimateCost(model: string, inTok: number, outTok: number): number {
  const [i, o] = PRICES[model] ?? [0.001, 0.002];
  return (inTok / 1000) * i + (outTok / 1000) * o;
}
