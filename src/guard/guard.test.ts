import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { checkItems, todaySeoul } from './rules.js';
import { PendingStore, AuditLog } from './pending.js';
import { matchPurchaseOrders, poWindow } from './po-match.js';
import { loadConfigFromEnv, loadRules, parseRules, EMPTY_RULES, type CompanyRules } from '../types/config.js';
import { writeFile } from 'node:fs/promises';
import { registerTools } from '../tools/register.js';
import type { EcountClient } from '../client/ecount-client.js';

const NOW = new Date('2026-12-19T03:00:00Z'); // 한국 12/19 12:00

// 예시 회사: 111111 생산 / 222222 판매A(창고 1xx) / 333333 판매B(창고 2xx·5xx)
const RULES: CompanyRules = {
  labels: { '111111': '생산', '222222': '판매A', '333333': '판매B' },
  productionAccounts: ['111111'],
  consumableWarehouses: ['104', '204'],
  warehousePrefixes: { '222222': ['1'], '333333': ['2', '5'] },
  expectFields: {},
};

describe('checkItems', () => {
  const base = {
    UPLOAD_SER_NO: '1',
    IO_DATE: '20261218',
    CUST: 'C001',
    WH_CD: '100',
    PROD_CD: 'P-10030',
    QTY: '1890',
    PRICE: '2050',
    SUPPLY_AMT: '3874500',
    VAT_AMT: '387450',
  };

  it('맞는 구매입력은 경고가 없다', () => {
    expect(checkItems('purchase', '222222', [base], RULES, NOW)).toEqual({ errors: [], warnings: [] });
  });

  it('생산입고는 생산 계정이 아니면 막는다', () => {
    const r = checkItems('goods_receipt', '222222', [{ ...base, WH_CD: undefined }], RULES, NOW);
    expect(r.errors[0]).toContain('111111(생산)');
  });

  it('규칙이 비어 있으면 회사별 점검은 하지 않는다', () => {
    expect(checkItems('goods_receipt', '222222', [{ ...base, WH_CD: '204' }], EMPTY_RULES, NOW)).toEqual({
      errors: [],
      warnings: [],
    });
  });

  it('소모품 창고·계정과 다른 창고를 경고한다', () => {
    const w = checkItems('purchase', '222222', [{ ...base, WH_CD: '204' }], RULES, NOW).warnings.join('\n');
    expect(w).toContain('소모품 창고');
    expect(w).toContain('보통 창고(1xx)');
  });

  it('앞자리를 여러 개 둘 수 있다 (5xx)', () => {
    expect(checkItems('purchase', '333333', [{ ...base, WH_CD: '503' }], RULES, NOW).warnings).toEqual([]);
  });

  it('금액·부가세가 안 맞으면 경고한다', () => {
    const w = checkItems('purchase', '222222', [{ ...base, SUPPLY_AMT: '3800000', VAT_AMT: '1' }], RULES, NOW)
      .warnings.join('\n');
    expect(w).toContain('수량×단가');
    expect(w).toContain('부가세');
  });

  it('일자: 없음·미래·형식 오류', () => {
    expect(checkItems('purchase', '222222', [{ ...base, IO_DATE: undefined }], RULES, NOW).warnings[0]).toContain(
      '오늘(20261219)'
    );
    expect(checkItems('purchase', '222222', [{ ...base, IO_DATE: '20261225' }], RULES, NOW).warnings[0]).toContain(
      '미래'
    );
    expect(checkItems('purchase', '222222', [{ ...base, IO_DATE: '2026-12-18' }], RULES, NOW).errors[0]).toContain(
      '형식'
    );
  });

  it('구매입력: 자릿수·자동계산 없음·발주 연동을 경고한다', () => {
    const w = (row: Record<string, unknown>) =>
      checkItems('purchase', '222222', [{ ...base, ...row }], RULES, NOW).warnings.join('\n');
    expect(w({ QTY: '40.455', PRICE: '1000', SUPPLY_AMT: '40455', VAT_AMT: '4046' })).toContain('소수 2자리');
    expect(w({ QTY: '10.50' })).not.toContain('소수 2자리');
    expect(w({ PRICE: '2050.5' })).toContain('단가 2050.5에 소수');
    expect(w({ SUPPLY_AMT: undefined, VAT_AMT: undefined })).toContain('자동계산되지 않아 0원');
    expect(w({ VAT_AMT: undefined })).toContain('부가세가 없습니다');
    expect(w({ PRICE: undefined, SUPPLY_AMT: undefined, VAT_AMT: undefined, USER_PRICE_VAT: '2255' })).toContain(
      '단가(vat포함)만'
    );
    expect(w({ ORD_DATE: '20261210' })).toContain('발주번호');
  });

  it('단가 없는 줄(세 칸 모두 비움)은 경고하지 않는다', () => {
    expect(
      checkItems('purchase', '222222', [{ ...base, PRICE: undefined, SUPPLY_AMT: undefined, VAT_AMT: undefined }], RULES, NOW)
        .warnings
    ).toEqual([]);
  });

  it('회사별 기대값(expectFields)을 경고한다', () => {
    const r = { ...RULES, expectFields: { purchase: { IO_TYPE: '21', EMP_CD: '' } } };
    expect(checkItems('purchase', '222222', [{ ...base, IO_TYPE: '21' }], r, NOW).warnings).toEqual([]);
    const w = checkItems('purchase', '222222', [{ ...base, EMP_CD: '007' }], r, NOW).warnings.join('\n');
    expect(w).toContain('IO_TYPE가 보통 값 21');
    expect(w).toContain('EMP_CD는 비워 두는 칸');
  });

  it('한국 날짜로 오늘을 계산한다', () => {
    expect(todaySeoul(new Date('2026-12-18T15:30:00Z'))).toBe('20261219');
  });
});

