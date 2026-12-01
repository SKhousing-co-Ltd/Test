import type { SupabaseClient } from '@supabase/supabase-js';

export async function markGuaranteeInvoicesIssued(client: SupabaseClient, recordIds: string[], issuedAt: string) {
  for (const recordId of [...new Set(recordIds)]) {
    const { error } = await client.from('initial_guarantee_fee_management').update({ invoiced_at:issuedAt }).eq('invoice_record_id',recordId);
    if (error) throw new Error(`保証委託料管理表の請求済み更新に失敗しました: ${error.message}`);
  }
}

export async function clearGuaranteeInvoicesIssued(client: SupabaseClient, recordIds: string[]) {
  for (const recordId of [...new Set(recordIds)]) {
    const { error } = await client.from('initial_guarantee_fee_management').update({ invoiced_at:null }).eq('invoice_record_id',recordId);
    if (error) throw new Error(`保証委託料管理表の請求済み取消に失敗しました: ${error.message}`);
  }
}
