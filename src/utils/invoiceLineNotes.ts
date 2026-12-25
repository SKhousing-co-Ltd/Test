import type { InvoiceRow, InvoiceSheet } from './invoiceSheet.ts';

// 保存済みの明細備考を同じ明細へ引き継ぐ。明示的に当月限りにした備考は翌月へ渡さない。
export function inheritInvoiceLineNotes(sheet: InvoiceSheet, previous: InvoiceSheet | null, sameMonth = false): InvoiceSheet {
  if (!previous) return sheet;
  const notes = new Map<string, Array<{ text: string; repeat: boolean | undefined }>>();
  for (const row of previous.rows) {
    const note = row.values[20]?.replace(/(?:^|\s)※\d{4}\/\d{1,2}\/\d{1,2}～賃料改定/g, '').trim();
    if (!note || (!sameMonth && row.lineNoteRepeat === false)) continue;
    const key = `${row.tenantId}\u0000${row.chargeType}\u0000${row.values[11]}`;
    notes.set(key, [...(notes.get(key) ?? []), { text: note, repeat: row.lineNoteRepeat }]);
  }
  const used = new Map<string, number>();
  const rows: InvoiceRow[] = sheet.rows.map((row) => {
    const key = `${row.tenantId}\u0000${row.chargeType}\u0000${row.values[11]}`;
    const index = used.get(key) ?? 0;
    const inherited = notes.get(key)?.[index];
    if (!inherited) return row;
    used.set(key, index + 1);
    const configured = row.values[20]?.trim() ?? '';
    // 検針の分割行に設定された階数は検針契約から再生成される。確定を解除して
    // 紐付け先を変えた場合、保存済みの旧階数を手入力備考として追加しない。
    if (row.id.includes(':meter') && /^(?:(?:B?\d+|地下\d+)階?\s*)+$/.test(inherited.text))
      return row;
    if (configured && (inherited.text === configured || inherited.text.startsWith(`${configured} `)))
      return { ...row, lineNoteRepeat: inherited.repeat };
    const values = [...row.values];
    values[20] = configured ? `${configured} ${inherited.text}` : inherited.text;
    return { ...row, values, lineNoteRepeat: inherited.repeat };
  });
  return { ...sheet, rows };
}