describe('발주 대조', () => {
  const orders = [
    { ORD_DATE: '20261210', ORD_NO: '3', CUST: 'C1', PROD_CD: 'P1', QTY: '600', TIME_DATE: '20261215' },
    { ORD_DATE: '20261211', ORD_NO: '1', CUST: 'C1', PROD_CD: 'P2', QTY: '1,000' },
    { ORD_DATE: '20261212', ORD_NO: '2', CUST: 'C2', PROD_CD: 'P1', QTY: '50' },
  ];

  it('일치·수량 다름·발주 없음을 가른다', () => {
    const r = matchPurchaseOrders(
      [
        { CUST: 'C1', PROD_CD: 'P1', QTY: '600', IO_DATE: '20261214' },
        { CUST: 'C1', PROD_CD: 'P2', QTY: '400', IO_DATE: '20261214' },
        { CUST: 'C1', PROD_CD: 'P9', QTY: '1', IO_DATE: '20261214' },
      ],
      orders
    );
    expect(r.map((l) => l.판정)).toEqual(['일치', '수량 다름', '발주 없음']);
    expect(r[0].발주[0]).toMatchObject({ 발주일자: '20261210', 발주번호: '3', 납기: '20261215' });
    expect(r[1].메모.join(' ')).toContain('분할 입고');
    expect(r[1].메모.join(' ')).toContain('납기 칸이 없어');
  });

  it('같은 품목 여러 줄은 합쳐서 보고, 납기보다 늦으면 알린다', () => {
    const r = matchPurchaseOrders(
      [
        { CUST: 'C1', PROD_CD: 'P1', QTY: '300', IO_DATE: '20261216' },
        { CUST: 'C1', PROD_CD: 'P1', QTY: '300', IO_DATE: '20261217' },
      ],
      orders
    );
    expect(r).toHaveLength(1);
    expect(r[0].판정).toBe('일치');
    expect(r[0].메모.join(' ')).toContain('납기(20261215)보다 늦게');
  });

  it('다른 칸 이름(IO_DATE·IO_NO·CUST_CD)도 읽는다', () => {
    const r = matchPurchaseOrders([{ CUST: 'C3', PROD_CD: 'P1', QTY: '5' }], [
      { IO_DATE: '20261201-4', IO_NO: '4', CUST_CD: 'C3', PROD_CD: 'P1', QTY: '5' },
    ]);
    expect(r[0]).toMatchObject({ 판정: '일치', 발주: [{ 발주일자: '20261201', 발주번호: '4' }] });
  });

  it('조회 기간은 마지막 일자 기준 30일, 더 넓으면 알린다', () => {
    expect(poWindow([{ IO_DATE: '20261219' }, { IO_DATE: '20261201' }], '20261219')).toEqual({
      from: '20261119',
      to: '20261219',
      tooWide: false,
    });
    expect(poWindow([{ IO_DATE: '20261219' }, { IO_DATE: '20261101' }], '20261219').tooWide).toBe(true);
  });
});

