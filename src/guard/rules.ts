/**
 * 저장 전 점검 규칙
 *
 * 공통 점검(일자·수량·금액·부가세)과, 규칙 파일(CompanyRules)에 적은 회사별 점검을 한다.
 * errors가 하나라도 있으면 확인 대기(토큰)를 만들지 않는다.
 * warnings는 미리보기에 그대로 보여 주고, 사람이 보고 판단한다.
 */

export type SaveKind =
  | 'purchase'
  | 'sale'
  | 'goods_receipt'
  | 'goods_issued'
  | 'job_order'
  | 'product'
  | 'customer';

export const KIND_LABELS: Record<SaveKind, string> = {
  purchase: '구매입력',
  sale: '판매입력',
  goods_receipt: '생산입고',
  goods_issued: '생산불출',
  job_order: '작업지시서',
  product: '품목 신규등록',
  customer: '거래처 신규등록',
};

import { EMPTY_RULES, type CompanyRules } from '../types/config.js';

export const PRODUCTION_KINDS: SaveKind[] = ['goods_receipt', 'goods_issued', 'job_order'];

/** "111111(본사)" 처럼 보여 주기 */
export function accountName(code: string, rules: CompanyRules): string {
  const label = rules.labels[code];
  return label ? `${code}(${label})` : code;
}

export interface CheckResult {
  errors: string[];
  warnings: string[];
}

type Row = Record<string, unknown>;

function str(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s === '' ? undefined : s;
}

