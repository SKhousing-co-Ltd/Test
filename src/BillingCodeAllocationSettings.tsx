import { useEffect, useMemo, useState } from "react";
import { supabase } from "./lib/supabase";
import { Dialog } from "./components/Dialog";

type Code = {
  billing_code_id: string;
  tenant_id: string | null;
  issue_code: string;
  recipient_name: string;
  is_active: boolean;
  tenant: { tenant_name: string } | { tenant_name: string }[] | null;
};
type Item = {
  asset_billing_line_item_id: string;
  line_item_name: string;
  display_name: string;
};
type ContractUnit = {
  lease_contract_unit_id: string;
  lease_contract_id: string;
  unit: { unit_code: string; unit_name: string | null } | null;
  contract: { tenant_id: string; contract_status: string } | { tenant_id: string; contract_status: string }[] | null;
};
type Unit = { unit_code: string; unit_name: string | null; allocations: ContractUnit[] | null };
type SavedGroup = { billing_code_allocation_group_id: string; tenant_id: string | null; allocation_mode: 'contract' | 'line_item'; other_billing_code_id: string | null; tenant: { tenant_name: string } | { tenant_name: string }[] | null; members: { code: { issue_code: string } | null }[] | null };
const OTHER_TARGET = '__other__';
const firstOf = <T,>(value: T | T[] | null) => Array.isArray(value) ? value[0] ?? null : value;

