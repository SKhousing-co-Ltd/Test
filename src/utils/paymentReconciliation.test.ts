import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcilePayments } from './paymentReconciliation.ts';

test('古い未入金から充当し、過入金は承認前に翌月へ自動充当しない', () => {
  const invoices = [
    { invoiceKey: 'oct', tenantCode: '1103', billingMonth: '2026-10-01', amount: 100 },
    { invoiceKey: 'nov', tenantCode: '1103', billingMonth: '2026-11-01', amount: 100 },
  ];
  const payments = [
    { id: 'p1', tenantCode: '1103', paymentDate: '2026-10-20', amount: 130 },
    { id: 'p2', tenantCode: '1103', paymentDate: '2026-11-20', amount: 40 },
  ];
  const pending = reconcilePayments(invoices, payments, []);
  assert.deepEqual(pending.balances.map((row) => row.unpaid), [0, 60]);
  assert.equal(pending.surplusByTenant['1103'], 30);
  const approved = reconcilePayments(invoices, payments, [{ tenantCode: '1103', billingMonth: '2026-11-01', amount: 30 }]);
  assert.deepEqual(approved.balances.map((row) => row.unpaid), [0, 30]);
  assert.equal(approved.surplusByTenant['1103'], 0);
});

test('未入金があれば次月入金を古い請求へ先に充当する', () => {
  const result = reconcilePayments([
    { invoiceKey: 'oct', tenantCode: '1103', billingMonth: '2026-10-01', amount: 100 },
    { invoiceKey: 'nov', tenantCode: '1103', billingMonth: '2026-11-01', amount: 100 },
  ], [{ id: 'p', tenantCode: '1103', paymentDate: '2026-11-10', amount: 130 }], []);
  assert.deepEqual(result.balances.map((row) => row.unpaid), [0, 70]);
});
