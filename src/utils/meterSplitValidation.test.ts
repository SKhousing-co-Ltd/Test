import test from 'node:test';
import assert from 'node:assert/strict';
import { splitAssignmentProblems, type SplitUnitOption } from './meterSplitValidation.ts';
import type { TenantConfig } from './meterReading.ts';

const options: SplitUnitOption[] = [
  { label: '101', memberUnitIds: ['office'], billingUnitId: null },
  { label: 'Sign_2', memberUnitIds: ['sign2'], billingUnitId: null },
  { label: 'Sign_3', memberUnitIds: ['sign3'], billingUnitId: null },
];
const tenant = (first: string[], second: string[]): TenantConfig => ({
  id: 'tenant', name: 'ダイヤアクセス', splitEnabled: true, invoiceSplitByUnit: false, expected: 0,
  rows: [{ unitIds: first, billingUnitIds: [] }, { unitIds: second, billingUnitIds: [] }] as unknown as TenantConfig['rows'],
});

test('分割時は看板を含む全区画が1行ずつ選択されるまで保存できない', () => {
  assert.deepEqual(splitAssignmentProblems(tenant(['office'], ['sign2']), options), ['Sign_3が未選択']);
  assert.deepEqual(splitAssignmentProblems(tenant(['office', 'sign3'], ['sign2', 'sign3']), options), ['Sign_3が複数行で選択されています']);
  assert.deepEqual(splitAssignmentProblems(tenant(['office', 'sign3'], ['sign2']), options), []);
});
