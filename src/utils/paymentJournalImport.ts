import ExcelJS from 'exceljs';

export type PaymentJournalRow = {
  sourceRow: number;
  voucherNumber: string;
  paymentDate: string;
  assetCode: string;
  tenantCode: string;
  creditAccountCode: string;
  creditSubaccountCode: string;
  amount: number;
  description: string;
};

const cellText = (value: ExcelJS.CellValue): string => {
  if (value == null) return '';
  if (typeof value === 'object' && !(value instanceof Date)) {
    if ('text' in value) return String(value.text ?? '').trim();
    if ('result' in value) return String(value.result ?? '').trim();
  }
  return String(value).trim();
};

const dateText = (value: ExcelJS.CellValue): string => {
  const date = value instanceof Date ? value : typeof value === 'number' ? new Date(Date.UTC(1899, 11, 30 + value)) : null;
  if (date && !Number.isNaN(date.valueOf())) return date.toISOString().slice(0, 10);
  const raw = cellText(value);
  const match = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(raw);
  if (!match) throw new Error(`伝票日付を読み取れません: ${raw}`);
  const result = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  if (new Date(`${result}T00:00:00Z`).toISOString().slice(0, 10) !== result) throw new Error(`伝票日付が不正です: ${raw}`);
  return result;
};

export function extractJournalPayments(sheet: ExcelJS.Worksheet): PaymentJournalRow[] {
  if (cellText(sheet.getCell('E1').value) !== '伝票日付' || cellText(sheet.getCell('F1').value) !== '借方科目コード' || cellText(sheet.getCell('P1').value) !== '貸方科目コード' || cellText(sheet.getCell('S1').value) !== '貸方補助1コード' || cellText(sheet.getCell('U1').value) !== '貸方補助2コード') {
    throw new Error('「ミロク」シートの列構成が想定と異なります。仕訳日記帳の原本を確認してください。');
  }
  const payments: PaymentJournalRow[] = [];
  for (let index = 2; index <= sheet.rowCount; index++) {
    const row = sheet.getRow(index);
    if (cellText(row.getCell(6).value) !== '1120') continue;
    const amount = Number(cellText(row.getCell(23).value).replace(/,/g, ''));
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error(`ミロク ${index}行目の貸方金額が不正です。`);
    payments.push({
      sourceRow: index,
      voucherNumber: cellText(row.getCell(3).value),
      paymentDate: dateText(row.getCell(5).value),
      assetCode: cellText(row.getCell(19).value),
      tenantCode: cellText(row.getCell(21).value),
      creditAccountCode: cellText(row.getCell(16).value),
      creditSubaccountCode: cellText(row.getCell(21).value),
      amount,
      description: cellText(row.getCell(34).value),
    });
  }
  return payments;
}

export async function readJournalPayments(file: File): Promise<PaymentJournalRow[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await file.arrayBuffer());
  const sheet = workbook.getWorksheet('ミロク');
  if (!sheet) throw new Error('「ミロク」シートがありません。');
  return extractJournalPayments(sheet);
}
