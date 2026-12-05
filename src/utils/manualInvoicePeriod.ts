import { periodRange, periodText } from './billingDates.ts';

export const manualPeriodOptions = [
  { label: '', offset: null },
  { label: '前々月分', offset: -2 },
  { label: '前月分', offset: -1 },
  { label: '当月分', offset: 0 },
  { label: '翌月分', offset: 1 },
  { label: '翌々月分', offset: 2 },
] as const;

export function manualPeriodText(year: number, month: number, offset: number | null): string {
  if (offset === null) return '';
  const range = periodRange(year, month, {
    start_month_offset: offset, start_day_type: 'first',
    end_month_offset: offset, end_day_type: 'last',
  });
  return periodText(range.start, range.end);
}
