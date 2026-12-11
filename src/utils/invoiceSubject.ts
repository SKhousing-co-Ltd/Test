const roomTypes = new Set(['office', 'retail', 'residential']);
const typeNames: Record<string, string> = {
  parking: '駐車場', bicycle_parking: '駐輪場', antenna: 'アンテナ',
  signage: '看板', warehouse: '倉庫', storage: '倉庫', equipment: '設備', other: 'その他',
};
const floorRank = (label: string) => {
  const basement = /^(?:B|地下)(\d+)/i.exec(label);
  if (basement) return -Number(basement[1]);
  const above = /^(\d+)/.exec(label);
  return above ? Number(above[1]) : Number.MAX_SAFE_INTEGER;
};
const displayFloor = (label: string) => {
  if (/^\d+$/.test(label)) return `${Number(label)}階`;
  const above = /^(\d+)F$/i.exec(label);
  if (above) return `${Number(above[1])}階`;
  const basement = /^B(\d+)$/i.exec(label);
  if (basement) return `地下${Number(basement[1])}階`;
  return label;
};

export function defaultInvoiceSubject(propertyName: string, units: Array<{ floorLabel: string | null; unitType: string | null }>): string {
  const rooms = units.filter((unit) => unit.unitType && roomTypes.has(unit.unitType));
  const labels = rooms.length
    ? [...new Set([...new Set(rooms.map((unit) => unit.floorLabel?.trim()).filter((label): label is string => Boolean(label)))]
      .sort((a, b) => floorRank(a) - floorRank(b) || a.localeCompare(b, 'ja')).map(displayFloor))]
    : [...new Set(units.map((unit) => typeNames[unit.unitType ?? '']).filter((label): label is string => Boolean(label)))];
  const description = labels.length ? ` ${labels.join('・')}` : rooms.length ? ' 貸室' : '';
  return `${propertyName}${description} 御請求書`;
}
