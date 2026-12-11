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
