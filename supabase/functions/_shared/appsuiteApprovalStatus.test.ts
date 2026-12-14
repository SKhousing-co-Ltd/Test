import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvePresidentApprovalStatus } from './appsuiteApprovalStatus.ts';

test('explicitly empty list_data clears a previously approved status', () => {
  assert.equal(resolvePresidentApprovalStatus({
    listFieldPresent: true,
    listStatus: null,
    detailFieldPresent: false,
    detailStatus: null,
    storedStatus: '社長決裁済',
    storedPayloadStatus: '社長決裁済',
  }), null);
});

test('omitted list_data status preserves the prior status', () => {
  assert.equal(resolvePresidentApprovalStatus({
    listFieldPresent: false,
    listStatus: null,
    detailFieldPresent: false,
    detailStatus: null,
    storedStatus: '社長決裁済',
    storedPayloadStatus: '社長決裁済',
  }), '社長決裁済');
});

test('an explicitly empty detail value overrides a stale list and stored value', () => {
  assert.equal(resolvePresidentApprovalStatus({
    listFieldPresent: true,
    listStatus: '社長決裁済',
    detailFieldPresent: true,
    detailStatus: null,
    storedStatus: '社長決裁済',
    storedPayloadStatus: '社長決裁済',
  }), null);
});
