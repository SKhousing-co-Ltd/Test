import type { ReactNode } from 'react';

export function InvoiceCreationHeader({ modeButtons, dueDates, actions }: { modeButtons: ReactNode; dueDates: ReactNode; actions: ReactNode }) {
  return <header className="invoice-creation-heading">
    <div className="invoice-heading-title"><h3>請求書作成</h3>{modeButtons}</div>
    <div className="invoice-date-panel"><section><h4>入金期限</h4>{dueDates}</section></div>
    <div className="invoice-creation-actions">{actions}</div>
  </header>;
}
