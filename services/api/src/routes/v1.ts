import { Router, type Request } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { authenticate, requirePermission, requireReauth, requireCustomer } from '../middleware/auth.js';
import { asyncH, decodeCursor, idParam, ok, pageMeta, pageQuery, parse } from '../lib/http.js';
import { AppError } from '../lib/errors.js';
import { MONEY_REGEX, fmt } from '../lib/money.js';
import { requireIdempotencyKey, withIdempotency } from '../lib/idempotency.js';
import { config } from '../config/index.js';
import { can } from '../modules/auth/permissions.js';
import * as authSvc from '../modules/auth/auth.service.js';
import { listWallets, getWalletForActor, presentWallet, setWalletStatus } from '../modules/wallets/wallets.service.js';
import { addBeneficiary, listBeneficiaries, removeBeneficiary } from '../modules/beneficiaries/beneficiaries.service.js';
import { confirmTransfer, createTransfer, getTransfer, listTransfers, presentTransfer, reverseTransfer } from '../modules/transfers/transfers.service.js';
import { createPaymentIntent, createRefund, ingestWebhook, presentIntent, simulateRefundOutcome, simulateSettlement } from '../modules/payments/payments.service.js';
import { simulateCheckout, signPayload } from '../modules/payments/simpay.js';
import { createDispute, getDispute, listDisputes, updateDispute } from '../modules/disputes/disputes.service.js';
import { buildStatement, statementToCsv, walletTransactions } from '../modules/statements/statements.service.js';
import { pool } from '../db/pool.js';

const ctx = (req: Request) => ({ requestId: req.res?.locals.requestId as string, ip: req.ip });
const staffOf = (req: Request) => req.auth!.role !== 'customer';
const money = z.string().regex(MONEY_REGEX, 'Amount must be a decimal string with at most 2 decimal places, e.g. "25.00"');
const password = z.string().min(12, 'Password must be at least 12 characters').max(128);
const email = z.email().max(254).transform((e) => e.toLowerCase());

export const v1 = Router();

