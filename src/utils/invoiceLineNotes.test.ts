import test from 'node:test';
import assert from 'node:assert/strict';
import { inheritInvoiceLineNotes } from './invoiceLineNotes.ts';
import type { InvoiceRow, InvoiceSheet } from './invoiceSheet.ts';

const row = (note: string, repeat?: boolean): InvoiceRow => {
  const values = Array.from({ length: 21 }, () => '');
  values[11] = '電気代'; values[20] = note;
  return { id: 'invoice:meter:electric', invoiceKey: 'invoice', values, chargeType: '電気代', tenantId: 'tenant', tenantName: 'テナント', floor: '1F', lineNoteRepeat: repeat };
};
const sheet = (rows: InvoiceRow[]): InvoiceSheet => ({ rows, duePatternByInvoice: {}, dueDateByPattern: {}, periodPatternByRow: {}, periodRangeByPattern: {}, invoiceNote: '', showInvoiceNote: false });

test('次月以降も入力する備考だけ翌月へ引き継ぐ', () => {
  const current = sheet([row('')]);
  assert.equal(inheritInvoiceLineNotes(current, sheet([row('継続', true)])).rows[0].values[20], '継続');
  assert.equal(inheritInvoiceLineNotes(current, sheet([row('当月限り', false)])).rows[0].values[20], '');
});

test('当月限りの備考も、同月の再生成時には残す', () => {
  const result = inheritInvoiceLineNotes(sheet([row('')]), sheet([row('当月限り', false)]), true);
  assert.equal(result.rows[0].values[20], '当月限り');
  assert.equal(result.rows[0].lineNoteRepeat, false);
});

test('検針の紐付け階を変更したら保存済みの旧階数を引き継がない', () => {
  assert.equal(inheritInvoiceLineNotes(sheet([row('6階')]), sheet([row('5階')]), true).rows[0].values[20], '6階');
  assert.equal(inheritInvoiceLineNotes(sheet([row('6階')]), sheet([row('6階 5階')]), true).rows[0].values[20], '6階');
});
