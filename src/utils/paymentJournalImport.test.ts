import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { extractJournalPayments } from './paymentJournalImport.ts';

test('借方1120の全ビル入金を抽出し、照合対象ビルの行を選べる', () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('ミロク');
  sheet.getCell('E1').value = '伝票日付';
  sheet.getCell('F1').value = '借方科目コード';
  sheet.getCell('P1').value = '貸方科目コード';
  sheet.getCell('S1').value = '貸方補助1コード';
  sheet.getCell('U1').value = '貸方補助2コード';
  const add = (row: number, debit: number, asset: number, tenant: number | null, amount: number) => {
    sheet.getCell(`E${row}`).value = new Date(Date.UTC(2026, 9, row));
    sheet.getCell(`F${row}`).value = debit;
    sheet.getCell(`S${row}`).value = asset;
    sheet.getCell(`U${row}`).value = tenant;
    sheet.getCell(`W${row}`).value = amount;
  };
  add(2, 1120, 11, 1103, 500);
  add(3, 1120, 11, null, 200);
  add(4, 1120, 12, 1201, 300);
  add(5, 1530, 11, 1103, 400);
  sheet.getCell('P2').value = 4100;
  assert.deepEqual(extractJournalPayments(sheet).map((row) => row.sourceRow), [2, 3, 4]);
  assert.equal(extractJournalPayments(sheet)[0].creditAccountCode, '4100');
  assert.equal(extractJournalPayments(sheet)[0].creditSubaccountCode, '1103');
  assert.deepEqual(extractJournalPayments(sheet).filter((row) => row.assetCode === '11').map(({ sourceRow, paymentDate, tenantCode, amount }) => ({ sourceRow, paymentDate, tenantCode, amount })), [
    { sourceRow: 2, paymentDate: '2026-10-02', tenantCode: '1103', amount: 500 },
    { sourceRow: 3, paymentDate: '2026-10-03', tenantCode: '', amount: 200 },
  ]);
});
