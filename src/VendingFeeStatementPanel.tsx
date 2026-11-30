import { useEffect, useMemo, useState } from 'react';
import { supabase } from './lib/supabase';
import { matchVendingPayments, type VendingReceipt } from './utils/vendingPaymentMatch';
import './VendingFeeStatementPanel.css';

type Machine = { vending_machine_id: string; company_name: string; machine_count: number | null; fee_rate: number | null; is_active: boolean };
type Fee = { vending_machine_id: string; expected_amount: number };
const yen = new Intl.NumberFormat('ja-JP');

export function VendingFeeStatementPanel({ assetId, billingMonth, journalImported }: { assetId: string; billingMonth: string; journalImported: boolean }) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [fees, setFees] = useState<Fee[]>([]);
  const [receipts, setReceipts] = useState<VendingReceipt[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setMachines([]); setFees([]); setReceipts([]); setError('');
    void (async () => {
      if (!supabase || !assetId) return;
      const [master, monthly, journal] = await Promise.all([
        supabase.from('vending_machine').select('vending_machine_id,company_name,machine_count,fee_rate,is_active').eq('asset_id', assetId).order('company_name'),
        supabase.from('vending_monthly_fee').select('vending_machine_id,expected_amount').eq('fee_month', billingMonth),
        supabase.from('vending_payment_journal_entry').select('source_row,payment_date,amount,description').eq('asset_id', assetId).eq('journal_month', billingMonth).order('source_row'),
      ]);
      if (!active) return;
      if (master.error || monthly.error || journal.error) { setError(master.error?.message ?? monthly.error?.message ?? journal.error?.message ?? '読み込めませんでした。'); return; }
      const own = (master.data ?? []) as Machine[];
      const ids = new Set(own.map((machine) => machine.vending_machine_id));
      setMachines(own);
      setFees(((monthly.data ?? []) as Fee[]).filter((fee) => ids.has(fee.vending_machine_id)));
      setReceipts((journal.data ?? []) as VendingReceipt[]);
    })();
    return () => { active = false; };
  }, [assetId, billingMonth, journalImported]);
  const feeMap = useMemo(() => new Map(fees.map((fee) => [fee.vending_machine_id, Number(fee.expected_amount)])), [fees]);
  const matches = useMemo(() => matchVendingPayments(machines.filter((machine) => feeMap.has(machine.vending_machine_id)).map((machine) => ({ vending_machine_id: machine.vending_machine_id, company_name: machine.company_name, expected_amount: feeMap.get(machine.vending_machine_id)! })), receipts), [machines, feeMap, receipts]);
  if (error) return <p className="vending-statement-error" role="alert">自販機フィー：{error}</p>;
  if (!machines.length) return null;
  const total = machines.reduce((sum, machine) => sum + (feeMap.get(machine.vending_machine_id) ?? 0), 0);
  const actual = [...matches.values()].reduce((sum, match) => sum + (match.receipt?.amount ?? 0), 0);
  return <section className="vending-statement-panel"><h4>自販機販売フィー</h4><p>{journalImported ? '借方1120・貸方4100-1の仕訳を、予定額と摘要で照合します。候補が複数ある場合は確定しません。' : '入金取込前はKANAMEISAIのフィーを予定額として表示します。'}</p><div className="vending-statement-wrap"><table><thead><tr><th>会社</th><th className="numeric">台数</th><th className="numeric">料率</th><th className="numeric">予定額</th><th className="numeric">実入金額</th><th>照合状態</th></tr></thead><tbody>{machines.map((machine) => { const match = matches.get(machine.vending_machine_id); return <tr key={machine.vending_machine_id}><td>{machine.company_name}{!machine.is_active && <small>停止中</small>}</td><td className="numeric">{machine.machine_count ?? '未設定'}</td><td className="numeric">{machine.fee_rate == null ? '未設定' : `${machine.fee_rate}%`}</td><td className="numeric">{feeMap.has(machine.vending_machine_id) ? `${yen.format(feeMap.get(machine.vending_machine_id)!)}円` : '未連携'}</td><td className="numeric">{match?.receipt ? `${yen.format(match.receipt.amount)}円` : '—'}</td><td>{!feeMap.has(machine.vending_machine_id) ? 'KANAMEISAI連携待ち' : !journalImported ? '入金取込待ち' : match?.status ?? '候補なし'}</td></tr>; })}</tbody><tfoot><tr><th colSpan={3}>合計</th><th className="numeric">{fees.length ? `${yen.format(total)}円` : '未連携'}</th><th className="numeric">{actual ? `${yen.format(actual)}円` : '—'}</th><th>—</th></tr></tfoot></table></div>{journalImported && receipts.length > 0 && <p>貸方4100-1の候補仕訳：{receipts.length}件。摘要や金額だけでは識別できない行は自動照合しません。</p>}</section>;
}
