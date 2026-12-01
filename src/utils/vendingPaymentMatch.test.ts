import assert from 'node:assert/strict';
import test from 'node:test';
import { matchVendingPayments } from './vendingPaymentMatch.ts';

test('会社名と予定額が一致する自販機入金を選び、他の賃貸売上は選ばない', () => {
  const result = matchVendingPayments([{ vending_machine_id: 'a', company_name: 'キリンビバレッジ株式会社', expected_amount: 11578 }], [
    { source_row: 1, payment_date: '2026-10-01', amount: 3000, description: '電柱等敷地料' },
    { source_row: 2, payment_date: '2026-10-02', amount: 11578, description: '日本橋 キリンビバレッジ㈱（自販機）' },
  ]);
  assert.deepEqual(result.get('a'), { receipt: { source_row: 2, payment_date: '2026-10-02', amount: 11578, description: '日本橋 キリンビバレッジ㈱（自販機）' }, status: '一致' });
});

test('予定額が同じ行が複数あり摘要でも区別できなければ自動確定しない', () => {
  const result = matchVendingPayments([{ vending_machine_id: 'a', company_name: 'キリン', expected_amount: 100 }], [
    { source_row: 1, payment_date: '2026-10-01', amount: 100, description: '売上' },
    { source_row: 2, payment_date: '2026-10-02', amount: 100, description: '売上' },
  ]);
  assert.equal(result.get('a')?.status, '候補複数');
});
