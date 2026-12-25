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

test('annual partial payment fills the one-month row before the eleven-month row', () => {
  const obligations = [
    { invoiceKey: 'regular', tenantCode: '1001', billingMonth: '2026-10-01', amount: 110 },
    { invoiceKey: 'advance', tenantCode: '1001', billingMonth: '2026-10-01', amount: 1210 },
  ];
  const partial = reconcilePayments(obligations, [{ id: 'p1', tenantCode: '1001', paymentDate: '2026-10-25', amount: 150 }], []);
  assert.deepEqual(partial.balances.map((balance) => [balance.received, balance.unpaid]), [[110, 0], [40, 1170]]);
  const paid = reconcilePayments(obligations, [
    { id: 'p1', tenantCode: '1001', paymentDate: '2026-10-25', amount: 150 },
    { id: 'p2', tenantCode: '1001', paymentDate: '2026-11-05', amount: 1170 },
  ], []);
  assert.equal(paid.balances[1].paidAt, '2026-11-05');
});
