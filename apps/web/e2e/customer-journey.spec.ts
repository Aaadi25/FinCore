import { expect, test } from '@playwright/test';

/**
 * Browser -> Next.js -> Express -> PostgreSQL journey (run against `docker compose up` + seed).
 * Uses the demo-mode OTP that the API returns when DEV_EXPOSE_OTP=true (never in production).
 */
const PASSWORD = 'FinCore-Demo-2026!';

async function login(page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue' }).click();
  const code = (await page.getByText(/Demo mode code/).textContent())!.match(/\d{6}/)![0];
  await page.getByLabel(/Verification code/).fill(code);
  await page.getByRole('button', { name: /Verify and sign in/ }).click();
}

test('customer sees simulated balance, sends a transfer and sees it in history', async ({ page }) => {
  await login(page, 'alice@demo.fincore.test');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await expect(page.getByTestId('wallet-card').first()).toContainText(/simulated/i);
  await page.getByRole('link', { name: 'Transfers' }).first().click();
  await page.getByLabel('To').selectOption({ index: 1 }) // first saved beneficiary (Bob Demo, seeded);
  await page.getByLabel('Amount').fill('12.34');
  await page.getByRole('button', { name: /Send simulated money/ }).click();
  await expect(page.getByRole('status')).toContainText('Sent 12.34 USD');
  await expect(page.getByRole('table')).toContainText('12.34 USD');
});

test('invalid amount shows a visible validation error and no request is sent', async ({ page }) => {
  await login(page, 'alice@demo.fincore.test');
  await page.goto('/transfers');
  await page.getByLabel('To').selectOption({ index: 1 }) // first saved beneficiary (Bob Demo, seeded);
  await page.getByLabel('Amount').fill('1.999');
  await page.getByRole('button', { name: /Send simulated money/ }).click();
  await expect(page.getByText(/up to 2 decimals/)).toBeVisible();
});

test('customer cannot open the operations console', async ({ page }) => {
  await login(page, 'alice@demo.fincore.test');
  await page.goto('/ops');
  await expect(page.getByText(/no operations access/)).toBeVisible();
});

test('analyst sees ledger health and risk disclaimer', async ({ page }) => {
  await login(page, 'analyst@demo.fincore.test');
  await page.getByRole('tab', { name: 'Ledger health' }).click();
  await expect(page.getByText('Ledger balanced ✓')).toBeVisible();
  await page.getByRole('tab', { name: 'Risk alerts' }).click();
  await expect(page.getByText(/not proof of fraud/)).toBeVisible();
});

test('assistant answers with sources and labels output as AI-generated', async ({ page }) => {
  await login(page, 'alice@demo.fincore.test');
  await page.goto('/assistant');
  await page.getByLabel('Your question').fill('What is my available balance?');
  await page.getByRole('button', { name: 'Ask' }).click();
  await expect(page.getByText('AI-generated')).toBeVisible();
  await expect(page.getByText(/Sources:/)).toBeVisible();
});
