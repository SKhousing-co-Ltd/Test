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
    storedPayloadFieldPresent: true,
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
    storedPayloadFieldPresent: true,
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
    storedPayloadFieldPresent: true,
    storedPayloadStatus: '社長決裁済',
  }), null);
});

test('persisted explicit blank overrides a stale dedicated status when list_data omits the field', () => {
  assert.equal(resolvePresidentApprovalStatus({
    listFieldPresent: false,
    listStatus: null,
    detailFieldPresent: false,
    detailStatus: null,
    storedStatus: '社長決裁済',
    storedPayloadFieldPresent: true,
    storedPayloadStatus: null,
  }), null);
});

test('a cancelled workflow cannot retain an approved president status', async () => {
  const { isCancelledApprovalStatus } = await import('./appsuiteApprovalStatus.ts');
  assert.equal(isCancelledApprovalStatus('取消し'), true);
  assert.equal(isCancelledApprovalStatus('取下げ'), true);
  assert.equal(isCancelledApprovalStatus('完了'), false);
});
