import test from 'node:test';
import assert from 'node:assert/strict';
import { adjustedInvoiceIssueDate, checkedInvoiceIssueDate } from './invoiceIssueDate.ts';

test('月初の休日は前月へ戻さず後営業日にする', () => {
  assert.equal(adjustedInvoiceIssueDate(2026, 11, 1), '2026-11-02');
});
test('月中の休日は前営業日にする', () => {
  assert.equal(adjustedInvoiceIssueDate(2026, 11, 23), '2026-11-20');
});
test('手入力した休日も補正し、対象月外を拒否する', () => {
  assert.equal(checkedInvoiceIssueDate('2026-11-22', 2026, 11), '2026-11-20');
  assert.equal(checkedInvoiceIssueDate('2026-10-01', 2026, 11), '2026-10-01');
  assert.throws(() => checkedInvoiceIssueDate('2026-12-01', 2026, 11));
});
test('前月発行の設定から候補日を作る', () => {
  assert.equal(adjustedInvoiceIssueDate(2026, 12, 23, -1), '2026-11-20');
});
