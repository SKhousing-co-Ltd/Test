import assert from 'node:assert/strict';
import test from 'node:test';
import { initialGuaranteeFee, linkedParkingGross } from './initialGuaranteeFee.ts';

test('初回保証委託料は税込賃料と紐づく駐車場の80%を四捨五入する', () => {
  const parking = linkedParkingGross('main', [
    { lease_contract_id:'parking-linked',main_lease_contract_id:'main' },
    { lease_contract_id:'parking-other',main_lease_contract_id:'other' },
  ], [
    { lease_contract_id:'parking-linked',monthly_rent_amount:10000,unit:{unit_type:'parking'} },
    { lease_contract_id:'parking-other',monthly_rent_amount:50000,unit:{unit_type:'parking'} },
  ]);
  assert.equal(parking,11000);
  assert.equal(initialGuaranteeFee(100001,parking),88801);
  assert.throws(() => initialGuaranteeFee(-1,parking));
});
