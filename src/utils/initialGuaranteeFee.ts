export function initialGuaranteeFee(rentGross: number, parkingGross: number): number {
  if (!Number.isSafeInteger(rentGross) || !Number.isSafeInteger(parkingGross) || rentGross < 0 || parkingGross < 0) {
    throw new Error('税込賃料と駐車場料金は0円以上の整数で入力してください。');
  }
  return Math.round((rentGross + parkingGross) * 0.8);
}

export function linkedParkingGross(mainContractId: string, links: Array<{ lease_contract_id: string; main_lease_contract_id: string | null }>, units: Array<{ lease_contract_id: string; monthly_rent_amount: number | null; unit: { unit_type: string } | null }>): number {
  const linkedIds = new Set(links.filter((link) => link.main_lease_contract_id === mainContractId).map((link) => link.lease_contract_id));
  return Math.round(units.filter((row) => linkedIds.has(row.lease_contract_id) && row.unit?.unit_type === 'parking')
    .reduce((sum,row) => sum + Number(row.monthly_rent_amount ?? 0),0) * 1.1);
}
