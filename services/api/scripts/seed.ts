/**
 * Demo seed: users for every role + funded wallets via the REAL payment path
 * (payment intent -> simulated provider checkout -> signed webhook -> ledger).
 * Usage: npm run seed
 */
process.env.QUEUE_INLINE = 'true';
process.env.DEV_EXPOSE_OTP ??= 'true';
const { pool } = await import('../src/db/pool.js');
const { migrate } = await import('../src/db/migrate.js');
const { seedBase, DEMO_PASSWORD, DEMO_USERS } = await import('./seedData.js');
const { createPaymentIntent, ingestWebhook } = await import('../src/modules/payments/payments.service.js');
const { simulateCheckout, signPayload } = await import('../src/modules/payments/simpay.js');

await migrate();
const { tenantId, ids } = await seedBase(pool);
for (const email of ['alice@demo.fincore.test', 'bob@demo.fincore.test']) {
  const u = ids[email];
  const bal = await pool.query('SELECT ledger_balance FROM wallets WHERE id = $1', [u.walletId]);
  if (Number(bal.rows[0].ledger_balance) > 0) continue;
  const auth = { userId: u.userId, tenantId, role: 'customer' as const, customerId: u.customerId! };
  const pi = await createPaymentIntent(auth, u.walletId!, '2500.00', `seed-topup-${u.walletId}`);
  const ev = await simulateCheckout(pi.providerPaymentId!, 'succeeded');
  const raw = JSON.stringify(ev);
  await ingestWebhook(raw, signPayload(raw));
}
// Alice gets Bob as a beneficiary
await pool.query(
  `INSERT INTO beneficiaries(tenant_id, customer_id, display_name, target_wallet_id)
   SELECT $1, $2, 'Bob Demo', $3 WHERE NOT EXISTS (SELECT 1 FROM beneficiaries WHERE customer_id = $2 AND target_wallet_id = $3 AND status = 'active')`,
  [tenantId, ids['alice@demo.fincore.test'].customerId, ids['bob@demo.fincore.test'].walletId],
);
console.log('Seed complete. Demo users (password %s):', DEMO_PASSWORD);
for (const u of DEMO_USERS) console.log(`  ${u.role.padEnd(20)} ${u.email}`);
await pool.end();
// Knowledge base (help articles/policies) is ingested by the Python pipeline:
//   python -m app.pipeline.ingest --dataset data/sample_v1