// ------------------------------------------------------------------ auth
const authLimiter = rateLimit({ windowMs: 60_000, limit: config.NODE_ENV === 'test' ? 1000 : config.AUTH_RATE_LIMIT_PER_MIN, standardHeaders: true, legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many attempts' }, requestId: res.locals.requestId }) });

v1.post('/auth/register', authLimiter, asyncH(async (req, res) => {
  const body = parse(z.object({ email, password, fullName: z.string().trim().min(1).max(120), currency: z.enum(['USD', 'EUR', 'INR']).default('USD') }), req.body);
  const tenant = await pool.query(`SELECT id FROM tenants WHERE name = 'fincore-demo'`);
  if (!tenant.rows[0]) throw new AppError('INTERNAL_ERROR', 'Default tenant missing; run seed');
  ok(res, await authSvc.registerCustomer({ ...body, tenantId: tenant.rows[0].id }, ctx(req)), 201);
}));

v1.post('/auth/login', authLimiter, asyncH(async (req, res) => {
  const body = parse(z.object({ email, password: z.string().min(1).max(128) }), req.body);
  ok(res, await authSvc.loginStart(body.email, body.password, ctx(req)));
}));

v1.post('/auth/mfa/verify', authLimiter, asyncH(async (req, res) => {
  const body = parse(z.object({ mfaToken: z.string().min(10).max(2000), code: z.string().regex(/^\d{6}$/) }), req.body);
  ok(res, await authSvc.loginVerify(body.mfaToken, body.code, ctx(req)));
}));

v1.post('/auth/refresh', authLimiter, asyncH(async (req, res) => {
  const body = parse(z.object({ refreshToken: z.string().min(20).max(200) }), req.body);
  ok(res, await authSvc.refresh(body.refreshToken, ctx(req)));
}));

v1.post('/auth/logout', asyncH(async (req, res) => {
  const body = parse(z.object({ refreshToken: z.string().min(20).max(200) }), req.body);
  await authSvc.logout(body.refreshToken);
  ok(res, { loggedOut: true });
}));

v1.use(authenticate);

v1.post('/auth/logout-all', asyncH(async (req, res) => {
  await authSvc.logoutAll(req.auth!.userId, ctx(req));
  ok(res, { revoked: true });
}));

v1.post('/auth/reauth', authLimiter, asyncH(async (req, res) => {
  const body = parse(z.object({ password: z.string().min(1).max(128) }), req.body);
  ok(res, await authSvc.reauthStart(req.auth!.userId, body.password));
}));

v1.post('/auth/reauth/verify', authLimiter, asyncH(async (req, res) => {
  const body = parse(z.object({ challengeId: z.uuid(), code: z.string().regex(/^\d{6}$/) }), req.body);
  ok(res, await authSvc.reauthVerify(req.auth!.userId, body.challengeId, body.code, ctx(req)));
}));

v1.get('/me', asyncH(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.role, u.tenant_id, c.id AS customer_id, c.full_name, c.kyc_status FROM users u LEFT JOIN customers c ON c.user_id = u.id WHERE u.id = $1`,
    [req.auth!.userId],
  );
  const u = rows[0];
  ok(res, { id: u.id, email: u.email, role: u.role, tenantId: u.tenant_id, customerId: u.customer_id, fullName: u.full_name, kycStatus: u.kyc_status });
}));

// ------------------------------------------------------------------ customers (staff)
v1.get('/customers', requirePermission('customer:read_any'), asyncH(async (req, res) => {
  const q = parse(z.object({ search: z.string().max(80).optional(), limit: z.coerce.number().int().min(1).max(100).default(20) }), req.query);
  const { rows } = await pool.query(
    `SELECT c.id, c.full_name, c.kyc_status, c.created_at, u.email FROM customers c JOIN users u ON u.id = c.user_id
      WHERE c.tenant_id = $1 AND ($2::text IS NULL OR c.full_name ILIKE '%' || $2 || '%' OR u.email ILIKE '%' || $2 || '%')
      ORDER BY c.created_at DESC LIMIT $3`,
    [req.auth!.tenantId, q.search ?? null, q.limit],
  );
  // support staff see masked email (data minimisation)
  ok(res, rows.map((r) => ({ id: r.id, fullName: r.full_name, kycStatus: r.kyc_status, email: r.email.replace(/^(.).*(@.*)$/, '$1***$2'), createdAt: r.created_at })));
}));

v1.get('/customers/:id/wallets', requirePermission('customer:read_any'), asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  ok(res, await listWallets(req.auth!.tenantId, id));
}));

// ------------------------------------------------------------------ wallets
v1.get('/wallets', asyncH(async (req, res) => {
  const c = requireCustomer(req);
  ok(res, await listWallets(c.tenantId, c.customerId));
}));

v1.get('/wallets/:id', asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const w = await getWalletForActor(pool, id, { tenantId: req.auth!.tenantId, customerId: req.auth!.customerId, staff: can(req.auth!.role, 'customer:read_any') });
  ok(res, presentWallet(w));
}));

v1.post('/wallets/:id/freeze', requirePermission('ledger:inspect'), asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(z.object({ frozen: z.boolean() }), req.body);
  ok(res, await setWalletStatus(id, req.auth!.tenantId, body.frozen ? 'frozen' : 'active'));
}));

v1.get('/wallets/:id/transactions', asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const q = parse(pageQuery.extend({ kind: z.enum(['topup', 'transfer', 'fee', 'refund', 'reversal']).optional() }), req.query);
  await getWalletForActor(pool, id, { tenantId: req.auth!.tenantId, customerId: req.auth!.customerId, staff: can(req.auth!.role, 'customer:read_any') });
  const rows = await walletTransactions(id, q.limit, decodeCursor(q.cursor), q.kind);
  const { items, meta } = pageMeta(rows, q.limit);
  ok(res, items.map((r) => ({ journalId: r.id, postedAt: r.created_at, kind: r.kind, description: r.description, direction: r.direction === 'C' ? 'credit' : 'debit', amount: fmt(r.amount), referenceType: r.reference_type, referenceId: r.reference_id })), 200, meta);
}));

v1.get('/wallets/:id/statement', asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const q = parse(z.object({ from: z.coerce.date(), to: z.coerce.date(), format: z.enum(['json', 'csv']).default('json') }).refine((v) => v.to > v.from, 'to must be after from')
    .refine((v) => v.to.getTime() - v.from.getTime() <= 366 * 864e5, 'Statement period cannot exceed 366 days'), req.query);
  await getWalletForActor(pool, id, { tenantId: req.auth!.tenantId, customerId: req.auth!.customerId, staff: can(req.auth!.role, 'customer:read_any') });
  const s = await buildStatement(id, q.from, q.to);
  if (q.format === 'csv') {
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="statement-${id}-${q.from.toISOString().slice(0, 10)}.csv"`);
    res.send(statementToCsv(s));
    return;
  }
  ok(res, s);
}));

// ------------------------------------------------------------------ beneficiaries
v1.get('/beneficiaries', requirePermission('self:banking'), asyncH(async (req, res) => ok(res, await listBeneficiaries(req.auth!))));

