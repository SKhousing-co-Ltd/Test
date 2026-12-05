export type BillingProperty = { asset_id: string; asset_name: string; short_name: string | null };
export type BillingPeriod = { fiscalYear: number; month: number };

export function fiscalYearOf(date: Date) {
  return date.getFullYear() - (date.getMonth() < 3 ? 1 : 0);
}

export function moveBillingPeriod(period: BillingPeriod, delta: number): BillingPeriod {
  const date = new Date(period.fiscalYear + (period.month <= 3 ? 1 : 0), period.month - 1 + delta, 1);
  return { fiscalYear: fiscalYearOf(date), month: date.getMonth() + 1 };
}

export function TenantBillingControls({ properties, propertyId, onPropertyChange, period, onPeriodChange }: {
  properties: BillingProperty[];
  propertyId: string;
  onPropertyChange: (propertyId: string) => void;
  period: BillingPeriod;
  onPeriodChange: (period: BillingPeriod) => void;
}) {
  const calendarYear = period.fiscalYear + (period.month <= 3 ? 1 : 0);
  return <section className="tenant-billing-controls" aria-label="請求対象の選択">
    <label className="tenant-billing-property"><span>物件</span><select value={propertyId} onChange={(event) => onPropertyChange(event.target.value)}><option value="">物件を選択</option>{properties.map((property) => <option key={property.asset_id} value={property.asset_id}>{property.short_name || property.asset_name}</option>)}</select></label>
    <div className="tenant-billing-month"><span>年月</span><div><button type="button" aria-label="前月" onClick={() => onPeriodChange(moveBillingPeriod(period, -1))}>‹</button><strong>{calendarYear}年{period.month}月</strong><button type="button" aria-label="翌月" onClick={() => onPeriodChange(moveBillingPeriod(period, 1))}>›</button></div></div>
  </section>;
}
