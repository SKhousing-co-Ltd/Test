import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useLocation } from "react-router-dom";
import { supabase } from "./lib/supabase";
import "./ContractAdminPage.css";

type Draft = Record<string, string>;
type Property = { asset_id: string; asset_name: string };
type UnitOption = {
  unit_id: string;
  property_id: string;
  unit_code: string;
  unit_name: string | null;
  floor_label: string | null;
  unit_type: string;
  rentable_area_sqm: number | null;
  parking_type?: string;
  parking_facility_name?: string;
  parking_space_number?: string;
};
const unitCollator = new Intl.Collator("ja-JP", { numeric: true, sensitivity: "base" });
const floorOrder = (label: string | null) => {
  const normalized = (label ?? "").normalize("NFKC").trim().toUpperCase();
  const basement = normalized.match(/^B(\d+)/);
  if (basement) return -Number(basement[1]);
  const numeric = normalized.match(/-?\d+(?:\.\d+)?/);
  if (numeric) return Number(numeric[0]);
  if (normalized.includes("PH") || normalized.includes("屋上")) return 10000;
  return 5000;
};
const unitTypesByContract: Record<string, string[]> = {
  lease: ["office", "retail", "residential"],
  ordinary_lease: ["office", "retail", "residential"],
  fixed_term_lease: ["office", "retail", "residential"],
  fixed_term_building_lease: ["office", "retail", "residential"],
  parking: ["parking"], bicycle_parking: ["bicycle_parking"],
  warehouse: ["warehouse", "storage"], signage: ["signage"],
  antenna: ["antenna"], other: ["other", "equipment"],
};
const parkingFacilityDisplayType = (code: string, masterType?: string) => {
  const normalized = code.normalize("NFKC").toUpperCase().replace(/[\s　_-]/g, "");
  if (normalized.startsWith("MACHINE")) return "機械式駐車場";
  if (normalized === "FLAT") return "平面駐車場";
  return masterType || "駐車場";
};
type Contract = {
  lease_contract_id: string;
  contract_status: string;
  contract_type: string | null;
  lease_term_type: "ordinary" | "fixed_term" | null;
  contract_start_date: string | null;
  contract_end_date: string | null;
  contract_content_reviewed_at?: string | null;
  contract_document_completed_at?: string | null;
  btob_registered_at?: string | null;
  tenant: { tenant_name: string } | null;
  contract_units: Array<{
    lease_contract_unit_id: string;
    unit_id: string;
    row_version: number;
    lease_start_date: string | null;
    lease_end_date: string | null;
    monthly_rent_amount: number | null;
    monthly_common_charge_amount: number | null;
    deposit_amount: number | null;
    unit: {
      property_id: string;
      unit_code: string;
      unit_name: string | null;
      floor_label: string | null;
      unit_type: string;
    } | null;
    terms: Array<{
      lease_contract_unit_term_id: string;
      lease_contract_amendment_id: string | null;
      effective_from: string;
      effective_to: string | null;
      monthly_rent_amount: number | null;
      monthly_common_charge_amount: number | null;
    }> | null;
  }> | null;
};
type RentChange = { action: 'upsert' | 'remove'; effective_from: string; monthly_rent_amount?: number; monthly_common_charge_amount?: number | null };
const todayInJapan = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
const contractPeriodGroup = (contract: Contract) => {
  const today = todayInJapan();
  if (contract.contract_status === "terminated" || contract.contract_status === "expired"
    || Boolean(contract.contract_end_date && contract.contract_end_date < today)) return "ended" as const;
  if (contract.contract_status === "active"
    && (!contract.contract_start_date || contract.contract_start_date <= today)
    && (!contract.contract_end_date || contract.contract_end_date >= today)) return "current" as const;
  return "other" as const;
};
type Workflow = {
  id: string;
  title: string;
  kind: string;
  record: {
    app_id: string;
    data_id: string;
    ringi_number: string | null;
  } | null;
};
const initial: Draft = {
  property_id: "",
  unit_id: "",
  tenant_name: "",
  unit_code: "",
  unit_name: "",
  unit_type: "other",
  contract_type: "lease",
  lease_term_type: "ordinary",
  contract_status: "draft",
  contract_start_date: "",
  contract_end_date: "",
  monthly_rent_amount: "",
  monthly_common_charge_amount: "",
  deposit_amount: "",
  notes: "",
};
const appsuiteRecordUrl = (appId: string, dataId: string) =>
  `https://sk-housing.dn-cloud.com/cgi-bin/dneo/appsuite.cgi?cmd=cdbbrowse&app_id=${appId}#view_id=2&id=${dataId}`;