export function BillingCodeAllocationSettings({
  propertyId,
  lineItems,
  canEdit,
}: {
  propertyId: string;
  lineItems: Item[];
  canEdit: boolean;
}) {
  const [codes, setCodes] = useState<Code[]>([]);
  const [units, setUnits] = useState<Unit[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [tenantId, setTenantId] = useState('');
  const [mode, setMode] = useState<"contract" | "line_item">("contract");
  const [assignments, setAssignments] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [savedGroups, setSavedGroups] = useState<SavedGroup[]>([]);
  const [editingGroupId, setEditingGroupId] = useState('');
  const [editorOpen, setEditorOpen] = useState(false);
  useEffect(() => {
    const load = async () => {
      if (!supabase || !propertyId) {
        setLoading(false);
        return;
      }
      setLoading(true);
      const [codeResult, unitResult, groupResult] = await Promise.all([
        supabase
          .from("billing_code")
          .select(
            "billing_code_id, tenant_id, issue_code, recipient_name, is_active, tenant:tenant_master(tenant_name)",
          )
          .eq("property_id", propertyId)
          .eq("is_active", true)
          .order("issue_code"),
        supabase
          .from("unit_master")
          .select(
            "unit_code, unit_name, allocations:lease_contract_unit(lease_contract_unit_id, lease_contract_id, contract:lease_contract(tenant_id, contract_status))",
          )
          .eq("property_id", propertyId)
          .eq("is_active", true),
        supabase.from('billing_code_allocation_group').select('billing_code_allocation_group_id, tenant_id, allocation_mode, other_billing_code_id, tenant:tenant_master(tenant_name), members:billing_code_allocation_group_member(code:billing_code(issue_code))').eq('asset_id', propertyId),
      ]);
      if (codeResult.error || unitResult.error)
        setNotice(
          `複数コードの候補を読み込めませんでした: ${codeResult.error?.message ?? unitResult.error?.message}`,
        );
      setCodes((codeResult.data ?? []) as Code[]);
      setUnits((unitResult.data ?? []) as unknown as Unit[]);
      setSavedGroups((groupResult.data ?? []) as unknown as SavedGroup[]);
      setLoading(false);
    };
    void load();
  }, [propertyId]);
  const tenantCodes = codes.filter((code) =>
    selected.includes(code.billing_code_id),
  );
  const codeGroups = new Map<string, Code[]>();
  for (const code of codes) if (code.tenant_id) codeGroups.set(code.tenant_id, [...(codeGroups.get(code.tenant_id) ?? []), code]);
  useEffect(() => { const group = codeGroups.get(tenantId) ?? []; setSelected(group.map((code) => code.billing_code_id)); }, [tenantId, codes]);
  const sameTenant =
    new Set(tenantCodes.map((code) => code.tenant_id).filter(Boolean)).size <=
    1;
  const selectedTenantId = tenantCodes[0]?.tenant_id ?? null;
  const targets =
    mode === "contract"
      ? units.flatMap((unit) => (unit.allocations ?? []).filter((allocation) => { const contract = firstOf(allocation.contract); return contract?.tenant_id === selectedTenantId && contract.contract_status === "active"; }).map((allocation) => ({ id: allocation.lease_contract_unit_id, label: `${unit.unit_name || unit.unit_code}（契約）` })))
      : [...lineItems.map((item) => ({
          id: item.asset_billing_line_item_id,
          label: item.line_item_name,
        })), { id: OTHER_TARGET, label: 'その他' }];
  const save = async () => {
    if (!supabase || selected.length < 2 || !sameTenant) return;
    setNotice("");
    if (editingGroupId) { const { error: deleteError } = await supabase.from('billing_code_allocation_group').delete().eq('billing_code_allocation_group_id', editingGroupId); if (deleteError) { setNotice(`設定を更新できませんでした: ${deleteError.message}`); return; } }
    const tenantId = tenantCodes[0]?.tenant_id ?? null;
    const { data: group, error } = await supabase
      .from("billing_code_allocation_group")
      .insert({
        asset_id: propertyId,
        tenant_id: tenantId,
        allocation_mode: mode,
        other_billing_code_id: mode === 'line_item' ? assignments[OTHER_TARGET] || null : null,
      })
      .select("billing_code_allocation_group_id")
      .single();
    if (error || !group) {
      setNotice(`設定を保存できませんでした: ${error?.message ?? ""}`);
      return;
    }
    const memberError = await supabase
      .from("billing_code_allocation_group_member")
      .insert(
        selected.map((billing_code_id) => ({
          billing_code_allocation_group_id:
            group.billing_code_allocation_group_id,
          billing_code_id,
        })),
      );
    if (memberError.error) {
      setNotice(
        `コードの紐づけを保存できませんでした: ${memberError.error.message}`,
      );
      return;
    }
    if (mode === "line_item") {
      const rows = targets
        .filter((target) => target.id !== OTHER_TARGET && assignments[target.id])
        .map((target) => ({
          billing_code_allocation_group_id:
            group.billing_code_allocation_group_id,
          asset_billing_line_item_id: target.id,
          billing_code_id: assignments[target.id],
          effective_from: new Date().toISOString().slice(0, 10),
        }));
      if (rows.length) {
        const result = await supabase
          .from("billing_code_line_item_allocation")
          .insert(rows);
        if (result.error) {
          setNotice(
            `明細項目の割当を保存できませんでした: ${result.error.message}`,
          );
          return;
        }
      }
    } else {
      const rows = targets
        .filter((target) => assignments[target.id])
        .map((target) => ({
          billing_code_allocation_group_id:
            group.billing_code_allocation_group_id,
          lease_contract_unit_id: target.id,
          billing_code_id: assignments[target.id],
          effective_from: new Date().toISOString().slice(0, 10),
        }));
      if (rows.length) {
        const result = await supabase
          .from("billing_code_contract_allocation")
          .insert(rows);
        if (result.error) {
          setNotice(
            `契約の割当を保存できませんでした: ${result.error.message}`,
          );
          return;
        }
      }
    }
    setNotice(editingGroupId ? "複数テナントコードの設定を更新しました。" : "複数テナントコードの設定を保存しました。");
    setSavedGroups((current) => [...current.filter((item) => item.billing_code_allocation_group_id !== editingGroupId), { billing_code_allocation_group_id: group.billing_code_allocation_group_id, tenant_id: tenantId, allocation_mode: mode, other_billing_code_id: mode === 'line_item' ? assignments[OTHER_TARGET] || null : null, tenant: tenantCodes[0]?.tenant ?? null, members: tenantCodes.map((code) => ({ code: { issue_code: code.issue_code } })) }]); setEditingGroupId(''); setEditorOpen(false);
  };
  const deleteGroup = async (id: string) => { if (!supabase) return; const { error } = await supabase.from('billing_code_allocation_group').delete().eq('billing_code_allocation_group_id', id); if (error) { setNotice(`設定を削除できませんでした: ${error.message}`); return; } setSavedGroups((current) => current.filter((group) => group.billing_code_allocation_group_id !== id)); if (editingGroupId === id) setEditingGroupId(''); };
  const multiCodeTenants = useMemo(() => [...codeGroups.entries()].filter(([, group]) => group.length > 1), [codes]);
  const savedGroupFor = (id: string) => savedGroups.find((group) => group.tenant_id === id);
  const editingGroup = multiCodeTenants.find(([id]) => id === tenantId);
  // 保存済みの設定を開くときは、登録済みの割り当てを読み込んで初期表示します。
  const loadAssignments = async (groupId: string, allocationMode: "contract" | "line_item") => {
    if (!supabase) return;
    const result = allocationMode === "contract"
      ? await supabase.from("billing_code_contract_allocation").select("lease_contract_unit_id, billing_code_id").eq("billing_code_allocation_group_id", groupId)
      : await supabase.from("billing_code_line_item_allocation").select("asset_billing_line_item_id, billing_code_id").eq("billing_code_allocation_group_id", groupId);
    if (result.error) { setNotice(`保存済みの割り当てを読み込めませんでした: ${result.error.message}`); return; }
    const rows = (result.data ?? []) as Array<Record<string, string | null>>;
    setAssignments((current) => ({ ...current, ...Object.fromEntries(rows.map((row) => [row[allocationMode === "contract" ? "lease_contract_unit_id" : "asset_billing_line_item_id"] ?? "", row.billing_code_id ?? ""]).filter(([target]) => target)) }));
  };
  const openEditor = (id: string) => {
    const saved = savedGroupFor(id);
    setTenantId(id); setMode(saved?.allocation_mode ?? "contract"); setEditingGroupId(saved?.billing_code_allocation_group_id ?? ""); setAssignments(saved?.other_billing_code_id ? { [OTHER_TARGET]: saved.other_billing_code_id } : {}); setNotice(""); setEditorOpen(true);
    if (saved) void loadAssignments(saved.billing_code_allocation_group_id, saved.allocation_mode);
  };
  const closeEditor = () => { setEditorOpen(false); setEditingGroupId(""); setTenantId(""); };
  const tenantLabel = (group: Code[]) => firstOf(group[0].tenant)?.tenant_name ?? group[0].recipient_name;

  return (
    <section className="property-billing-items">
      <div className="property-billing-items-heading">
        <h4>複数テナントコード</h4>
        <p>複数のコードが紐づいたテナントを一覧表示します。行を選ぶと、契約または明細項目ごとの割り当てを編集できます。</p>
      </div>
      {notice && <p className="property-billing-settings-notice">{notice}</p>}
      <div className="property-billing-settings-table-wrap">
        <table>
          <thead><tr><th>テナント名</th><th>テナントコード</th><th>請求の分け方</th><th /></tr></thead>
          <tbody>
            {loading ? <tr><td colSpan={4}>読み込み中…</td></tr> : multiCodeTenants.map(([id, group]) => {
              const saved = savedGroupFor(id);
              return <tr key={id} className="billing-settings-row" tabIndex={0} role="button" aria-label={`${tenantLabel(group)}の割り当てを編集`} onClick={() => openEditor(id)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openEditor(id); } }}>
                <td><strong>{tenantLabel(group)}</strong></td>
                <td>{group.map((code) => code.issue_code).join(" / ")}</td>
                <td>{saved ? saved.allocation_mode === "contract" ? "契約から分ける" : "明細項目ごとに分ける" : "未設定"}</td>
                <td>{saved && <button type="button" className="tenant-billing-delete" disabled={!canEdit} onClick={(event) => { event.stopPropagation(); void deleteGroup(saved.billing_code_allocation_group_id); }}>削除</button>}</td>
              </tr>;
            })}
            {!loading && !multiCodeTenants.length && <tr><td colSpan={4}>複数のコードが紐づいたテナントはありません。</td></tr>}
          </tbody>
        </table>
      </div>
      {editorOpen && editingGroup && <Dialog title={`${tenantLabel(editingGroup[1])}の請求コード割り当て`} onClose={closeEditor} className="billing-settings-dialog">
        <div className="billing-settings-dialog-body">
          <p className="billing-settings-dialog-codes">{editingGroup[1].map((code) => <span key={code.billing_code_id}><strong>{code.issue_code}</strong>{code.recipient_name}</span>)}</p>
          <h5>1. 請求の分け方</h5>
          <label><input type="radio" checked={mode === "contract"} onChange={() => setMode("contract")} /> 契約から分ける</label>
          <label><input type="radio" checked={mode === "line_item"} onChange={() => setMode("line_item")} /> 明細項目ごとに分ける</label>
          <h5>2. 割り当て</h5>
          {selected.length < 2 ? <p>このテナントには複数のテナントコードがありません。</p> : !sameTenant ? <p>同一テナントに紐づくコードだけを選択してください。</p> : <div className="allocation-targets">
            {targets.map((target) => <label key={target.id}>{target.label}<select value={assignments[target.id] ?? ""} onChange={(event) => setAssignments({ ...assignments, [target.id]: event.target.value })}><option value="">選択してください</option>{tenantCodes.map((code) => <option key={code.billing_code_id} value={code.billing_code_id}>{code.issue_code}</option>)}</select></label>)}
            {!targets.length && <p>選択したテナントに有効な契約がありません。</p>}
          </div>}
          <div className="billing-settings-dialog-actions">
            <button type="button" className="text-button" onClick={closeEditor}>取消</button>
            <button className="primary-button" disabled={!canEdit || selected.length < 2 || !sameTenant} onClick={() => void save()}>{editingGroupId ? "設定を更新" : "設定を保存"}</button>
          </div>
        </div>
      </Dialog>}
    </section>
  );
}
