import { isNonBusinessDay } from './billingDates.ts';

const iso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

export function adjustedInvoiceIssueDate(year: number, month: number, day = 1, monthOffset: -1 | 0 = 0): string {
  if (!Number.isInteger(day) || day < 1 || day > 31) throw new Error('請求書発行日を確認してください。');
  const targetMonth = new Date(year, month - 1 + monthOffset, 1);
  const original = new Date(targetMonth.getFullYear(), targetMonth.getMonth(), Math.min(day, new Date(targetMonth.getFullYear(), targetMonth.getMonth() + 1, 0).getDate()));
  if (!isNonBusinessDay(original)) return iso(original);
  const previous = new Date(original);
  while (isNonBusinessDay(previous)) previous.setDate(previous.getDate() - 1);
  if (previous.getMonth() === original.getMonth()) return iso(previous);
  const next = new Date(original);
  while (isNonBusinessDay(next)) next.setDate(next.getDate() + 1);
  return iso(next);
}

export function checkedInvoiceIssueDate(value: string, year: number, month: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const requested = match ? new Date(Number(match[1]), Number(match[2]) - 1, 1) : null;
  const current = new Date(year, month - 1, 1);
  const previous = new Date(year, month - 2, 1);
  if (!match || !requested || (requested.getTime() !== current.getTime() && requested.getTime() !== previous.getTime())) throw new Error('請求書発行予定日は前月または当月の日付を入力してください。');
  const day = Number(match[3]);
  if (day < 1 || day > new Date(requested.getFullYear(), requested.getMonth() + 1, 0).getDate()) throw new Error('請求書発行予定日を確認してください。');
  return adjustedInvoiceIssueDate(year, month, day, requested.getTime() === previous.getTime() ? -1 : 0);
}
