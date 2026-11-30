import assert from 'node:assert/strict';
import test from 'node:test';
import { allocateCrossAssetReceipts, type CrossAssetClaim } from './crossAssetPaymentAllocation.ts';

test('主契約ビルへの入金を南館分へ先に充当し、残額を北館へ残す', () => {
  const payments = [
    { id: 'p1', assetId: 'north', paymentDate: '2026-11-10', tenantCode: '1001', amount: 3000 },
    { id: 'p2', assetId: 'north', paymentDate: '2026-11-15', tenantCode: '1001', amount: 9000 },
  ];
  const claims = () => new Map<string, Map<string, CrossAssetClaim[]>>([
    ['north:2026-11', new Map([['1001', [{ sourceAssetId: 'south', sourceCode: '2001', amount: 5500 }]]])],
  ]);
  assert.deepEqual(allocateCrossAssetReceipts(payments, claims(), 'south').map(({ id, tenantCode, amount }) => ({ id, tenantCode, amount })), [
    { id: 'p1:south', tenantCode: '2001', amount: 3000 },
    { id: 'p2:south', tenantCode: '2001', amount: 2500 },
  ]);
  assert.deepEqual(allocateCrossAssetReceipts(payments, claims(), 'north').map(({ id, amount }) => ({ id, amount })), [
    { id: 'p2', amount: 6500 },
  ]);
});
