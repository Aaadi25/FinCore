export type Role = 'customer' | 'support_agent' | 'operations_analyst' | 'finance_admin' | 'platform_admin';

export interface User {
  id: string;
  email: string;
  role: Role;
  tenantId: string;
  customerId: string | null;
  fullName?: string | null;
}

export interface Wallet {
  id: string;
  currency: string;
  nickname: string;
  status: 'active' | 'frozen' | 'closed';
  ledgerBalance: string;
  heldAmount: string;
  availableBalance: string;
  simulated: true;
}

export type TransferStatus = 'pending_confirmation' | 'processing' | 'completed' | 'failed' | 'reversed' | 'cancelled';

export interface Transfer {
  id: string;
  sourceWalletId: string;
  destinationWalletId: string;
  beneficiaryId: string | null;
  amount: string;
  fee: string;
  currency: string;
  memo: string | null;
  status: TransferStatus;
  failureCode: string | null;
  createdAt: string;
}

export interface Beneficiary {
  id: string;
  displayName: string;
  currency: string;
  maskedRecipient?: string;
  status: string;
}

export interface Dispute {
  id: string;
  transferId: string | null;
  paymentIntentId: string | null;
  reasonCode: string;
  description: string;
  status: string;
  resolutionNote: string | null;
  createdAt: string;
}

export interface LedgerLine {
  journalId: string;
  postedAt: string;
  kind: string;
  description: string;
  direction: 'credit' | 'debit';
  amount: string;
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
  requestId?: string;
}