describe('PendingStore', () => {
  it('토큰은 한 번만 쓰이고 만료된다', () => {
    const s = new PendingStore(1000);
    const p = s.add({ kind: 'purchase', account: '222222', rows: [], warnings: [], execute: async () => 1 }, 0);
    expect(s.take(p.token.toLowerCase(), 10)).toBe(p);
    expect(s.take(p.token, 20)).toBeUndefined();
    const q = s.add({ kind: 'purchase', account: '222222', rows: [], warnings: [], execute: async () => 1 }, 0);
    expect(s.take(q.token, 5000)).toBe('expired');
  });
});

describe('loadConfigFromEnv', () => {
  it('기본은 readonly, 키가 있는 계정만', () => {
    const c = loadConfigFromEnv({
      ECOUNT_222222_USER_ID: 'u',
      ECOUNT_222222_API_KEY: 'k',
      ECOUNT_STATE_DIR: '/tmp/x',
    });
    expect(c.mode).toBe('readonly');
    expect(c.accounts.map((a) => a.code)).toEqual(['222222']);
    expect(c.accounts[0].config.server?.sessionFilePath).toBe('/tmp/x/prod-222222-session.json');
  });

  it('테스트 서버는 테스트 인증키만 읽는다', () => {
    const env = {
      ECOUNT_USE_TEST_SERVER: 'true',
      ECOUNT_222222_USER_ID: 'u',
      ECOUNT_222222_API_KEY: 'real',
      ECOUNT_222222_TEST_API_KEY: 'test',
    };
    expect(loadConfigFromEnv(env).accounts[0].config.credentials.apiCertKey).toBe('test');
    expect(() =>
      loadConfigFromEnv({ ...env, ECOUNT_222222_TEST_API_KEY: undefined, ECOUNT_ACCOUNTS: '222222' })
    ).toThrow('TEST_API_KEY');
  });

  it('목록이 없으면 USER_ID가 있는 계정을 찾는다', () => {
    const c = loadConfigFromEnv(
      { ECOUNT_333333_USER_ID: 'u', ECOUNT_333333_API_KEY: 'k', ECOUNT_222222_USER_ID: 'u', ECOUNT_222222_API_KEY: 'k' },
      RULES
    );
    expect(c.accounts.map((a) => `${a.code}:${a.label}`)).toEqual(['222222:판매A', '333333:판매B']);
  });

  it('목록을 줬는데 키가 빠지면 멈춘다', () => {
    expect(() =>
      loadConfigFromEnv({
        ECOUNT_ACCOUNTS: '222222,444444',
        ECOUNT_222222_USER_ID: 'u',
        ECOUNT_222222_API_KEY: 'k',
      })
    ).toThrow('444444');
  });

  it('모드 오타는 멈춘다', () => {
    expect(() =>
      loadConfigFromEnv({ ECOUNT_MODE: 'wirte', ECOUNT_222222_USER_ID: 'u', ECOUNT_222222_API_KEY: 'k' })
    ).toThrow('readonly 또는 write');
  });
});

