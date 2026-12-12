import { describe, expect, it } from 'vitest';
import { isSameOriginRequest } from '../csrf';

const h = (o: Record<string, string>) => new Headers(o);

describe('CSRF origin check (proxy-aware)', () => {
  it('accepts same host', () => expect(isSameOriginRequest(h({ origin: 'http://localhost:3000', host: 'localhost:3000' }))).toBe(true));
  it('uses X-Forwarded-Host behind a proxy, not the internal host', () =>
    expect(isSameOriginRequest(h({ origin: 'https://fincore-web.onrender.com', host: '10.0.0.5:10000', 'x-forwarded-host': 'fincore-web.onrender.com' }))).toBe(true));
  it('takes the first X-Forwarded-Host entry', () =>
    expect(isSameOriginRequest(h({ origin: 'https://a.example', host: 'x', 'x-forwarded-host': 'a.example, internal:3000' }))).toBe(true));
  it('rejects a different origin', () => expect(isSameOriginRequest(h({ origin: 'https://evil.example', host: 'localhost:3000' }))).toBe(false));
  it('rejects missing or malformed Origin', () => {
    expect(isSameOriginRequest(h({ host: 'localhost:3000' }))).toBe(false);
    expect(isSameOriginRequest(h({ origin: 'null', host: 'localhost:3000' }))).toBe(false);
  });
});
