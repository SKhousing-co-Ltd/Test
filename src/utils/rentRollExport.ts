import type * as ExcelJS from 'exceljs';

export type RentRollExportLine = {
  status: string;
  floor: string;
  unitName: string;
  unitCode: string;
  tenantName: string;
  area: number | null;
  rent: number;
  commonCharge: number;
  rentCommonTotal: number;
  parkingAmount: number;
  otherMonthlyAmount: number;
  deposit: number;
  securityDeposit: number;
  keyMoney: number;
  renewalFee: number;
  parkingScope: string;
  parkingAccessCode: string;
  parkingVehicle: string;
  contractPeriod: string;
  leaseTermLabel: string;
  remarks: string;
  utilities: Array<string | number | null>;
};

export type RentRollExportUtilityColumn = { group: string; label: string };

const statusLabels: Record<string, string> = {
  occupied: '入居中',
  scheduled: '解約予定',
  move_in_scheduled: '入居予定',
  vacant: '空室',
  applied: '申込中',
  unavailable: '使用不可',
};

const utilityGroupLabels: Record<string, string> = {
  electric: '電気',
  water: '水道',
  gas: 'ガス',
  other: 'その他',
};

export async function downloadRentRollWorkbook(options: {
  propertyName: string;
  asOfDate: string;
  rows: RentRollExportLine[];
  utilityColumns: RentRollExportUtilityColumn[];
}): Promise<void> {
  // Keep ExcelJS out of the initial app bundle; load it only after the user requests an export.
  const { default: ExcelJSRuntime } = await import('exceljs');
  const workbook = new ExcelJSRuntime.Workbook();
  workbook.creator = 'SK Housing';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet('賃貸借状況表', {
    views: [{ state: 'frozen', ySplit: 4, xSplit: 6 }],
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  sheet.properties.defaultRowHeight = 20;

  const fixedHeaders = [
    '状態', '担当', '階', '室・枠', 'コード', 'テナント名',
    '面積（㎡）', '面積（坪）', '賃料（月額）', '賃料（坪単価）',
    '共益費（月額）', '共益費（坪単価）', '賃料＋共益費（月額）', '賃料＋共益費（坪単価）',
    '駐車場代（月額）', 'その他月額', '敷金', '保証金', '礼金', '更新料',
    '駐車場区分', '暗証番号', '車両', '契約期間', '契約形態', '備考',
  ];
  const totalColumns = fixedHeaders.length + options.utilityColumns.length;
  const lastColumn = sheet.getColumn(totalColumns).letter;
  sheet.mergeCells(`A1:${lastColumn}1`);
  const title = sheet.getCell('A1');
  title.value = `賃貸借状況表　【${options.propertyName}】`;
  title.font = { name: 'Yu Gothic', size: 16, bold: true, color: { argb: 'FF1F2937' } };
  title.alignment = { vertical: 'middle' };
  sheet.getRow(1).height = 30;
  sheet.mergeCells(`A2:${lastColumn}2`);
  sheet.getCell('A2').value = `基準日：${options.asOfDate}`;
  sheet.getCell('A2').font = { name: 'Yu Gothic', size: 10, color: { argb: 'FF475569' } };
  sheet.getRow(2).height = 22;

  const fixedGroups: Array<{ label: string; start: number; end: number }> = [
    { label: '区画・契約者', start: 1, end: 6 },
    { label: '面積', start: 7, end: 8 },
    { label: '賃料', start: 9, end: 10 },
    { label: '共益費', start: 11, end: 12 },
    { label: '賃料＋共益費', start: 13, end: 14 },
    { label: '月額その他', start: 15, end: 16 },
    { label: '一時金', start: 17, end: 20 },
    { label: '駐車場情報', start: 21, end: 23 },
    { label: '契約情報・備考', start: 24, end: 26 },
  ];
  for (const group of fixedGroups) {
    sheet.mergeCells(3, group.start, 3, group.end);
    sheet.getCell(3, group.start).value = group.label;
  }
  fixedHeaders.forEach((header, index) => { sheet.getCell(4, index + 1).value = header; });
  const utilityStart = fixedHeaders.length + 1;
  options.utilityColumns.forEach((column, index) => {
    const col = utilityStart + index;
    sheet.getCell(3, col).value = utilityGroupLabels[column.group] ?? column.group;
    sheet.getCell(4, col).value = column.label;
    if (index === 0 || options.utilityColumns[index - 1]?.group !== column.group) {
      let end = index;
      while (end + 1 < options.utilityColumns.length && options.utilityColumns[end + 1].group === column.group) end += 1;
      if (end > index) sheet.mergeCells(3, col, 3, utilityStart + end);
    }
  });
  for (const row of [sheet.getRow(3), sheet.getRow(4)]) {
    row.height = 24;
    row.font = { name: 'Yu Gothic', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    row.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    for (let column = 1; column <= totalColumns; column += 1) {
      const cell = row.getCell(column);
      cell.border = { top: { style: 'thin', color: { argb: 'FFCBD5E1' } }, bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } }, left: { style: 'thin', color: { argb: 'FFCBD5E1' } }, right: { style: 'thin', color: { argb: 'FFCBD5E1' } } };
      cell.fill = column < utilityStart
        ? { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } }
        : { type: 'pattern', pattern: 'none' };
      if (column >= utilityStart) cell.font = { ...cell.font, color: { argb: 'FF1F2937' } };
    }
  }

  const firstDataRow = 5;
  for (const [index, row] of options.rows.entries()) {
    const data = [
      statusLabels[row.status] ?? row.status, '', row.floor, row.unitName, row.unitCode, row.tenantName,
      row.area, row.area == null ? null : Number((row.area * 0.3025).toFixed(2)),
      row.rent, row.area ? Math.round(row.rent / (row.area * 0.3025)) : null,
      row.commonCharge, row.area ? Math.round(row.commonCharge / (row.area * 0.3025)) : null,
      row.rentCommonTotal, row.area ? Math.round(row.rentCommonTotal / (row.area * 0.3025)) : null,
      row.parkingAmount, row.otherMonthlyAmount, row.deposit, row.securityDeposit, row.keyMoney, row.renewalFee,
      row.parkingScope, row.parkingAccessCode, row.parkingVehicle, row.contractPeriod, row.leaseTermLabel, row.remarks,
      ...row.utilities,
    ];
    const worksheetRow = sheet.getRow(firstDataRow + index);
    // ExcelJS treats dense arrays as zero-based values starting in column A.
    // Adding an undefined placeholder here shifts every exported value into column B.
    worksheetRow.values = data;
    worksheetRow.height = 22;
    worksheetRow.font = { name: 'Yu Gothic', size: 9, color: { argb: 'FF1F2937' } };
    worksheetRow.alignment = { vertical: 'middle' };
    worksheetRow.eachCell((cell, columnNumber) => {
      cell.border = { bottom: { style: 'hair', color: { argb: 'FFE2E8F0' } } };
      if (index % 2 === 1) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      if ([7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, ...options.utilityColumns.map((_, i) => utilityStart + i)].includes(columnNumber)) cell.alignment = { horizontal: 'right', vertical: 'middle' };
    });
  }

  const totalRowNumber = firstDataRow + options.rows.length;
  const totalRow = sheet.getRow(totalRowNumber);
  totalRow.getCell(6).value = `合計（${options.rows.length}件）`;
  const totalAreaTsubo = options.rows.reduce((sum, row) => sum + (row.area == null ? 0 : Number((row.area * 0.3025).toFixed(2))), 0);
  const sumValues = new Map<number, number>([
    [7, options.rows.reduce((sum, row) => sum + (row.area ?? 0), 0)],
    [8, totalAreaTsubo],
    [9, options.rows.reduce((sum, row) => sum + row.rent, 0)],
    [11, options.rows.reduce((sum, row) => sum + row.commonCharge, 0)],
    [13, options.rows.reduce((sum, row) => sum + row.rentCommonTotal, 0)],
    [15, options.rows.reduce((sum, row) => sum + row.parkingAmount, 0)],
    [16, options.rows.reduce((sum, row) => sum + row.otherMonthlyAmount, 0)],
    [17, options.rows.reduce((sum, row) => sum + row.deposit, 0)],
    [18, options.rows.reduce((sum, row) => sum + row.securityDeposit, 0)],
    [19, options.rows.reduce((sum, row) => sum + row.keyMoney, 0)],
    [20, options.rows.reduce((sum, row) => sum + row.renewalFee, 0)],
  ]);
  const sumColumns = [...sumValues.keys()];
  for (const column of sumColumns) {
    const letter = sheet.getColumn(column).letter;
    totalRow.getCell(column).value = { formula: `SUM(${letter}${firstDataRow}:${letter}${totalRowNumber - 1})`, result: sumValues.get(column) ?? 0 };
  }
  const areaTsuboCell = sheet.getCell(totalRowNumber, 8).address;
  for (const column of [10, 12, 14]) {
    const letter = sheet.getColumn(column).letter;
    const amountColumn = sheet.getColumn(column - 1).letter;
    const amountTotal = sumValues.get(column - 1) ?? 0;
    totalRow.getCell(column).value = { formula: `IFERROR(ROUND(${amountColumn}${totalRowNumber}/${areaTsuboCell},0),0)`, result: totalAreaTsubo ? Math.round(amountTotal / totalAreaTsubo) : 0 };
  }
  totalRow.height = 24;
  totalRow.font = { name: 'Yu Gothic', size: 9, bold: true, color: { argb: 'FF0F172A' } };
  for (let column = 1; column <= totalColumns; column += 1) {
    const cell = totalRow.getCell(column);
    cell.border = { top: { style: 'thin', color: { argb: 'FF64748B' } } };
    cell.fill = column < utilityStart
      ? { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }
      : { type: 'pattern', pattern: 'none' };
  }

  // Utility columns begin at AA; keep them unfilled as requested, including headers and totals.
  for (let column = Math.max(27, utilityStart); column <= totalColumns; column += 1) {
    for (let rowNumber = 3; rowNumber <= totalRowNumber; rowNumber += 1) {
      const cell = sheet.getCell(rowNumber, column);
      cell.fill = { type: 'pattern', pattern: 'none' };
      if (rowNumber === 3 || rowNumber === 4) {
        cell.font = { ...cell.font, color: { argb: 'FF1F2937' } };
      }
    }
  }

  const widths = [12, 10, 10, 14, 11, 30, 12, 12, 15, 14, 15, 14, 18, 18, 16, 14, 15, 15, 12, 12, 12, 14, 24, 27, 14, 36];
  widths.forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
  options.utilityColumns.forEach((column, index) => { sheet.getColumn(utilityStart + index).width = Math.max(14, Math.min(24, column.label.length * 2 + 4)); });
  for (const columnNumber of [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]) {
    sheet.getColumn(columnNumber).numFmt = columnNumber === 7 || columnNumber === 8 ? '#,##0.00;[Red]-#,##0.00;–' : '#,##0;[Red]-#,##0;–';
  }
  sheet.autoFilter = { from: { row: 4, column: 1 }, to: { row: Math.max(4, totalRowNumber - 1), column: totalColumns } };
  sheet.pageSetup.printTitlesRow = '1:4';
  sheet.pageSetup.printArea = `A1:${lastColumn}${totalRowNumber}`;

  const bytes = await workbook.xlsx.writeBuffer();
  const blob = new Blob([bytes as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  const fileSafeProperty = options.propertyName.replace(/[\\/:*?"<>|]/g, '_');
  anchor.href = url;
  anchor.download = `賃貸借状況表_${fileSafeProperty}_${options.asOfDate}.xlsx`;
  anchor.click();
  URL.revokeObjectURL(url);
}
