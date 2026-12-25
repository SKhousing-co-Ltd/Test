import type { TenantConfig } from './meterReading.ts';

export type SplitUnitOption = { label: string; memberUnitIds: string[]; billingUnitId: string | null };

export function splitAssignmentProblems(tenant: TenantConfig, options: SplitUnitOption[]): string[] {
  if (!tenant.splitEnabled) return [];
  return options.flatMap((option) => {
    const assignments = tenant.rows.filter((row) => option.billingUnitId
      ? (row.billingUnitIds ?? []).includes(option.billingUnitId)
      : option.memberUnitIds.length > 0 && option.memberUnitIds.every((id) => row.unitIds.includes(id))).length;
    if (assignments === 0) return [`${option.label}が未選択`];
    if (assignments > 1) return [`${option.label}が複数行で選択されています`];
    return [];
  });
}