describe('규칙 파일', () => {
  it('파일이 없으면 빈 규칙, 지정한 파일이 없으면 멈춘다', async () => {
    const d = await mkdtemp(join(tmpdir(), 'rules-'));
    expect(loadRules({}, d)).toEqual(EMPTY_RULES);
    expect(() => loadRules({ ECOUNT_RULES_FILE: join(d, 'none.json') }, d)).toThrow('ECOUNT_RULES_FILE');
    await writeFile(join(d, 'rules.json'), JSON.stringify(RULES));
    expect(loadRules({}, d)).toEqual(RULES);
    await rm(d, { recursive: true, force: true });
  });

  it('모양이 틀리면 멈춘다', () => {
    expect(() => parseRules({ productionAccounts: '111111' })).toThrow('productionAccounts');
    expect(() => parseRules([])).toThrow('객체');
  });

  it('저장소의 예시 파일은 올바르다', async () => {
    const raw = JSON.parse(await readFile(new URL('../../rules.example.json', import.meta.url), 'utf-8'));
    expect(parseRules(raw).productionAccounts).toEqual(['111111']);
  });
});

describe('registerTools', () => {
  let dir: string;
  let saved: unknown[];
  let partial = false;

  const fakeClient = () =>
    ({
      createPurchase: async (items: unknown[]) => {
        saved.push(items);
        if (partial) {
          return {
            SuccessCnt: 1,
            FailCnt: 1,
            SlipNos: ['20261218-16'],
            ResultDetails: [
              { IsSuccess: true, TotalError: '[전표묶음1] OK', Errors: [], Code: null },
              { IsSuccess: false, TotalError: '[전표묶음2] 품목코드 (필수)', Errors: [{ ColCd: 'PROD_CD', Message: '품목코드 (필수)' }], Code: null },
            ],
          };
        }
        return { SuccessCnt: items.length, FailCnt: 0, SlipNos: ['20261218-16'], ResultDetails: [] };
      },
      getSessionInfo: () => ({ zone: 'CC', isValid: false, expiresAt: null }),
      getRateLimitStatus: () => ({}),
      getErrorCounterStatus: () => ({}),
    }) as unknown as EcountClient;

  async function connect(mode: 'readonly' | 'write') {
    const server = new McpServer({ name: 't', version: '0' });
    const audit = new AuditLog(dir, 'test');
    registerTools(server, {
      clients: new Map([
        ['222222', fakeClient()],
        ['111111', fakeClient()],
      ]),
      mode,
      useTestServer: true,
      pending: new PendingStore(60_000),
      audit,
      version: '0',
      rules: RULES,
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'c', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    return { client, audit };
  }

  const text = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ecount-mcp-'));
    saved = [];
    partial = false;
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('readonly에는 저장 도구가 없다', async () => {
    const { client } = await connect('readonly');
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('ecount_get_products');
    expect(names).toContain('ecount_match_purchase_orders');
    expect(names.some((n) => n.startsWith('ecount_create_'))).toBe(false);
    expect(names).not.toContain('ecount_confirm_save');
  });

  it('뺀 도구는 write에도 없다', async () => {
    const { client } = await connect('write');
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ['ecount_create_invoice', 'ecount_create_board_post', 'ecount_create_clock_in_out', 'ecount_create_openmarket_order', 'ecount_create_quotation', 'ecount_create_sale_order']) {
      expect(names).not.toContain(n);
    }
  });

  it('저장은 미리보기 → 확인 토큰으로만 된다', async () => {
    const { client, audit } = await connect('write');
    const items = [
      { UPLOAD_SER_NO: '1', IO_DATE: todaySeoul(), CUST: 'C1', WH_CD: '100', PROD_CD: 'P1', QTY: '10', PRICE: '100', SUPPLY_AMT: '1000', VAT_AMT: '100' },
    ];
    const preview = JSON.parse(
      text(await client.callTool({ name: 'ecount_create_purchase', arguments: { account: '222222', items } }))
    );
    expect(preview.saved).toBe(false);
    expect(saved).toHaveLength(0);

    const done = JSON.parse(
      text(await client.callTool({ name: 'ecount_confirm_save', arguments: { token: preview.token } }))
    );
    expect(done.saved).toBe(true);
    expect(saved).toHaveLength(1);

    const again = await client.callTool({ name: 'ecount_confirm_save', arguments: { token: preview.token } });
    expect(again.isError).toBe(true);
    expect(saved).toHaveLength(1);

    const log = (await readFile(audit.path, 'utf-8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(log.map((e) => e.event)).toEqual(['preview', 'saved']);
    expect(JSON.stringify(log)).not.toMatch(/API_KEY|SESSION/);
  });

  it('모르는 칸·수량 없는 구매입력은 받지 않는다', async () => {
    const { client } = await connect('write');
    const row = { UPLOAD_SER_NO: '1', IO_DATE: todaySeoul(), CUST: 'C1', WH_CD: '100', PROD_CD: 'P1', QTY: '1' };
    const typo = await client.callTool({ name: 'ecount_create_purchase', arguments: { account: '222222', items: [{ ...row, SUPLY_AMT: '1' }] } });
    expect(typo.isError).toBe(true);
    const { QTY: _q, ...noQty } = row;
    const r = await client.callTool({ name: 'ecount_create_purchase', arguments: { account: '222222', items: [noQty] } });
    expect(r.isError).toBe(true);
    const ok = await client.callTool({ name: 'ecount_create_purchase', arguments: { account: '222222', items: [{ ...row, IO_TYPE: '21', DOC_NO: 'A-1234', CUST_AMT: '0' }] } });
    expect(ok.isError).toBeFalsy();
  });

  it('일부 실패하면 saved=false와 실패 줄을 알려 준다', async () => {
    partial = true;
    const { client, audit } = await connect('write');
    const items = [
      { UPLOAD_SER_NO: '1', IO_DATE: todaySeoul(), CUST: 'C1', WH_CD: '100', PROD_CD: 'P1', QTY: '10', PRICE: '100', SUPPLY_AMT: '1000', VAT_AMT: '100' },
    ];
    const preview = JSON.parse(text(await client.callTool({ name: 'ecount_create_purchase', arguments: { account: '222222', items } })));
    const r = await client.callTool({ name: 'ecount_confirm_save', arguments: { token: preview.token } });
    expect(r.isError).toBe(true);
    const done = JSON.parse(text(r));
    expect(done.saved).toBe(false);
    expect(done.주의).toContain('1건은 저장되고 1건은 실패');
    expect(done.failedDetails).toHaveLength(1);
    const log = (await readFile(audit.path, 'utf-8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(log.at(-1).event).toBe('partial');
  });

  it('없는 계정은 받지 않는다', async () => {
    const { client } = await connect('write');
    const r = await client.callTool({
      name: 'ecount_create_purchase',
      arguments: { account: '444444', items: [{ PROD_CD: 'P1' }] },
    });
    expect(r.isError).toBe(true);
    expect(saved).toHaveLength(0);
  });

  it('규칙 위반은 토큰을 만들지 않는다', async () => {
    const { client } = await connect('write');
    const r = await client.callTool({
      name: 'ecount_create_purchase',
      arguments: { account: '222222', items: [{ PROD_CD: 'P1', IO_DATE: '2026-12-01' }] },
    });
    expect(r.isError).toBe(true);
    const list = JSON.parse(text(await client.callTool({ name: 'ecount_list_pending', arguments: {} })));
    expect(list).toHaveLength(0);
  });
});

describe('발주서조회 요청 형식 (공식 설명서)', () => {
  it('Purchases/GetPurchasesOrderList 에 CUST_CD·ListParam으로 보낸다', async () => {
    const { EcountClient } = await import('../client/ecount-client.js');
    const c = new EcountClient({ credentials: { comCode: '111111', userId: 'u', apiCertKey: 'k' } });
    const calls: unknown[][] = [];
    (c as unknown as { request: (...a: unknown[]) => Promise<unknown> }).request = async (...a: unknown[]) => {
      calls.push(a);
      return { Result: [{ ORD_NO: 1 }], TotalCnt: 101 };
    };
    const r = await c.getPurchaseOrders({ BASE_DATE_FROM: '20261201', BASE_DATE_TO: '20261219', CUST: 'C1' });
    expect(calls[0][0]).toBe('/OAPI/V2/Purchases/GetPurchasesOrderList');
    expect(calls[0][1]).toEqual({
      PROD_CD: '',
      CUST_CD: 'C1',
      ListParam: { PAGE_CURRENT: 1, PAGE_SIZE: 100, BASE_DATE_FROM: '20261201', BASE_DATE_TO: '20261219' },
    });
    expect(r.totalCount).toBe(101);
  });
});
