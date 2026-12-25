export type PaymentObligation = { invoiceKey: string; tenantCode: string; billingMonth: string; amount: number };
export type PaymentReceipt = { id: string; tenantCode: string; paymentDate: string; amount: number };
export type CarryApproval = { tenantCode: string; billingMonth: string; amount: number };
export type PaymentBalance = { invoiceKey: string; unpaid: number; received: number; paidAt?: string };

const monthOf = (date: string) => date.slice(0, 7);

export function reconcilePayments(obligations: PaymentObligation[], receipts: PaymentReceipt[], approvals: CarryApproval[]): {
  balances: PaymentBalance[];
  surplusByTenant: Record<string, number>;
  unassigned: PaymentReceipt[];
} {
  const balances = new Map<string, PaymentBalance>(obligations.map((invoice) => [invoice.invoiceKey, { invoiceKey: invoice.invoiceKey, unpaid: invoice.amount, received: 0 }]));
  const knownTenants = new Set(obligations.map((invoice) => invoice.tenantCode));
  const unassigned = receipts.filter((receipt) => !receipt.tenantCode || !knownTenants.has(receipt.tenantCode));
  const surplusByTenant: Record<string, number> = {};
  for (const tenantCode of knownTenants) {
    const invoices = obligations.filter((invoice) => invoice.tenantCode === tenantCode).sort((a, b) => a.billingMonth.localeCompare(b.billingMonth));
    const tenantReceipts = receipts.filter((receipt) => receipt.tenantCode === tenantCode).sort((a, b) => a.paymentDate.localeCompare(b.paymentDate));
    const tenantApprovals = approvals.filter((approval) => approval.tenantCode === tenantCode);
    const months = [...new Set([...invoices.map((invoice) => monthOf(invoice.billingMonth)), ...tenantReceipts.map((receipt) => monthOf(receipt.paymentDate)), ...tenantApprovals.map((approval) => monthOf(approval.billingMonth))])].sort();
    let surplus = 0;
    const allocate = (value: number, month: string, paymentDate?: string) => {
      let remaining = value;
      for (const invoice of invoices) {
        if (monthOf(invoice.billingMonth) > month || remaining <= 0) continue;
        const balance = balances.get(invoice.invoiceKey)!;
        const applied = Math.min(balance.unpaid, remaining);
        balance.unpaid -= applied;
        balance.received += applied;
        if (applied > 0 && balance.unpaid === 0 && paymentDate) balance.paidAt = paymentDate;
        remaining -= applied;
      }
      return remaining;
    };
    for (const month of months) {
      const approved = tenantApprovals.filter((item) => monthOf(item.billingMonth) === month).reduce((sum, item) => sum + item.amount, 0);
      if (approved < 0 || approved > surplus) throw new Error(`${tenantCode}の${month}への過入金充当額が繰越残高を超えています。`);
      surplus -= approved;
      surplus += allocate(approved, month);
      for (const receipt of tenantReceipts.filter((item) => monthOf(item.paymentDate) === month)) surplus += allocate(receipt.amount, month, receipt.paymentDate);
    }
    surplusByTenant[tenantCode] = surplus;
  }
  return { balances: [...balances.values()], surplusByTenant, unassigned };
}
