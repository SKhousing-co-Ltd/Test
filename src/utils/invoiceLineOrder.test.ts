import test from 'node:test';
import assert from 'node:assert/strict';
import { inheritInvoiceLineOrder, moveInvoiceLineBefore } from './invoiceLineOrder.ts';
import type { InvoiceRow } from './invoiceSheet';

const row = (invoiceKey: string, id: string, name: string, first = false): InvoiceRow => {
  const values = Array(21).fill('');
  values[11] = name;
  values[15] = '100';
  if (first) { values[0] = '1'; values[1] = 'A'; values[2] = '請求先'; values[3] = '件名'; values[4] = '2026/12/31'; }
  return { id, invoiceKey, values, chargeType: name, tenantId: 'tenant', tenantName: 'テナント', floor: '1F' };
};

test('請求書内だけで明細を移動し、見出しを先頭へ移す', () => {
    const rows = [row('a', 'a:0:rent', '賃料', true), row('a', 'a:1:power', '電気代'), row('b', 'b:0:rent', '賃料', true)];
    const moved = moveInvoiceLineBefore(rows, 'a:1:power', 'a:0:rent', false);
    assert.deepEqual(moved.map((item) => item.id), ['a:1:power', 'a:0:rent', 'b:0:rent']);
    assert.deepEqual(moved[0].values.slice(0, 5), rows[0].values.slice(0, 5));
    assert.deepEqual(moved[1].values.slice(0, 5), ['', '', '', '', '']);
    assert.equal(moved[2], rows[2]);
});

test('別の請求書へは明細を移動しない', () => {
  const rows = [row('a', 'a:0:rent', '賃料', true), row('b', 'b:0:power', '電気代', true)];
  assert.equal(moveInvoiceLineBefore(rows, 'a:0:rent', 'b:0:power', false), rows);
});

test('前月の順序を引き継ぎ、新規明細は末尾に置く', () => {
    const previous = [row('a', 'a:2:power', '電気代', true), row('a', 'a:0:rent', '賃料')];
    const current = [row('a', 'a:0:rent', '賃料', true), row('a', 'a:1:power', '電気代'), row('a', 'a:2:water', '水道代')];
    const ordered = inheritInvoiceLineOrder(current, previous);
    assert.deepEqual(ordered.map((item) => item.chargeType), ['電気代', '賃料', '水道代']);
    assert.equal(ordered[0].values[2], '請求先');
});

test('同名の明細は元の明細IDで区別する', () => {
  const previous = [row('a', 'a:1:power-B', '電気代', true), row('a', 'a:0:power-A', '電気代')];
  const current = [row('a', 'a:0:power-A', '電気代', true), row('a', 'a:1:power-B', '電気代')];
  assert.deepEqual(inheritInvoiceLineOrder(current, previous).map((item) => item.id), ['a:1:power-B', 'a:0:power-A']);
});

test('任意明細を並べ替えた位置を再構築後も保持する', () => {
  const manual = row('a', 'a:manual:abc', '共益費');
  const original = [row('a', 'a:0:rent', '賃料', true), row('a', 'a:1:power', '電気代'), manual];
  const moved = moveInvoiceLineBefore(original, manual.id, 'a:1:power', false);
  assert.deepEqual(moved.map((item) => item.id), ['a:0:rent', manual.id, 'a:1:power']);
  const rebuilt = [original[0], original[1], manual];
  assert.deepEqual(inheritInvoiceLineOrder(rebuilt, moved).map((item) => item.id), ['a:0:rent', manual.id, 'a:1:power']);
});