const openAppsuiteRecord = (
  event: React.MouseEvent<HTMLAnchorElement>,
  url: string,
) => {
  event.preventDefault();
  const popup = window.open(
    url,
    "desknets-workflow",
    "popup,width=1280,height=900,resizable=yes,scrollbars=yes",
  );
  if (!popup) window.open(url, "_blank", "noopener,noreferrer");
};
const one = (value: unknown) =>
  Array.isArray(value) ? (value[0] ?? null) : value;
const contractTypeLabels: Record<string, string> = {
  antenna: "アンテナ",
  bicycle_parking: "駐輪場",
  fixed_term_building_lease: "定期借家",
  fixed_term_lease: "定期借家",
  lease: "通常契約",
  ordinary_lease: "普通賃貸借",
  other: "その他",
  parking: "駐車場",
  signage: "看板",
  warehouse: "倉庫",
};
const contractUnitLabels = (units: Contract["contract_units"]) => {
  const labels = (units ?? [])
    .map(({ unit }) => {
      if (!unit) return "";
      const name = unit.unit_name?.trim();
      if (unit.unit_type === "parking" || unit.unit_type === "bicycle_parking") {
        const slot = name?.match(/(?:駐車枠|枠)\s*(.+)/)?.[1]?.trim();
        return slot ? `枠${slot}` : name || unit.unit_code;
      }
      const place = [unit.floor_label?.trim(), name || unit.unit_code]
        .filter(Boolean)
        .join(" ");
      return name && name !== unit.unit_code ? `${place} (${unit.unit_code})` : place;
    })
    .filter(Boolean);
  const uniqueLabels = [...new Set(labels)];
  if (!uniqueLabels.length) return "区画未設定";
  const shown = uniqueLabels.slice(0, 3).join("、");
  const remaining = uniqueLabels.length - 3;
  return remaining > 0 ? `${shown}、他${remaining}区画` : shown;
};

