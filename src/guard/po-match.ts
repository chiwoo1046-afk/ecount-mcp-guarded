/**
 * 발주 대조 (발주 ↔ 입고 명세서)
 *
 * 명세서 줄을 거래처·품목으로 묶어, 같은 기간의 발주서와 수량·납기를 맞춰 본다.
 * 조회만 한다. 결과는 사람이 보고 판단한다 (발주 없이 들어오는 입고도 있다).
 *
 * 발주서조회 응답의 칸 이름은 계정·버전마다 다를 수 있어 여러 이름을 차례로 본다.
 */

type Row = Record<string, unknown>;

function pick(row: Row, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = row[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
  }
  return undefined;
}

function num(v: string | undefined): number {
  if (v === undefined) return 0;
  const n = Number(v.replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

/** YYYYMMDD 앞 8자리만 (발주일자가 "20261218-1"처럼 올 수 있음) */
function ymd(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const d = v.replace(/[^0-9]/g, '').slice(0, 8);
  return d.length === 8 ? d : undefined;
}

const PO_DATE = ['ORD_DATE', 'IO_DATE', 'BASE_DATE'];
const PO_NO = ['ORD_NO', 'IO_NO', 'SLIP_NO'];
const PO_CUST = ['CUST', 'CUST_CD'];
const PO_DUE = ['TIME_DATE', 'DUE_DATE', 'DELIVERY_DATE'];

export interface PoSummary {
  발주일자: string | undefined;
  발주번호: string | undefined;
  납기: string | undefined;
  수량: number;
}

export interface MatchLine {
  거래처: string;
  품목: string;
  명세서수량: number;
  발주수량: number;
  판정: '일치' | '수량 다름' | '발주 없음';
  메모: string[];
  발주: PoSummary[];
}

export function matchPurchaseOrders(items: Row[], orders: Row[]): MatchLine[] {
  const key = (cust: string, prod: string) => `${cust}\u0000${prod}`;

  const groups = new Map<string, { cust: string; prod: string; qty: number; dates: string[] }>();
  for (const it of items) {
    const cust = pick(it, ['CUST']) ?? '';
    const prod = pick(it, ['PROD_CD']) ?? '';
    const k = key(cust, prod);
    const g = groups.get(k) ?? { cust, prod, qty: 0, dates: [] };
    g.qty += num(pick(it, ['QTY']));
    const d = ymd(pick(it, ['IO_DATE']));
    if (d) g.dates.push(d);
    groups.set(k, g);
  }

  const out: MatchLine[] = [];
  for (const g of groups.values()) {
    const pos = orders.filter(
      (o) => pick(o, ['PROD_CD']) === g.prod && (g.cust === '' || pick(o, PO_CUST) === g.cust)
    );
    const summaries: PoSummary[] = pos.map((o) => ({
      발주일자: ymd(pick(o, PO_DATE)),
      발주번호: pick(o, PO_NO),
      납기: ymd(pick(o, PO_DUE)),
      수량: num(pick(o, ['QTY'])),
    }));
    const poQty = summaries.reduce((a, s) => a + s.수량, 0);
    const memo: string[] = [];
    let 판정: MatchLine['판정'];
    if (pos.length === 0) {
      판정 = '발주 없음';
      memo.push('이 기간에 같은 거래처·품목 발주가 없습니다. 발주 없이 들어온 입고인지, 거래처·품목코드가 맞는지 확인하세요');
    } else if (Math.abs(poQty - g.qty) < 1e-9 || summaries.some((s) => Math.abs(s.수량 - g.qty) < 1e-9)) {
      판정 = '일치';
    } else {
      판정 = '수량 다름';
      memo.push(`명세서 ${g.qty} / 발주 ${summaries.map((s) => s.수량).join('+')}${pos.length > 1 ? ` = ${poQty}` : ''}`);
      if (g.qty < poQty) memo.push('분할 입고(남은 수량이 뒤에 올 수 있음)인지 확인하세요');
      if (g.qty > poQty) memo.push('발주보다 많이 들어왔습니다');
    }
    const lastIn = [...g.dates].sort().at(-1);
    const dues = summaries.map((s) => s.납기).filter((d): d is string => !!d).sort();
    if (lastIn && dues.length > 0 && lastIn > dues[dues.length - 1]) {
      memo.push(`납기(${dues[dues.length - 1]})보다 늦게 입고됐습니다 (${lastIn})`);
    }
    if (pos.length > 0 && dues.length === 0) {
      memo.push('발주서 응답에 납기 칸이 없어 납기는 대조하지 못했습니다');
    }
    out.push({
      거래처: g.cust || '(없음)',
      품목: g.prod,
      명세서수량: g.qty,
      발주수량: poQty,
      판정,
      메모: memo,
      발주: summaries,
    });
  }
  return out;
}

/** 명세서 일자들로 발주서 조회 기간을 정한다: 마지막 일자 기준 30일 전 ~ 마지막 일자 */
export function poWindow(items: Row[], today: string): { from: string; to: string; tooWide: boolean } {
  const dates = items.map((i) => ymd(pick(i, ['IO_DATE'])) ?? today).sort();
  const to = dates[dates.length - 1];
  const t = Date.UTC(+to.slice(0, 4), +to.slice(4, 6) - 1, +to.slice(6, 8)) - 30 * 86400000;
  const from = new Date(t).toISOString().slice(0, 10).replace(/-/g, '');
  return { from, to, tooWide: dates[0] < from };
}
