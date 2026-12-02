import type { InvoiceRow } from './invoiceSheet.ts';

const headerColumns = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

// 請求書の見出しは先頭行だけに保持されるため、明細の移動後も先頭へ移す。
function replaceInvoiceLines(rows: InvoiceRow[], invoiceKey: string, ordered: InvoiceRow[]): InvoiceRow[] {
  const original = rows.filter((row) => row.invoiceKey === invoiceKey);
  if (original.length !== ordered.length || !original.length) return rows;
  const header = original[0].values;
  const updated = ordered.map((row, index) => {
    const values = [...row.values];
    for (const column of headerColumns) values[column] = index === 0 ? header[column] : '';
    return { ...row, values };
  });
  let index = 0;
  return rows.map((row) => row.invoiceKey === invoiceKey ? updated[index++] : row);
}

export function moveInvoiceLineBefore(rows: InvoiceRow[], sourceId: string, targetId: string, after: boolean): InvoiceRow[] {
  const source = rows.find((row) => row.id === sourceId);
  const target = rows.find((row) => row.id === targetId);
  if (!source || !target || source.invoiceKey !== target.invoiceKey || sourceId === targetId) return rows;
  const lines = rows.filter((row) => row.invoiceKey === source.invoiceKey);
  const from = lines.findIndex((row) => row.id === sourceId);
  lines.splice(from, 1);
  const targetIndex = lines.findIndex((row) => row.id === targetId);
  lines.splice(targetIndex + Number(after), 0, source);
  return replaceInvoiceLines(rows, source.invoiceKey, lines);
}

const lineIdentity = (row: InvoiceRow) => row.recurring
  ? `recurring:${row.recurring.id}`
  : `${row.chargeType}\u0000${row.values[11]}\u0000${row.sourceAssetId ?? ''}\u0000${row.annualBilling?.role ?? ''}`;
const sourceLineId = (row: InvoiceRow) => row.id.slice(row.invoiceKey.length + 1).replace(/^\d+:/, '');

// 前月の同一請求書の並びを使う。新しく増えた明細は末尾に残す。
export function inheritInvoiceLineOrder(rows: InvoiceRow[], previous: InvoiceRow[]): InvoiceRow[] {
  let result = rows;
  const previousByInvoice = new Map<string, InvoiceRow[]>();
  for (const row of previous) previousByInvoice.set(row.invoiceKey, [...(previousByInvoice.get(row.invoiceKey) ?? []), row]);
  for (const [invoiceKey, prior] of previousByInvoice) {
    const current = result.filter((row) => row.invoiceKey === invoiceKey);
    if (current.length < 2) continue;
    const remaining = [...current];
    const ordered: InvoiceRow[] = [];
    for (const old of prior) {
      const exactIndex = remaining.findIndex((row) => lineIdentity(row) === lineIdentity(old) && sourceLineId(row) === sourceLineId(old));
      const index = exactIndex >= 0 ? exactIndex : remaining.findIndex((row) => lineIdentity(row) === lineIdentity(old));
      if (index >= 0) ordered.push(...remaining.splice(index, 1));
    }
    result = replaceInvoiceLines(result, invoiceKey, [...ordered, ...remaining]);
  }
  return result;
}
