export type PresidentApprovalStatusSources = {
  listFieldPresent: boolean;
  listStatus: string | null;
  detailFieldPresent: boolean;
  detailStatus: string | null;
  storedStatus: string | null;
  storedPayloadStatus: string | null;
};

export function resolvePresidentApprovalStatus(sources: PresidentApprovalStatusSources): string | null {
  if (sources.detailFieldPresent) return sources.detailStatus;
  if (sources.listFieldPresent) return sources.listStatus;
  return sources.listStatus ?? sources.detailStatus ?? sources.storedStatus ?? sources.storedPayloadStatus;
}
