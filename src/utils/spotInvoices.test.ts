import assert from 'node:assert/strict';
import test from 'node:test';
import { beginSpotReissue, changeSpotPostingMonth, consolidateGarageCertificateRows, issueSpot, selectedSpotRows, spotInvoicesForMonth, visibleSpotInvoices } from './spotInvoices.ts';
import type { InvoiceRow, InvoiceSheet, SpotInvoice } from './invoiceSheet.ts';

const row = (id: string): InvoiceRow => {
  const values = Array.from({ length: 21 }, () => '');
  values[0] = '1'; values[1] = '1401'; values[2] = 'テナント'; values[3] = '件名'; values[11] = '看板料'; values[15] = '1000'; values[18] = '課税';
  return { id, invoiceKey: id, tenantId: 'tenant', tenantName: 'テナント', floor: '', chargeType: '看板料', values };
};
const spot = (id: string, postingMonth: string): SpotInvoice => ({ id, postingMonth, createdAt: '2026-11-24T00:00:00Z', state: 'draft', rows: [row(id)] });
const sheet = (spotInvoices: SpotInvoice[]): InvoiceSheet => ({ rows: [], spotInvoices, duePatternByInvoice: {}, dueDateByPattern: {}, periodPatternByRow: {}, periodRangeByPattern: {}, invoiceNote: '', showInvoiceNote: false });

test('管理表で1行の車庫証明は明細も1行にまとめ、同じ記録の重複は加算しない', () => {
  const first = row('garage-1'); first.invoiceKey = 'garage'; first.garageCertificateRecordId = 'record-1'; first.values[15] = '10,000';
  const duplicate = { ...first, id: 'duplicate', values: [...first.values] };
  assert.equal(consolidateGarageCertificateRows({ ...spot('garage', ''), rows: [first, duplicate] }).rows[0].values[15], '10,000');
  const second = row('garage-2'); second.invoiceKey = 'garage'; second.garageCertificateRecordId = 'record-2'; second.values[15] = '10,000';
  const result = consolidateGarageCertificateRows({ ...spot('garage', ''), rows: [first, second] });
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].values[12], '2');
  assert.equal(result.rows[0].values[15], '20,000');
});

test('発行月と異なる計上月にも、スポット請求書を一度だけ集計する', () => {
  const future = issueSpot(spot('future', '2027-02-01'), '2026-11-24T00:00:00Z');
  const november = issueSpot(spot('november', '2026-11-01'), '2026-11-24T00:00:00Z');
  const sheets = [sheet([future]), sheet([november])];
  assert.deepEqual(spotInvoicesForMonth(sheets, '2026-11-01').map((item) => item.id), ['november']);
  assert.deepEqual(spotInvoicesForMonth(sheets, '2027-02-01').map((item) => item.id), ['future']);
  const moved = changeSpotPostingMonth(future, '2026-11-01');
  assert.deepEqual(spotInvoicesForMonth([sheet([moved]), sheet([november])], '2026-11-01').map((item) => item.id), ['future', 'november']);
  assert.deepEqual(spotInvoicesForMonth([sheet([moved])], '2027-02-01'), []);
  assert.equal(moved.rows[0].values[15], future.rows[0].values[15]);
  assert.deepEqual(spotInvoicesForMonth([sheet([spot('pending', '')])], '2026-11-01'), []);
});

test('再発行は件名に接頭辞を付け、請求済みから編集へ戻す', () => {
  const issued = issueSpot(spot('a', '2026-11-01'), '2026-11-24T00:00:00Z');
  const reissuing = beginSpotReissue(issued);
  assert.equal(reissuing.state, 'reissuing');
  assert.equal(reissuing.rows[0].values[3], '【再発行】件名');
  assert.equal(beginSpotReissue(reissuing).rows[0].values[3], '【再発行】件名');
});

test('車庫証明は最終確定月より後に表示し、確定した月の翌月には再表示しない', () => {
  const pending = spot('garage', '');
  pending.rows[0].garageCertificateRecordId = 'record';
  const sources = { garage: '2026-11-01' };
  assert.deepEqual(visibleSpotInvoices([pending], sources, '2026-12-01', '2026-11-01').map((item) => item.id), ['garage']);
  assert.deepEqual(visibleSpotInvoices([pending], sources, '2026-11-01', '2026-11-01'), []);
  const issued = issueSpot({ ...pending, postingMonth: '2027-01-01' }, '2027-01-15T00:00:00Z');
  assert.deepEqual(visibleSpotInvoices([issued], sources, '2027-01-01', '2027-01-01').map((item) => item.id), ['garage']);
  assert.deepEqual(visibleSpotInvoices([issued], sources, '2027-02-01', '2027-01-01'), []);
});

test('カード発注の未発行明細は登録月を過ぎてもスポット発行に表示する', () => {
  const pending = spot('card-order', '');
  pending.rows[0].id = 'security-card:manual:card-order';
  const sources = { 'card-order': '2026-11-01' };
  assert.deepEqual(visibleSpotInvoices([pending], sources, '2026-12-01', '2026-11-01').map((item) => item.id), ['card-order']);
  assert.deepEqual(visibleSpotInvoices([pending], sources, '2026-10-01', ''), []);
  const issued = issueSpot({ ...pending, postingMonth: '2026-12-01' }, '2026-12-14T00:00:00Z');
  assert.deepEqual(visibleSpotInvoices([issued], sources, '2027-01-01', '2026-12-01'), []);
});

test('選択した明細だけを分け、残る先頭行にも請求書情報を引き継ぐ', () => {
  const first = row('first'); const second = row('second');
  second.invoiceKey = 'first'; second.values[0] = ''; second.values[1] = ''; second.values[2] = '';
  second.values[11] = '車庫証明発行手数料';
  const result = selectedSpotRows({ ...spot('first', ''), rows: [first, second] }, new Set(['second']));
  assert.equal(result.selected?.rows[0].values[1], '1401');
  assert.equal(result.selected?.rows[0].values[11], '車庫証明発行手数料');
  assert.equal(result.remaining?.rows[0].values[1], '1401');
  assert.deepEqual(result.remaining?.rows.map((item) => item.id), ['first']);
  const inverse = selectedSpotRows({ ...spot('first', ''), rows: [first, second] }, new Set(['first']));
  assert.equal(inverse.remaining?.rows[0].values[1], '1401');
  assert.equal(inverse.remaining?.rows[0].values[2], 'テナント');
});