v1.post('/beneficiaries', requirePermission('self:banking'), requireReauth, asyncH(async (req, res) => {
  const body = parse(z.object({ recipientEmail: email, currency: z.enum(['USD', 'EUR', 'INR']), displayName: z.string().trim().min(1).max(80) }), req.body);
  ok(res, await addBeneficiary(req.auth!, body, ctx(req)), 201);
}));

v1.delete('/beneficiaries/:id', requirePermission('self:banking'), asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  await removeBeneficiary(req.auth!, id);
  ok(res, { removed: true });
}));

// ------------------------------------------------------------------ transfers
const createTransferBody = z.object({
  sourceWalletId: z.uuid(),
  beneficiaryId: z.uuid().optional(),
  destinationWalletId: z.uuid().optional(),
  amount: money,
  memo: z.string().trim().max(140).optional(),
}).refine((b) => !!b.beneficiaryId !== !!b.destinationWalletId, 'Provide exactly one of beneficiaryId or destinationWalletId');

v1.post('/transfers', requirePermission('self:banking'), asyncH(async (req, res) => {
  const key = requireIdempotencyKey(req);
  const body = parse(createTransferBody, req.body);
  const r = await withIdempotency(`transfer:${req.auth!.userId}`, key, body, async () => {
    const out = await createTransfer(req.auth!, body, key, ctx(req));
    return out.confirmation
      ? { status: 202, body: { data: { transfer: out.transfer, confirmation: { required: true, ...out.confirmation } } } }
      : { status: 201, body: { data: { transfer: out.transfer, confirmation: { required: false } } } };
  });
  if (r.replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.status(r.status).json({ ...(r.body as object), requestId: res.locals.requestId });
}));

v1.post('/transfers/:id/confirm', requirePermission('self:banking'), asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(z.object({ challengeId: z.uuid(), code: z.string().regex(/^\d{6}$/) }), req.body);
  ok(res, await confirmTransfer(req.auth!, id, body.challengeId, body.code, ctx(req)));
}));

v1.get('/transfers', asyncH(async (req, res) => {
  const q = parse(pageQuery.extend({ status: z.enum(['pending_confirmation', 'processing', 'completed', 'failed', 'reversed', 'cancelled']).optional(), walletId: z.uuid().optional() }), req.query);
  const staff = can(req.auth!.role, 'transfer:read_any');
  if (!staff) requireCustomer(req);
  const rows = await listTransfers(req.auth!, staff, { limit: q.limit, cursor: decodeCursor(q.cursor), status: q.status, walletId: q.walletId });
  const { items, meta } = pageMeta(rows, q.limit);
  ok(res, items.map(presentTransfer), 200, meta);
}));

v1.get('/transfers/:id', asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  ok(res, await getTransfer(id, req.auth!, can(req.auth!.role, 'transfer:read_any')));
}));

v1.post('/transfers/:id/reverse', requirePermission('transfer:reverse'), requireReauth, asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const key = requireIdempotencyKey(req);
  const body = parse(z.object({ reason: z.string().trim().min(5).max(200) }), req.body);
  const r = await withIdempotency(`reverse:${req.auth!.userId}`, key, { id, ...body }, async () => ({
    status: 200,
    body: { data: await reverseTransfer(id, req.auth!, body.reason, ctx(req)) },
  }));
  res.status(r.status).json({ ...(r.body as object), requestId: res.locals.requestId });
}));

// ------------------------------------------------------------------ payment intents & refunds
v1.post('/payment-intents', requirePermission('self:banking'), asyncH(async (req, res) => {
  const key = requireIdempotencyKey(req);
  const body = parse(z.object({ walletId: z.uuid(), amount: money }), req.body);
  ok(res, await createPaymentIntent(req.auth!, body.walletId, body.amount, key), 201);
}));

v1.get('/payment-intents', requirePermission('self:banking'), asyncH(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM payment_intents WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50', [req.auth!.customerId]);
  ok(res, rows.map(presentIntent));
}));

v1.get('/payment-intents/:id', asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const { rows } = await pool.query('SELECT * FROM payment_intents WHERE id = $1 AND tenant_id = $2 AND ($3::boolean OR customer_id = $4)', [id, req.auth!.tenantId, staffOf(req), req.auth!.customerId]);
  if (!rows[0]) throw new AppError('NOT_FOUND', 'Payment intent not found');
  ok(res, presentIntent(rows[0]));
}));

