import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultInvoiceSubject } from './invoiceSubject.ts';

test('貸室がある場合は階数を使い、駐車場契約だけの場合は用途を使う', () => {
  assert.equal(defaultInvoiceSubject('三共堺筋本町ビル', [
    { floorLabel: '3階', unitType: 'office' },
    { floorLabel: null, unitType: 'parking' },
  ]), '三共堺筋本町ビル 3階 御請求書');
  assert.equal(defaultInvoiceSubject('三共仙台東ビル', [
    { floorLabel: null, unitType: 'parking' },
    { floorLabel: null, unitType: 'bicycle_parking' },
  ]), '三共仙台東ビル 駐車場・駐輪場 御請求書');
  assert.equal(defaultInvoiceSubject('三共本町ビル', ['10', '3', '8'].map((floorLabel) => ({ floorLabel, unitType: 'office' }))),
    '三共本町ビル 3階・8階・10階 御請求書');
});
