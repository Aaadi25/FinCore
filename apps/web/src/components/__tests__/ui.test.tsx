import { render, screen } from '@testing-library/react';
import { StatusBadge, SimulatedBadge, ErrorBox } from '../ui';
import { money } from '@/lib/format';
import { createSseParser } from '@/lib/sse';

describe('UI primitives', () => {
  it('labels transaction states clearly', () => {
    render(<StatusBadge status="pending_confirmation" />);
    expect(screen.getByTestId('status-badge')).toHaveTextContent('Awaiting confirmation');
  });
  it('always labels simulated balances', () => {
    render(<SimulatedBadge />);
    expect(screen.getByText(/simulated/i)).toBeInTheDocument();
  });
  it('announces errors to assistive tech', () => {
    render(<ErrorBox message="Nope" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Nope');
  });
});

describe('money formatting (string based, no floats)', () => {
  it.each([['1234567.5', '1,234,567.50 USD'], ['0.1', '0.10 USD'], ['-20.00', '-20.00 USD'], ['100', '100.00 USD']])('%s -> %s', (a, b) => expect(money(a)).toBe(b));
});

describe('SSE parser', () => {
  it('handles events split across chunks and ignores malformed data', () => {
    const out: any[] = [];
    const feed = createSseParser((e) => out.push(e));
    feed('event: delta\ndata: "Hel');
    feed('lo"\n\nevent: bad\ndata: {oops\n\nevent: done\ndata: {"answer":"Hello"}\n\n');
    expect(out).toEqual([{ type: 'delta', data: 'Hello' }, { type: 'done', data: { answer: 'Hello' } }]);
  });
});