/** TEST MODE ONLY: complete the hosted checkout at the simulated provider (emits signed webhook). */
v1.post('/payment-intents/:id/simulate', requirePermission('self:banking'), asyncH(async (req, res) => {
  if (config.NODE_ENV === 'production') throw new AppError('NOT_FOUND', 'Route not found');
  const { id } = parse(idParam, req.params);
  const body = parse(z.object({ outcome: z.enum(['succeeded', 'failed']) }), req.body);
  const { rows } = await pool.query('SELECT * FROM payment_intents WHERE id = $1 AND customer_id = $2', [id, req.auth!.customerId]);
  if (!rows[0]?.provider_payment_id) throw new AppError('NOT_FOUND', 'Payment intent not found');
  const event = await simulateCheckout(rows[0].provider_payment_id, body.outcome);
  const raw = JSON.stringify(event);
  const result = await ingestWebhook(raw, signPayload(raw));
  ok(res, { event: { id: event.id, type: event.type }, ...result });
}));

v1.post('/refunds', requirePermission('refund:create'), requireReauth, asyncH(async (req, res) => {
  const key = requireIdempotencyKey(req);
  const body = parse(z.object({ paymentIntentId: z.uuid(), amount: money, reason: z.string().trim().min(3).max(200) }), req.body);
  const r = await createRefund(req.auth!, body.paymentIntentId, body.amount, body.reason, key);
  ok(res, { id: r.id, paymentIntentId: r.payment_intent_id, amount: fmt(r.amount), status: r.status, providerRefundId: r.provider_refund_id }, 201);
}));

// ------------------------------------------------------------------ disputes
v1.post('/disputes', requirePermission('self:banking'), asyncH(async (req, res) => {
  const body = parse(z.object({
    transferId: z.uuid().optional(),
    paymentIntentId: z.uuid().optional(),
    reasonCode: z.enum(['unauthorized', 'not_received', 'duplicate', 'incorrect_amount', 'other']),
    description: z.string().trim().min(10).max(2000),
  }), req.body);
  ok(res, await createDispute(req.auth!, body), 201);
}));

v1.get('/disputes', asyncH(async (req, res) => {
  const q = parse(z.object({ status: z.enum(['open', 'investigating', 'resolved_customer_favor', 'resolved_rejected', 'escalated']).optional() }), req.query);
  const staff = can(req.auth!.role, 'dispute:manage');
  if (!staff) requireCustomer(req);
  ok(res, await listDisputes(req.auth!, staff, q.status));
}));

v1.get('/disputes/:id', asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  ok(res, await getDispute(req.auth!, id, can(req.auth!.role, 'dispute:manage')));
}));

v1.patch('/disputes/:id', requirePermission('dispute:manage'), asyncH(async (req, res, next) => {
  const { id } = parse(idParam, req.params);
  const body = parse(z.object({ status: z.enum(['investigating', 'escalated', 'resolved_customer_favor', 'resolved_rejected']), note: z.string().trim().max(500).optional(), reverseTransfer: z.boolean().default(false) }), req.body);
  if (body.reverseTransfer) {
    // money movement => step-up auth
    await new Promise<void>((resolve, reject) => requireReauth(req, res, (err?: unknown) => (err ? reject(err) : resolve())));
  }
  void next;
  ok(res, await updateDispute(req.auth!, id, body, ctx(req)));
}));

// ------------------------------------------------------------------ test-mode provider controls (ops)
v1.post('/sandbox/settlements', requirePermission('settlement:import'), asyncH(async (req, res) => {
  if (config.NODE_ENV === 'production') throw new AppError('NOT_FOUND', 'Route not found');
  const body = parse(z.object({ outcome: z.enum(['paid', 'failed']) }), req.body);
  const event = await simulateSettlement(req.auth!.tenantId, body.outcome);
  const raw = JSON.stringify(event);
  ok(res, { event: { id: event.id, type: event.type }, ...(await ingestWebhook(raw, signPayload(raw))) });
}));

v1.post('/sandbox/refunds/:providerRefundId', requirePermission('refund:create'), asyncH(async (req, res) => {
  if (config.NODE_ENV === 'production') throw new AppError('NOT_FOUND', 'Route not found');
  const providerRefundId = parse(z.object({ providerRefundId: z.string().regex(/^re_[a-f0-9]+$/) }), req.params).providerRefundId;
  const body = parse(z.object({ outcome: z.enum(['succeeded', 'failed']) }), req.body);
  const event = await simulateRefundOutcome(providerRefundId, body.outcome);
  const raw = JSON.stringify(event);
  ok(res, { event: { id: event.id, type: event.type }, ...(await ingestWebhook(raw, signPayload(raw))) });
}));
