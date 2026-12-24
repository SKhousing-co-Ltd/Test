export type PresidentApprovalStatusSources = {
  listFieldPresent: boolean;
  listStatus: string | null;
  detailFieldPresent: boolean;
  detailStatus: string | null;
  storedStatus: string | null;
  storedPayloadFieldPresent: boolean;
  storedPayloadStatus: string | null;
};

export function resolvePresidentApprovalStatus(sources: PresidentApprovalStatusSources): string | null {
  if (sources.detailFieldPresent) return sources.detailStatus;
  if (sources.listFieldPresent) return sources.listStatus;
  if (sources.storedPayloadFieldPresent) return sources.storedPayloadStatus;
  return sources.listStatus ?? sources.detailStatus ?? sources.storedStatus ?? sources.storedPayloadStatus;
}

export function isCancelledApprovalStatus(status: string | null): boolean {
  return !!status && /(?:\u53d6\u6d88|\u53d6\u4e0b)/u.test(status);
}
