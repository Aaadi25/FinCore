import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Assistant } from '../Assistant';

vi.mock('next/link', () => ({ default: ({ children, href }: any) => <a href={href}>{children}</a> }));

function sseResponse(events: [string, unknown][]) {
  const body = events.map(([t, d]) => `event: ${t}\ndata: ${JSON.stringify(d)}\n\n`).join('');
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); } });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('Assistant', () => {
  it('streams an answer and shows sources, AI label and feedback controls', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(sseResponse([
      ['meta', { requestId: 'r1' }],
      ['sources', { sources: [{ id: 'S1', kind: 'system_record', title: 'Wallet Main', ref: 'wallets' }] }],
      ['delta', 'Your balance '],
      ['delta', 'is 10.00 USD.'],
      ['done', { llmRequestId: 'l1', answer: 'Your balance is 10.00 USD.', citations: ['S1'], confidence: 'medium', suggestedActions: [] }],
    ]));
    render(<Assistant fetchImpl={fetchImpl} />);
    await userEvent.type(screen.getByLabelText('Your question'), 'balance?');
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(await screen.findByText('Your balance is 10.00 USD.')).toBeInTheDocument();
    expect(screen.getByText(/AI-generated/)).toBeInTheDocument();
    expect(screen.getByText(/\[S1\] Wallet Main/)).toBeInTheDocument();
    expect(screen.getByLabelText('Helpful')).toBeInTheDocument();
  });

  it('shows a safe fallback with links when the assistant is disabled', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'AI_DISABLED', message: 'The assistant is currently turned off.' } }), { status: 503 }));
    render(<Assistant fetchImpl={fetchImpl} />);
    await userEvent.type(screen.getByLabelText('Your question'), 'hi');
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('turned off');
    expect(screen.getByRole('link', { name: 'Transfers' })).toHaveAttribute('href', '/transfers');
  });

  it('renders model output as text, never as HTML', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(sseResponse([['done', { llmRequestId: 'l2', answer: '<img src=x onerror=alert(1)>', citations: [], confidence: 'low' }]]));
    const { container } = render(<Assistant fetchImpl={fetchImpl} />);
    await userEvent.type(screen.getByLabelText('Your question'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await screen.findByText('<img src=x onerror=alert(1)>');
    expect(container.querySelector('img')).toBeNull();
  });

  it('can be cancelled while streaming', async () => {
    const fetchImpl = vi.fn().mockImplementation((_url, init: RequestInit) => new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))));
    render(<Assistant fetchImpl={fetchImpl} />);
    await userEvent.type(screen.getByLabelText('Your question'), 'slow question');
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(screen.getByText('Cancelled.')).toBeInTheDocument());
  });
});
