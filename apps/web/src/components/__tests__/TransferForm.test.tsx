import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TransferForm } from '../TransferForm';

const wallets = [{ id: 'w1', currency: 'USD', nickname: 'Main', status: 'active', ledgerBalance: '100.00', heldAmount: '0.00', availableBalance: '100.00', simulated: true }] as any;
const bens = [{ id: 'b1', displayName: 'Bob', currency: 'USD', maskedRecipient: 'b***@x', status: 'active' }];

describe('TransferForm', () => {
  it('submits a valid transfer with an idempotency key', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<TransferForm wallets={wallets} beneficiaries={bens} onSubmit={onSubmit} />);
    await userEvent.selectOptions(screen.getByLabelText('To'), 'b1');
    await userEvent.type(screen.getByLabelText('Amount'), '25.50');
    await userEvent.click(screen.getByRole('button', { name: /send/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    const [values, key] = onSubmit.mock.calls[0];
    expect(values).toMatchObject({ sourceWalletId: 'w1', beneficiaryId: 'b1', amount: '25.50' });
    expect(key).toMatch(/^web-/);
  });

  it.each([['-5'], ['1.234'], ['abc'], ['0']])('shows a visible validation error for amount %s', async (amount) => {
    const onSubmit = vi.fn();
    render(<TransferForm wallets={wallets} beneficiaries={bens} onSubmit={onSubmit} />);
    await userEvent.selectOptions(screen.getByLabelText('To'), 'b1');
    await userEvent.type(screen.getByLabelText('Amount'), amount);
    await userEvent.click(screen.getByRole('button', { name: /send/i }));
    expect(await screen.findByText(/amount|greater than zero/i, { selector: '.field-error' })).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('requires a beneficiary', async () => {
    const onSubmit = vi.fn();
    render(<TransferForm wallets={wallets} beneficiaries={bens} onSubmit={onSubmit} />);
    await userEvent.type(screen.getByLabelText('Amount'), '10.00');
    await userEvent.click(screen.getByRole('button', { name: /send/i }));
    expect(await screen.findByText('Choose a beneficiary')).toBeInTheDocument();
  });

  it('reuses the same idempotency key when the first attempt fails (safe retry)', async () => {
    const onSubmit = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(undefined);
    render(<TransferForm wallets={wallets} beneficiaries={bens} onSubmit={onSubmit} />);
    await userEvent.selectOptions(screen.getByLabelText('To'), 'b1');
    await userEvent.type(screen.getByLabelText('Amount'), '10.00');
    await userEvent.click(screen.getByRole('button', { name: /send/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: /send/i }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[0][1]).toBe(onSubmit.mock.calls[1][1]);
  });
});
