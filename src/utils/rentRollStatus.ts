export type RentRollEndInfo = {
  actualEndDate: string | null;
  leaseEndDate: string | null;
  contractEndDate: string | null;
  leaseTermType: string | null;
  terminationNote: boolean;
  pendingTerminationDate: string | null;
};

export function classifyRentRollEnd(info: RentRollEndInfo, asOfDate: string) {
  const future = (date: string | null) => date && date > asOfDate ? date : null;
  const pendingDate = info.pendingTerminationDate;
  // 実終了日は基準日当日まで有効。区画の旧終了日より優先して表示する。
  const actualEndDate = info.actualEndDate && info.actualEndDate >= asOfDate ? info.actualEndDate : null;
  const fixedTermEndDate = info.leaseTermType === 'fixed_term' ? future(info.contractEndDate) : null;
  const unitEndDate = future(info.leaseEndDate);
  const effectiveTerminationDate = pendingDate && actualEndDate
    ? (pendingDate < actualEndDate ? pendingDate : actualEndDate)
    : pendingDate || actualEndDate;
  return {
    scheduled: Boolean(pendingDate || actualEndDate || info.terminationNote),
    inProgress: Boolean(pendingDate),
    terminationDate: effectiveTerminationDate,
    fixedTermEndDate,
    unitEndDate: unitEndDate && unitEndDate !== fixedTermEndDate && (!effectiveTerminationDate || unitEndDate < effectiveTerminationDate) ? unitEndDate : null,
  };
}
