import { recalcInvoices, type InvoiceSheet, type SpotInvoice } from './invoiceSheet.ts';
import { reissuePrefix } from './invoiceIssuance.ts';

export const monthStart = (year: number, month: number) => `${year}-${String(month).padStart(2, '0')}-01`;

export function spotInvoicesForMonth(sheets: InvoiceSheet[], postingMonth: string): SpotInvoice[] {
  return sheets.flatMap((sheet) => sheet.spotInvoices ?? []).filter((spot) => spot.state === 'issued' && spot.postingMonth === postingMonth);
}

export function visibleSpotInvoices(spots: SpotInvoice[], sourceMonthBySpotId: Record<string, string>, issueMonth: string, lastFinalizedMonth: string): SpotInvoice[] {
  return spots.filter((spot) => {
    if (spot.state === 'issued' || spot.state === 'reissuing') return spot.postingMonth === issueMonth;
    const originMonth = sourceMonthBySpotId[spot.id];
    const garage = spot.rows.some((row) => Boolean(row.garageCertificateRecordId));
    return garage
      ? Boolean(originMonth && issueMonth >= originMonth && (!lastFinalizedMonth || issueMonth > lastFinalizedMonth))
      : originMonth === issueMonth;
  });
}

export type GarageOtherBillingCode = { issue_code: string; invoice_display_name: string | null; recipient_name: string; invoice_subject: string | null };

export function applyGarageOtherBillingCode(spot: SpotInvoice, code: GarageOtherBillingCode | undefined): SpotInvoice {
  if (!code || spot.state === 'issued' || !spot.rows[0]?.garageCertificateRecordId) return spot;
  const first = spot.rows[0];
  const displayName = code.invoice_display_name || code.recipient_name || first.values[2];
  const subject = code.invoice_subject || (first.values[1] === code.issue_code ? first.values[3] : '');
  if (first.values[1] === code.issue_code && first.values[2] === displayName && first.values[3] === subject) return spot;
  return { ...spot, rows: spot.rows.map((row, index) => index === 0 ? {
    ...row, values: row.values.map((value, column) => column === 1 ? code.issue_code : column === 2 ? displayName : column === 3 ? subject : value),
  } : row) };
}

export function changeSpotPostingMonth(spot: SpotInvoice, postingMonth: string): SpotInvoice {
  return { ...spot, postingMonth };
}

export function beginSpotReissue(spot: SpotInvoice): SpotInvoice {
  if (spot.state !== 'issued') return spot;
  return {
    ...spot, state: 'reissuing',
    rows: spot.rows.map((row, index) => index === 0 ? {
      ...row, values: row.values.map((cell, column) => column === 3 && !cell.startsWith(reissuePrefix) ? `${reissuePrefix}${cell}` : cell),
    } : row),
  };
}

export function issueSpot(spot: SpotInvoice, issuedAt: string): SpotInvoice {
  return { ...spot, state: 'issued', issuedAt, rows: recalcInvoices(spot.rows) };
}

export function selectedSpotRows(spot: SpotInvoice, selectedRowIds: Set<string>): { selected: SpotInvoice | null; remaining: SpotInvoice | null } {
  const chosen = spot.rows.filter((row) => selectedRowIds.has(row.id));
  if (!chosen.length) return { selected: null, remaining: spot };
  const other = spot.rows.filter((row) => !selectedRowIds.has(row.id));
  const header = spot.rows[0]?.values ?? [];
  const withHeader = (rows: typeof spot.rows) => recalcInvoices(rows.map((row, index) => index === 0 ? { ...row, values: row.values.map((value, column) => column <= 4 || column === 9 ? header[column] ?? value : value) } : row));
  return {
    selected: { ...spot, rows: withHeader(chosen) },
    remaining: other.length ? { ...spot, rows: withHeader(other) } : null,
  };
}
