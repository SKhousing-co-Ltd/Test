export type VendingFeeTarget = { vending_machine_id: string; company_name: string; expected_amount: number };
export type VendingReceipt = { source_row: number; payment_date: string; amount: number; description: string };
export type VendingMatch = { receipt: VendingReceipt | null; status: '一致' | '金額相違' | '候補なし' | '候補複数' };

const normalize = (value: string) => value.normalize('NFKC').replace(/株式会社|有限会社|\(株\)|\(有\)|[\s　・]/g, '').toLowerCase();

export function matchVendingPayments(targets: VendingFeeTarget[], receipts: VendingReceipt[]): Map<string, VendingMatch> {
  const result = new Map<string, VendingMatch>();
  const used = new Set<number>();
  for (const target of targets) {
    const name = normalize(target.company_name);
    const byName = receipts.filter((receipt) => name.length >= 2 && normalize(receipt.description).includes(name) && !used.has(receipt.source_row));
    const byAmount = receipts.filter((receipt) => receipt.amount === target.expected_amount && !used.has(receipt.source_row));
    const exact = byName.filter((receipt) => receipt.amount === target.expected_amount);
    const candidates = exact.length ? exact : byName.length ? byName : byAmount;
    if (candidates.length !== 1) { result.set(target.vending_machine_id, { receipt: null, status: candidates.length ? '候補複数' : '候補なし' }); continue; }
    const receipt = candidates[0];
    const status = receipt.amount === target.expected_amount ? '一致' : '金額相違';
    result.set(target.vending_machine_id, { receipt, status });
    used.add(receipt.source_row);
  }
  return result;
}