export function ContractAdminPage({ selectedPropertyId, onPropertyChange }: { selectedPropertyId?: string; onPropertyChange?: (id: string) => void } = {}) {
  const location = useLocation();
  const [properties, setProperties] = useState<Property[]>([]);
  const [units, setUnits] = useState<UnitOption[]>([]);
  const [contracts, setContracts] = useState<Contract[]>([]);
  const [contractSearch, setContractSearch] = useState("");
  const [contractMenuOpen, setContractMenuOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(initial);
  const [selectedId, setSelectedId] = useState("");
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [rentEffectiveFrom, setRentEffectiveFrom] = useState("");
  const [rentAmount, setRentAmount] = useState("");
  const [commonChargeAmount, setCommonChargeAmount] = useState("");
  const [rentReason, setRentReason] = useState("");
  const [rentCancelDate, setRentCancelDate] = useState("");
  const [rentSaving, setRentSaving] = useState(false);
  const filteredContracts = useMemo(() => {
    const query = contractSearch.normalize("NFKC").trim().toLocaleLowerCase("ja-JP");
    if (!query) return contracts;
    return contracts.filter((contract) => {
      const values = [
        contract.lease_contract_id,
        contract.tenant?.tenant_name,
        contract.contract_type,
        contractTypeLabels[contract.contract_type ?? ""],
        contract.lease_term_type,
        contract.contract_status,
        contract.contract_start_date,
        contract.contract_end_date,
        ...((contract.contract_units ?? []).flatMap(({ unit }) => [
          unit?.unit_code,
          unit?.unit_name,
          unit?.floor_label,
          unit?.unit_type,
        ])),
      ];
      return values.some((value) => value?.normalize("NFKC").toLocaleLowerCase("ja-JP").includes(query));
    });
  }, [contracts, contractSearch]);
  const visibleContracts = useMemo(() => {
    if (!selectedId || filteredContracts.some((contract) => contract.lease_contract_id === selectedId)) return filteredContracts;
    const selected = contracts.find((contract) => contract.lease_contract_id === selectedId);
    return selected ? [selected, ...filteredContracts] : filteredContracts;
  }, [contracts, filteredContracts, selectedId]);
  const setBtoB = async (registered: boolean) => {
    if (!supabase || !selectedId) return;
    setBusy(true);
    const result = await supabase.rpc("set_contract_btob_registration", {
      p_lease_contract_id: selectedId,
      p_registered: registered,
    });
    if (result.error) setError(result.error.message);
    else
      setMessage(
        registered
          ? "BtoB登録済みにしました。"
          : "BtoB登録を未登録へ戻しました。",
      );
    await loadContracts(draft.property_id);
    setBusy(false);
  };
  const complete = async (rpc: string, message: string) => {
    if (!supabase || !selectedId) return;
    setBusy(true);
    const result = await supabase.rpc(rpc, { p_lease_contract_id: selectedId });
    if (result.error) setError(result.error.message);
    else setMessage(message);
    await loadContracts(draft.property_id);
    setBusy(false);
  };
  const requestChange = async () => {
    if (!supabase || !selectedId) return;
    const summary = window.prompt("修正内容・理由を入力してください。");
    if (!summary?.trim()) return;
    setBusy(true);
    const result = await supabase.rpc("request_contract_workflow_change", {
      p_lease_contract_id: selectedId,
      p_title: "契約業務フローの修正依頼",
      p_summary: summary.trim(),
      p_proposed_payload: { summary: summary.trim() },
    });
    if (result.error) setError(result.error.message);
    else setMessage("修正依頼を登録しました。");
    setBusy(false);
  };
  const update = (key: string, value: string) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const loadContracts = async (propertyId: string) => {
    if (!supabase || !propertyId) return setContracts([]);
    const result = await supabase
      .from("lease_contract")
      .select(
        "lease_contract_id, contract_status, contract_type, lease_term_type, contract_start_date, contract_end_date, contract_content_reviewed_at, contract_document_completed_at, btob_registered_at, tenant:tenant_master(tenant_name), contract_units:lease_contract_unit!inner(lease_contract_unit_id, unit_id, row_version, lease_start_date, lease_end_date, monthly_rent_amount, monthly_common_charge_amount, deposit_amount, terms:lease_contract_unit_term(lease_contract_unit_term_id, lease_contract_amendment_id, effective_from, effective_to, monthly_rent_amount, monthly_common_charge_amount), unit:unit_master!inner(property_id, unit_code, unit_name, floor_label, unit_type))",
      )
      .eq("contract_units.unit.property_id", propertyId)
      .order("updated_at", { ascending: false });
    if (result.error) setError(result.error.message);
    else setContracts((result.data ?? []) as unknown as Contract[]);
  };
  useEffect(() => {
    void supabase
      ?.from("asset_master")
      .select("asset_id, asset_name")
      .eq("is_rent_roll_visible", true)
      .order("asset_code")
      .then(({ data }) => {
        const list = (data ?? []) as Property[];
        setProperties(list);
        if (list[0]) {
          const initialPropertyId = selectedPropertyId !== undefined ? selectedPropertyId : list[0].asset_id;
          setDraft((d) => ({
            ...d,
            property_id: d.property_id || initialPropertyId,
          }));
        }
      });
  }, []);
  useEffect(() => {
    if (selectedPropertyId !== undefined && selectedPropertyId !== draft.property_id) {
      setSelectedId("");
      setDraft({ ...initial, property_id: selectedPropertyId });
    }
  }, [selectedPropertyId]);
  useEffect(() => {
    void loadContracts(draft.property_id);
    setSelectedId("");
  }, [draft.property_id]);
  useEffect(() => {
    const client = supabase;
    if (!client || !draft.property_id) {
      setUnits([]);
      return;
    }
    void client
      .from("unit_master")
      .select("unit_id, property_id, unit_code, unit_name, floor_label, unit_type, rentable_area_sqm")
      .eq("property_id", draft.property_id)
      .order("unit_code")
      .then(async ({ data, error: unitsError }) => {
        if (unitsError) setError(unitsError.message);
        else {
          const options = (data ?? []) as UnitOption[];
          const parkingIds = options.filter((unit) => unit.unit_type === "parking").map((unit) => unit.unit_id);
          if (parkingIds.length) {
            const facilities = await client.from("parking_space_master")
              .select("unit_id, space_number, facility:parking_facility_master(facility_code, facility_name, parking_type:parking_type_master(parking_type_name))")
              .in("unit_id", parkingIds);
            if (facilities.error) setError(facilities.error.message);
            else for (const entry of facilities.data ?? []) {
              const option = options.find((unit) => unit.unit_id === entry.unit_id);
              const facility = one(entry.facility) as { facility_code: string; facility_name: string; parking_type: { parking_type_name: string } | { parking_type_name: string }[] | null } | null;
              const parkingType = one(facility?.parking_type) as { parking_type_name: string } | null;
              if (option && facility) {
                option.parking_type = parkingFacilityDisplayType(facility.facility_code, parkingType?.parking_type_name);
                option.parking_facility_name = facility.facility_name;
                option.parking_space_number = entry.space_number;
              }
            }
          }
          setUnits(options);
        }
      });
  }, [draft.property_id]);
  useEffect(() => {
    const state = location.state as {
      propertyId?: string;
      snapshot?: Draft;
    } | null;
    if (!state?.snapshot) return;
    setDraft((d) => ({
      ...d,
      ...state.snapshot,
      property_id: state.propertyId ?? d.property_id,
      contract_status: "draft",
    }));
    setMessage("スナップショットの内容を契約入力へ反映しました。");
    window.history.replaceState({}, document.title, window.location.href);
  }, [location.state]);
  useEffect(() => {
    if (!supabase || !selectedId) return setWorkflows([]);
    void Promise.all([
      supabase
        .from("workflow_contract_link")
        .select(
          "workflow_contract_link_id, appsuite_record:appsuite_record(app_id, data_id, ringi_number)",
        )
        .eq("lease_contract_id", selectedId),
      supabase
        .from("change_request")
        .select(
          "change_request_id, title, request_type, status, source_record:appsuite_record!source_appsuite_record_id(app_id, data_id, ringi_number)",
        )
        .eq("lease_contract_id", selectedId),
    ]).then(([links, requests]) => {
      if (links.error || requests.error)
        return setError(
          links.error?.message ??
            requests.error?.message ??
            "関連ワークフローを取得できませんでした。",
        );
      setWorkflows([
        ...(links.data ?? []).map((r) => {
          const record = one(r.appsuite_record) as Workflow["record"];
          return {
            id: r.workflow_contract_link_id,
            title: record?.ringi_number ?? record?.data_id ?? "AppSuite",
            kind: "契約ワークフロー",
            record,
          };
        }),
        ...(requests.data ?? []).map((r) => ({
          id: r.change_request_id,
          title: r.title,
          kind: `対応依頼 / ${r.request_type} / ${r.status}`,
          record: one(r.source_record) as Workflow["record"],
        })),
      ]);
    });
  }, [selectedId]);
  const choose = (id: string) => {
    setContractMenuOpen(false);
    if (!id) {
      setSelectedId("");
      setDraft((current) => ({ ...initial, property_id: current.property_id }));
      return;
    }
    setSelectedId(id);
    const row = contracts.find((c) => c.lease_contract_id === id);
    const allocation = row?.contract_units?.[0];
    const unit = allocation?.unit;
    if (!row || !unit) return;
    setDraft({
      ...initial,
      property_id: unit.property_id,
      unit_id: allocation?.unit_id ?? "",
      tenant_name: row.tenant?.tenant_name ?? "",
      unit_code: unit.unit_code,
      unit_name: unit.unit_name ?? "",
      unit_type: unit.unit_type,
      contract_type: row.contract_type ?? "lease",
      lease_term_type: row.lease_term_type ?? "",
      contract_status: row.contract_status,
      contract_start_date: row.contract_start_date ?? "",
      contract_end_date: row.contract_end_date ?? "",
      monthly_rent_amount: String(allocation.monthly_rent_amount ?? ""),
      monthly_common_charge_amount: String(
        allocation.monthly_common_charge_amount ?? "",
      ),
      deposit_amount: String(allocation.deposit_amount ?? ""),
    });
  };
  const startNewContract = () => {
    setContractMenuOpen(false);
    setSelectedId("");
    setDraft((current) => ({ ...initial, property_id: current.property_id }));
    setContractSearch("");
    setMessage("");
    setError("");
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!supabase) return;
    if (draft.monthly_rent_amount.trim() && !draft.contract_start_date) {
      setError("賃料を入力する場合は契約開始日を入力してください。");
      return;
    }
    const selectedAllocation = contracts.find((contract) => contract.lease_contract_id === selectedId)?.contract_units?.[0];
    setBusy(true);
    setError("");
    const result = await supabase.rpc("admin_upsert_lease_contract", {
      p_payload: {
        ...draft,
        monthly_rent_amount: selectedAllocation?.monthly_rent_amount ?? draft.monthly_rent_amount,
        monthly_common_charge_amount: selectedAllocation?.monthly_common_charge_amount ?? draft.monthly_common_charge_amount,
        lease_contract_id: selectedId || null,
        unit_id: draft.unit_id === "__new__" ? null : draft.unit_id,
        source_system: selectedId ? undefined : "manual",
      },
    });
    if (result.error) setError(result.error.message);
    else {
      setMessage(selectedId ? "契約を更新しました。" : "契約を登録しました。");
      await loadContracts(draft.property_id);
      setSelectedId("");
      setDraft({ ...initial, property_id: draft.property_id });
      setRentEffectiveFrom("");
      setRentAmount("");
      setCommonChargeAmount("");
      setRentReason("");
      setRentCancelDate("");
    }
    setBusy(false);
  };
  const saveRentSchedule = async (change: RentChange) => {
    if (!supabase || !selectedId) return;
    const allocation = contracts.find((contract) => contract.lease_contract_id === selectedId)?.contract_units?.[0];
    if (!allocation) return setError("契約区画を読み込めませんでした。");
    setRentSaving(true);
    setError("");
    const { error: scheduleError } = await supabase.rpc("apply_contract_unit_rent_schedule", {
      p_lease_contract_unit_id: allocation.lease_contract_unit_id,
      p_expected_row_version: allocation.row_version,
      p_changes: [change],
      p_reason: rentReason.trim(),
    });
    setRentSaving(false);
    if (scheduleError) { setError(`賃料履歴を保存できませんでした: ${scheduleError.message}`); return; }
    setMessage("賃料履歴を保存しました。");
    setRentReason("");
    setRentCancelDate("");
    await loadContracts(draft.property_id);
  };
  return (
    <section className="contract-admin-page">
      {(error || message) && <div className="contract-admin-toast-stack" aria-live="polite">
        {error ? <div className="contract-admin-toast error" role="alert"><span>{error}</span><button type="button" aria-label="閉じる" onClick={() => setError("")}>&times;</button></div> : <div className="contract-admin-toast success" role="status"><span>{message}</span><button type="button" aria-label="閉じる" onClick={() => setMessage("")}>&times;</button></div>}
      </div>}
      <header>
        <p className="section-kicker">CONTRACT MASTER</p>
        <h2>契約台帳管理</h2>
        <p>
          物件を選択すると既存契約を絞り込み、選択した契約の内容を入力欄へ反映します。
        </p>
      </header>
      <div className="contract-admin-selector">
        <label>
          物件
          <select
            value={draft.property_id}
            onChange={(e) => {
              setSelectedId("");
              setContractSearch("");
              setContractMenuOpen(false);
              setDraft({ ...initial, property_id: e.target.value });
              onPropertyChange?.(e.target.value);
            }}
          >
            <option value="">選択してください</option>
            {properties.map((p) => (
              <option key={p.asset_id} value={p.asset_id}>
                {p.asset_name}
              </option>
            ))}
          </select>
        </label>
        <div
          className="contract-admin-existing"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setContractMenuOpen(false);
            }
          }}
        >
          <label htmlFor="contract-admin-search">既存契約</label>
          <div className="contract-admin-picker">
            <input
              id="contract-admin-search"
              type="search"
              value={contractSearch}
              disabled={!draft.property_id}
              onFocus={() => setContractMenuOpen(true)}
              onChange={(e) => {
                setContractSearch(e.target.value);
                setContractMenuOpen(true);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") setContractMenuOpen(false);
                if (event.key === "Enter" && filteredContracts[0]) {
                  event.preventDefault();
                  choose(filteredContracts[0].lease_contract_id);
                }
              }}
              placeholder="契約者・契約ID・区画で検索"
              aria-label="既存契約をフリーワードで検索"
              aria-controls="contract-admin-candidates"
              aria-expanded={contractMenuOpen}
              aria-autocomplete="list"
            />
            <button
              type="button"
              className="contract-admin-picker-trigger"
              disabled={!draft.property_id}
              aria-haspopup="listbox"
              aria-controls="contract-admin-candidates"
              aria-expanded={contractMenuOpen}
              onClick={() => setContractMenuOpen((open) => !open)}
            >
              <span>
                {selectedId
                  ? `${contracts.find((contract) => contract.lease_contract_id === selectedId)?.tenant?.tenant_name ?? "契約先未設定"} / ${contractUnitLabels(contracts.find((contract) => contract.lease_contract_id === selectedId)?.contract_units ?? null)}`
                  : "契約候補を選択"}
              </span>
              <span aria-hidden="true">{contractMenuOpen ? "▲" : "▼"}</span>
            </button>
            {contractMenuOpen && (
              <div id="contract-admin-candidates" className="contract-admin-candidate-list" role="listbox" aria-label="契約候補">
                {(["current", "ended", "other"] as const).map((group) => {
                  const groupContracts = visibleContracts.filter((contract) => contractPeriodGroup(contract) === group);
                  if (!groupContracts.length) return null;
                  const heading = group === "current" ? "期間中の契約" : group === "ended" ? "終了した契約" : "下書き・開始前";
                  return (
                    <section className={`contract-admin-candidate-group ${group}`} key={group}>
                      <h4>{heading}<span>{groupContracts.length}件</span></h4>
                      {groupContracts.map((contract) => {
                        const selectedOutsideSearch = contract.lease_contract_id === selectedId
                          && !filteredContracts.some((candidate) => candidate.lease_contract_id === selectedId);
                        return (
                          <button
                            type="button"
                            className="contract-admin-candidate"
                            key={contract.lease_contract_id}
                            role="option"
                            aria-selected={contract.lease_contract_id === selectedId}
                            onClick={() => choose(contract.lease_contract_id)}
                          >
                            <span className="contract-admin-candidate-heading">
                              <strong>{contract.tenant?.tenant_name ?? "契約先未設定"}</strong>
                              <span>{contract.contract_status === "active" ? "有効" : contract.contract_status === "draft" ? "下書き" : contract.contract_status === "scheduled" ? "解約予定" : contract.contract_status === "terminated" ? "解約済" : contract.contract_status === "expired" ? "期限切れ" : contract.contract_status === "cancelled" ? "取り消し" : contract.contract_status}</span>
                            </span>
                            <span className="contract-admin-candidate-meta">
                              {contract.contract_type ? contractTypeLabels[contract.contract_type] ?? contract.contract_type : "種別未設定"}
                              <span aria-hidden="true"> · </span>
                              {contract.lease_term_type === "ordinary" ? "普通賃貸借" : contract.lease_term_type === "fixed_term" ? "定期賃貸借" : "形態未確認"}
                              <span aria-hidden="true"> · </span>
                              {contract.contract_start_date ?? "開始日未設定"}
                              {contract.contract_end_date ? ` ～ ${contract.contract_end_date}` : " ～ 期間未定"}
                            </span>
                            <span className="contract-admin-candidate-units">{contractUnitLabels(contract.contract_units)}</span>
                            <span className="contract-admin-candidate-id">ID: {contract.lease_contract_id}{selectedOutsideSearch ? " · 選択中" : ""}</span>
                          </button>
                        );
                      })}
                    </section>
                  );
                })}
                {filteredContracts.length === 0 && <p className="contract-admin-search-empty">一致する契約候補がありません。</p>}
              </div>
            )}
          </div>
        </div>
        <button
          type="button"
          className="secondary-button contract-admin-new-button"
          disabled={!draft.property_id || busy}
          aria-pressed={!selectedId}
          onClick={startNewContract}
        >
          ＋ 新規契約を登録
        </button>
      </div>
      {selectedId && (
        <section className="contract-admin-workflows">
          <h3>関連ワークフロー</h3>
          {workflows.length ? (
            <ul>
              {workflows.map((w) => (
                <li key={w.id}>
                  <strong>
                    {w.record ? (
                      <a
                        href={appsuiteRecordUrl(
                          w.record.app_id,
                          w.record.data_id,
                        )}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) =>
                          openAppsuiteRecord(
                            e,
                            appsuiteRecordUrl(
                              w.record!.app_id,
                              w.record!.data_id,
                            ),
                          )
                        }
                      >
                        {w.title}
                      </a>
                    ) : (
                      w.title
                    )}
                  </strong>
                  <span>{w.kind}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p>関連ワークフローはありません。</p>
          )}
        </section>
      )}
      {selectedId && (() => {
        const allocation = contracts.find((contract) => contract.lease_contract_id === selectedId)?.contract_units?.[0];
        if (!allocation) return null;
        const unitType = allocation.unit?.unit_type;
        if (unitType === "parking" || unitType === "bicycle_parking") return <section className="contract-admin-rent-history"><h3>賃料履歴</h3><p>駐車場・駐輪場料金は専用の料金履歴で管理します。この契約台帳では編集しません。</p></section>;
        const terms = allocation.terms ?? [];
        return <section className="contract-admin-rent-history">
          <h3>賃料・共益費の履歴</h3>
          <p>適用開始日ごとの金額を確認・変更します。適用済みの履歴は削除できません。将来分は取消できます。</p>
          {terms.length ? <div className="contract-admin-rent-table"><table><thead><tr><th>適用期間</th><th>月額賃料</th><th>月額共益費</th><th>操作</th></tr></thead><tbody>{terms.map((term) => { const hasPreviousTerm = terms.some((previous) => previous.effective_from < term.effective_from); return <tr key={term.lease_contract_unit_term_id}><td>{term.effective_from} ～ {term.effective_to ?? "継続"}</td><td>{term.monthly_rent_amount?.toLocaleString("ja-JP") ?? "—"}円</td><td>{term.monthly_common_charge_amount?.toLocaleString("ja-JP") ?? "—"}円</td><td className="contract-admin-rent-actions"><button type="button" className="secondary-button" onClick={() => { setRentEffectiveFrom(term.effective_from); setRentAmount(String(term.monthly_rent_amount ?? "")); setCommonChargeAmount(String(term.monthly_common_charge_amount ?? "")); setRentCancelDate(""); }}>この履歴を修正</button>{term.effective_from > todayInJapan() && hasPreviousTerm && !term.lease_contract_amendment_id ? <button type="button" className="text-button" onClick={() => setRentCancelDate(term.effective_from)}>将来履歴を削除</button> : null}</td></tr>; })}</tbody></table></div> : <p className="contract-admin-rent-empty">賃料履歴がありません。契約開始日以降の適用開始日と金額を登録してください。</p>}
          <div className="contract-admin-rent-editor">
            <label>適用開始日<input type="date" min={allocation.lease_start_date ?? draft.contract_start_date} max={(allocation.lease_end_date ?? draft.contract_end_date) || undefined} value={rentEffectiveFrom} onChange={(event) => setRentEffectiveFrom(event.target.value)} /></label>
            <label>月額賃料<input type="number" min="0" step="1" value={rentAmount} onChange={(event) => setRentAmount(event.target.value)} /></label>
            <label>月額共益費<input type="number" min="0" step="1" value={commonChargeAmount} onChange={(event) => setCommonChargeAmount(event.target.value)} /></label>
            <label className="reason">変更理由<textarea rows={2} value={rentReason} onChange={(event) => setRentReason(event.target.value)} /></label>
            <button type="button" className="primary-button" disabled={rentSaving || Boolean(rentCancelDate) || !rentEffectiveFrom || !rentAmount.trim() || !rentReason.trim()} onClick={() => void saveRentSchedule({ action: "upsert", effective_from: rentEffectiveFrom, monthly_rent_amount: Number(rentAmount), monthly_common_charge_amount: commonChargeAmount.trim() ? Number(commonChargeAmount) : null })}>{rentSaving ? "保存中…" : "履歴を保存"}</button>
          </div>
          {rentCancelDate ? <div className="contract-admin-rent-cancel"><span>{rentCancelDate}適用予定の削除を準備中です。変更理由を入力して確定してください。</span><button type="button" className="primary-button" disabled={rentSaving || !rentReason.trim()} onClick={() => void saveRentSchedule({ action: "remove", effective_from: rentCancelDate })}>{rentSaving ? "削除中…" : "将来履歴を削除"}</button><button type="button" className="text-button" disabled={rentSaving} onClick={() => setRentCancelDate("")}>戻る</button></div> : null}
        </section>;
      })()}
      <form onSubmit={(e) => void save(e)}>
        <div className="admin-form-grid">
          <label>
            契約種別
            <select
              value={draft.contract_type}
              onChange={(e) => setDraft((current) => selectedId ? { ...current, contract_type: e.target.value } : { ...current, contract_type: e.target.value, unit_id: "", unit_code: "", unit_name: "", unit_type: "other" })}
            >
              <option value="lease">賃貸借</option>
              <option value="signage">看板</option>
              <option value="antenna">アンテナ</option>
              <option value="warehouse">倉庫</option>
              <option value="parking">駐車場</option>
              <option value="bicycle_parking">駐輪場</option>
              <option value="other">その他</option>
            </select>
          </label>
          <label>
            契約形態
            <select
              value={draft.lease_term_type}
              onChange={(e) => update("lease_term_type", e.target.value)}
            >
              <option value="">未確認</option>
              <option value="ordinary">普通賃貸借</option>
              <option value="fixed_term">定期賃貸借</option>
            </select>
          </label>
          <label>
            契約状態
            <select
              value={draft.contract_status}
              onChange={(e) => update("contract_status", e.target.value)}
            >
              <option value="draft">下書き</option>
              <option value="active">有効</option>
              <option value="terminated">終了</option>
              <option value="expired">期限切れ</option>
            </select>
          </label>
          <label>
            契約先
            <input
              required
              value={draft.tenant_name}
              onChange={(e) => update("tenant_name", e.target.value)}
            />
          </label>
          <label>
            対象区画・設備番号
            <select
              required
              disabled={Boolean(selectedId)}
              value={draft.unit_id}
              onChange={(e) => {
                const id = e.target.value;
                if (id === "__new__") {
                  setDraft((current) => ({ ...current, unit_id: "__new__", unit_code: "", unit_name: "", unit_type: "other" }));
                  return;
                }
                const unit = units.find((candidate) => candidate.unit_id === id);
                setDraft((current) => ({
                  ...current,
                  unit_id: id,
                  unit_code: unit?.unit_code ?? "",
                  unit_name: unit?.unit_name ?? "",
                  unit_type: unit?.unit_type ?? "other",
                }));
              }}
            >
              <option value="">区画を選択してください</option>
              {units.filter((unit) => selectedId && unit.unit_id === draft.unit_id || !selectedId && (unitTypesByContract[draft.contract_type] ?? unitTypesByContract.other).includes(unit.unit_type))
                .sort((a, b) => a.unit_type === "parking" && b.unit_type === "parking"
                  ? unitCollator.compare(a.parking_type ?? "駐車場", b.parking_type ?? "駐車場")
                    || unitCollator.compare(a.parking_facility_name ?? "", b.parking_facility_name ?? "")
                    || unitCollator.compare(a.parking_space_number ?? a.unit_code, b.parking_space_number ?? b.unit_code)
                  : floorOrder(a.floor_label) - floorOrder(b.floor_label) || unitCollator.compare(a.floor_label ?? "", b.floor_label ?? "") || unitCollator.compare(a.unit_name || a.unit_code, b.unit_name || b.unit_code) || unitCollator.compare(a.unit_code, b.unit_code))
                .map((unit) => (
                <option key={unit.unit_id} value={unit.unit_id}>
                  {unit.unit_type === "parking"
                    ? `${unit.parking_type ?? "駐車場"}${unit.parking_facility_name ? ` / ${unit.parking_facility_name}` : ""} / 枠${unit.parking_space_number ?? unit.unit_name ?? unit.unit_code}（${unit.unit_code}）`
                    : `${[unit.floor_label, unit.unit_name || unit.unit_code]
                    .filter(Boolean)
                    .join(" ")}（${unit.unit_code}）${unit.rentable_area_sqm != null && ["office", "retail", "residential"].includes(unit.unit_type) ? ` / ${(unit.rentable_area_sqm / 3.305785).toLocaleString("ja-JP", { maximumFractionDigits: 2 })}坪` : ""}`}
                </option>
              ))}
              {!selectedId && <option value="__new__">＋ 新しい区画・設備番号を登録</option>}
            </select>
          </label>
          {draft.unit_id === "__new__" ? (
            <>
              <label>
                新しい区画・設備番号
                <input
                  required
                  value={draft.unit_code}
                  onChange={(e) => update("unit_code", e.target.value)}
                />
              </label>
              <label>
                表示名称
                <input
                  value={draft.unit_name}
                  onChange={(e) => update("unit_name", e.target.value)}
                />
              </label>
              <label>
                対象区画種別
                <select
                  value={draft.unit_type}
                  onChange={(e) => update("unit_type", e.target.value)}
                >
                  <option value="equipment">設備</option>
                  <option value="other">その他</option>
                  <option value="storage">倉庫</option>
                  <option value="office">事務所</option>
                  <option value="parking">駐車場</option>
                  <option value="residential">住居</option>
                </select>
              </label>
            </>
          ) : (
            <p className="contract-admin-unit-hint">
              {selectedId
                ? "既存契約の対象区画は変更できません。"
                : "登録済みの区画を選択しています。新しい区画を作る場合は、選択肢から「新しい区画・設備番号を登録」を選んでください。"}
            </p>
          )}
          <label>
            契約開始日
            <input
              type="date"
              value={draft.contract_start_date}
              required={Boolean(draft.monthly_rent_amount.trim())}
              onChange={(e) => update("contract_start_date", e.target.value)}
            />
          </label>
          <label>
            契約終了日
            <input
              type="date"
              value={draft.contract_end_date}
              onChange={(e) => update("contract_end_date", e.target.value)}
            />
          </label>
          {!selectedId && draft.unit_type !== "parking" && draft.unit_type !== "bicycle_parking" && <label>
            月額賃料
            <input
              type="number"
              min="0"
              step="1"
              value={draft.monthly_rent_amount}
              onChange={(e) => update("monthly_rent_amount", e.target.value)}
            />
          </label>}
          {!selectedId && draft.unit_type !== "parking" && draft.unit_type !== "bicycle_parking" && <label>
            月額共益費
            <input
              type="number"
              min="0"
              step="1"
              value={draft.monthly_common_charge_amount}
              onChange={(e) =>
                update("monthly_common_charge_amount", e.target.value)
              }
            />
          </label>}
          <label>
            敷金・保証金
            <input
              value={draft.deposit_amount}
              onChange={(e) => update("deposit_amount", e.target.value)}
            />
          </label>
          <label className="wide">
            備考
            <textarea
              rows={4}
              value={draft.notes}
              onChange={(e) => update("notes", e.target.value)}
            />
          </label>
        </div>
        <footer>
          <button
            className="primary-button"
            disabled={busy || !draft.property_id}
          >
            {busy
              ? "保存中…"
              : selectedId
                ? "契約を更新する"
                : "契約を登録する"}
          </button>
        </footer>
      </form>
    </section>
  );
}
