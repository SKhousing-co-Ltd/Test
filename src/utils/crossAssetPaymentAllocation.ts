export type AssetPayment<T extends { id: string; paymentDate: string; tenantCode: string; amount: number }> = T & { assetId: string };
export type CrossAssetClaim = { sourceAssetId: string; sourceCode: string; amount: number };

// 主契約ビルの入金から従契約ビルの当月請求額を先に充当し、残額を主契約ビルへ残す。
export function allocateCrossAssetReceipts<T extends { id: string; paymentDate: string; tenantCode: string; amount: number }>(
  payments: AssetPayment<T>[],
  claimsByAssetMonth: Map<string, Map<string, CrossAssetClaim[]>>,
  displayedAssetId: string,
): T[] {
  const result: T[] = [];
  for (const payment of payments) {
    const claims = claimsByAssetMonth.get(`${payment.assetId}:${payment.paymentDate.slice(0, 7)}`)?.get(payment.tenantCode) ?? [];
    let remaining = payment.amount;
    for (const claim of claims) {
      const applied = Math.min(remaining, claim.amount);
      claim.amount -= applied;
      remaining -= applied;
      if (applied && claim.sourceAssetId === displayedAssetId) result.push({ ...payment, id: `${payment.id}:${claim.sourceAssetId}`, tenantCode: claim.sourceCode, amount: applied });
    }
    if (payment.assetId === displayedAssetId && remaining) result.push({ ...payment, amount: remaining });
  }
  return result;
}