function num(v: unknown): number | undefined {
  const s = str(v);
  if (s === undefined) return undefined;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

/** YYYYMMDD → Date (한국 날짜 기준, 시간은 무시) */
function parseYmd(s: string): Date | undefined {
  if (!/^\d{8}$/.test(s)) return undefined;
  const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** 오늘 날짜 (Asia/Seoul) YYYYMMDD */
export function todaySeoul(now: Date = new Date()): string {
  const k = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return k.toISOString().slice(0, 10).replace(/-/g, '');
}

/** 소수점 아래 자릿수 */
function decimals(v: unknown): number {
  const s = str(v);
  if (s === undefined) return 0;
  const m = /\.(\d*?)0*$/.exec(s.replace(/,/g, ''));
  return m ? m[1].length : 0;
}

function lineName(i: number, row: Row): string {
  const prod = str(row.PROD_CD) ?? str(row.CUST_CD) ?? '?';
  return `${i + 1}번 줄(${prod})`;
}

export function checkItems(
  kind: SaveKind,
  account: string,
  rows: Row[],
  rules: CompanyRules = EMPTY_RULES,
  now: Date = new Date()
): CheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const today = todaySeoul(now);
  const todayDate = parseYmd(today)!;

  const prod = rules.productionAccounts;
  const names = (list: string[]) => list.map((c) => accountName(c, rules)).join('·');
  if (PRODUCTION_KINDS.includes(kind) && prod.length > 0 && !prod.includes(account)) {
    errors.push(
      `${KIND_LABELS[kind]}은 생산 계정 ${names(prod)}에서만 넣습니다. 지금 계정: ${accountName(account, rules)}`
    );
  }
  if ((kind === 'purchase' || kind === 'sale') && prod.includes(account)) {
    warnings.push(
      `${KIND_LABELS[kind]}을 생산 계정 ${accountName(account, rules)}에 넣으려고 합니다. 맞는 계정인지 확인하세요`
    );
  }
  if (kind === 'product' || kind === 'customer') {
    warnings.push(`${KIND_LABELS[kind]}입니다. 새 품목·거래처는 담당자 확인이 필요합니다`);
  }

  const prefix = rules.warehousePrefixes[account];

  rows.forEach((row, i) => {
    const name = lineName(i, row);

    // 창고
    const whs = ['WH_CD', 'WH_CD_T', 'WH_CD_F']
      .map((k) => str(row[k]))
      .filter((v): v is string => v !== undefined);
    for (const wh of whs) {
      if (rules.consumableWarehouses.includes(wh)) {
        warnings.push(`${name}: 창고 ${wh}는 소모품 창고입니다 (재고에서 빠짐)`);
      }
      if (prefix && !prefix.some((p) => wh.startsWith(p))) {
        warnings.push(
          `${name}: 창고 ${wh}가 계정 ${account}의 보통 창고(${prefix.map((p) => p + 'xx').join('·')})와 다릅니다`
        );
      }
    }
    if ((kind === 'purchase' || kind === 'sale') && whs.length === 0) {
      warnings.push(`${name}: 창고코드가 없습니다`);
    }

    // 거래처
    if ((kind === 'purchase' || kind === 'sale') && !str(row.CUST) && !str(row.CUST_DES)) {
      warnings.push(`${name}: 거래처가 없습니다`);
    }

    // 일자
    if (kind !== 'product' && kind !== 'customer') {
      const ioDate = str(row.IO_DATE);
      if (!ioDate) {
        warnings.push(`${name}: 일자가 없어서 오늘(${today})로 들어갑니다`);
      } else {
        const d = parseYmd(ioDate);
        if (!d) {
          errors.push(`${name}: 일자 형식이 틀렸습니다 (${ioDate}, YYYYMMDD)`);
        } else {
          const days = Math.round((d.getTime() - todayDate.getTime()) / 86400000);
          if (days > 0) warnings.push(`${name}: 미래 일자입니다 (${ioDate})`);
          if (days < -45) warnings.push(`${name}: 45일보다 오래된 일자입니다 (${ioDate})`);
        }
      }
    }

    // 회사별 기대값 (예: 거래유형 21, 담당자 비움)
    for (const [field, expected] of Object.entries(rules.expectFields[kind] ?? {})) {
      const actual = str(row[field]) ?? '';
      if (actual !== expected) {
        warnings.push(
          expected === ''
            ? `${name}: ${field}는 비워 두는 칸입니다 (지금 ${actual})`
            : `${name}: ${field}가 보통 값 ${expected}와 다릅니다 (지금 ${actual || '비어 있음'})`
        );
      }
    }

    // 구매입력 공식 설명서 (2026-12-19 대조): 자동계산 없음, 자릿수
    if (kind === 'purchase') {
      if (decimals(row.QTY) > 2) {
        warnings.push(`${name}: 수량 ${str(row.QTY)}은 소수 2자리를 넘습니다 (이카운트 구매입력은 2자리까지)`);
      }
      for (const [k, label] of [['PRICE', '단가'], ['SUPPLY_AMT', '공급가액'], ['VAT_AMT', '부가세']] as const) {
        if (decimals(row[k]) > 0) {
          warnings.push(`${name}: ${label} ${str(row[k])}에 소수가 있습니다 (이카운트는 소수 0자리)`);
        }
      }
      if (str(row.PRICE) !== undefined && str(row.SUPPLY_AMT) === undefined) {
        warnings.push(`${name}: 단가만 있고 공급가액이 없습니다. 공급가액·부가세는 자동계산되지 않아 0원이 됩니다`);
      }
      if (str(row.SUPPLY_AMT) !== undefined && str(row.VAT_AMT) === undefined) {
        warnings.push(`${name}: 부가세가 없습니다. 자동계산되지 않아 0원이 됩니다`);
      }
      if (str(row.USER_PRICE_VAT) !== undefined && str(row.SUPPLY_AMT) === undefined) {
        warnings.push(`${name}: 단가(vat포함)만 넣으면 공급가액·부가세가 0원으로 들어갑니다`);
      }
      if ((str(row.ORD_DATE) === undefined) !== (str(row.ORD_NO) === undefined)) {
        warnings.push(`${name}: 발주 연동은 발주일자(ORD_DATE)와 발주번호(ORD_NO)를 같이 넣어야 합니다`);
      }
    }

    // 금액
    const qty = num(row.QTY);
    const price = num(row.PRICE);
    const supply = num(row.SUPPLY_AMT);
    const vat = num(row.VAT_AMT);
    if (qty !== undefined && qty <= 0) {
      warnings.push(`${name}: 수량이 0 이하입니다 (${qty})`);
    }
    if (qty !== undefined && price !== undefined && supply !== undefined) {
      if (Math.abs(qty * price - supply) > 1) {
        warnings.push(
          `${name}: 수량×단가(${Math.round(qty * price)})와 공급가액(${supply})이 다릅니다`
        );
      }
    }
    if (supply !== undefined && vat !== undefined) {
      const expected = Math.round(supply * 0.1);
      if (Math.abs(vat - expected) > 1) {
        warnings.push(`${name}: 부가세(${vat})가 공급가액의 10%(${expected})와 다릅니다`);
      }
    }
  });

  return { errors, warnings };
}

/** 미리보기용 요약: UPLOAD_SER_NO(전표)별로 묶는다 */
export function summarize(kind: SaveKind, rows: Row[]): unknown {
  if (kind === 'product' || kind === 'customer') {
    return rows.map((r) => ({
      code: str(r.PROD_CD) ?? str(r.CUST_CD),
      name: str(r.PROD_DES) ?? str(r.CUST_DES),
    }));
  }
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const key = str(r.UPLOAD_SER_NO) ?? '1';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  return [...groups.entries()].map(([ser, list]) => {
    const first = list[0];
    const total = (k: string) =>
      list.reduce((acc, r) => acc + (num(r[k]) ?? 0), 0);
    return {
      전표순번: ser,
      일자: str(first.IO_DATE) ?? '(오늘)',
      거래처: str(first.CUST) ?? str(first.CUST_DES) ?? '',
      창고: str(first.WH_CD) ?? str(first.WH_CD_T) ?? '',
      줄: list.map((r) => ({
        품목: str(r.PROD_CD),
        수량: str(r.QTY),
        단가: str(r.PRICE),
        공급가액: str(r.SUPPLY_AMT),
        부가세: str(r.VAT_AMT),
        적요: str(r.REMARKS),
      })),
      공급가액합계: total('SUPPLY_AMT'),
      부가세합계: total('VAT_AMT'),
    };
  });
}
