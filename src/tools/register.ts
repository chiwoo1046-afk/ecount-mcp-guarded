/**
 * MCP Tools Registration (수정판)
 *
 * - 모든 도구에 account(계정 코드)가 필수다. 계정을 빼먹고 엉뚱한 계정에 넣는 일을 막는다.
 * - readonly 모드(기본)에서는 조회 도구만 등록된다.
 * - write 모드에서도 저장 도구는 "미리보기 + 확인 토큰"만 만든다.
 *   실제 저장은 ecount_confirm_save(토큰) 한 곳에서만 일어난다.
 *   PC Claude Code 설정에서 이 도구를 permissions.ask 에 넣어 사람이 매번 누르게 한다.
 * - 원본의 견적서·주문서·회계전표·쇼핑몰주문·출퇴근·게시판 도구는 뺐다.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { EcountClient } from '../client/ecount-client.js';
import type { SaveApiResponseData } from '../types/api.js';
import { EMPTY_RULES, type CompanyRules, type ServerMode } from '../types/config.js';
import { formatErrorMessage } from '../utils/errors.js';
import { getLogger } from '../utils/logger.js';
import { accountName, checkItems, summarize, todaySeoul, KIND_LABELS, type SaveKind } from '../guard/rules.js';
import { matchPurchaseOrders, poWindow } from '../guard/po-match.js';
import type { AuditLog, PendingStore } from '../guard/pending.js';

import * as schemas from './schemas.js';

const logger = getLogger();

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: true };

function formatResult(data: unknown): ToolResult {
  return {
    content: [
      { type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) },
    ],
  };
}

function formatError(error: unknown): ToolResult {
  return {
    content: [{ type: 'text' as const, text: formatErrorMessage(error) }],
    isError: true,
  };
}

export interface RegisterContext {
  clients: Map<string, EcountClient>;
  mode: ServerMode;
  useTestServer: boolean;
  pending: PendingStore;
  audit: AuditLog;
  version: string;
  /** 회사별 점검 규칙 (없으면 공통 점검만) */
  rules?: CompanyRules;
}

function saveResult(result: SaveApiResponseData) {
  const failed = Number(result.FailCnt ?? 0);
  const success = Number(result.SuccessCnt ?? 0);
  const details = result.ResultDetails ?? [];
  return {
    success,
    failed,
    slipNos: result.SlipNos,
    // 실패한 전표 묶음만 따로 (공식: Status 200이어도 FailCnt가 있을 수 있음)
    failedDetails: details.filter((d) => d && d.IsSuccess === false),
    details,
    traceId: result.TRACE_ID,
    quantityInfo: result.QUANTITY_INFO,
  };
}

export function registerTools(server: McpServer, ctx: RegisterContext): void {
  const codes = [...ctx.clients.keys()];
  const rules = ctx.rules ?? EMPTY_RULES;
  const accountList = codes.map((c) => accountName(c, rules)).join(', ');
  const AccountSchema = z
    .enum(codes as [string, ...string[]])
    .describe(`이카운트 계정 코드 (필수). 쓸 수 있는 계정: ${accountList}`);

  const serverName = ctx.useTestServer ? '테스트 서버' : '실서버';

  const clientOf = (account: string): EcountClient => {
    const c = ctx.clients.get(account);
    if (!c) throw new Error(`설정되지 않은 계정입니다: ${account}`);
    return c;
  };

  logger.info('Registering MCP tools', { mode: ctx.mode, accounts: codes });

  // ==========================================================================
  // 연결·상태
  // ==========================================================================

  server.tool(
    'ecount_test_connection',
    `이카운트 연결 테스트 (${serverName}). 계정의 Zone 조회와 로그인이 되는지 확인합니다. ` +
      '로그인은 계정마다 10분에 1번만 되니 자주 부르지 마세요.',
    { account: AccountSchema },
    async ({ account }) => {
      try {
        const result = await clientOf(account).testConnection();
        return formatResult({
          account,
          server: serverName,
          success: result.success,
          message: result.message,
          zone: result.zone,
          sessionId: result.sessionId ? '***' + result.sessionId.slice(-4) : null,
        });
      } catch (error) {
        return formatError(error);
      }
    }
  );

  server.tool(
    'ecount_server_status',
    'MCP 서버 상태. 모드(readonly/write), 서버(테스트/실서버), 계정별 세션·호출제한·오류 카운터, 확인 대기 건수를 봅니다. 인자 없음.',
    {},
    async () => {
      try {
        const accounts = codes.map((code) => {
          const c = clientOf(code);
          const s = c.getSessionInfo();
          return {
            account: code,
            label: rules.labels[code] ?? code,
            session: { ...s, expiresAt: s.expiresAt?.toISOString() ?? null },
            rateLimits: c.getRateLimitStatus(),
            errorCounter: c.getErrorCounterStatus(),
          };
        });
        return formatResult({
          version: ctx.version,
          mode: ctx.mode,
          server: serverName,
          pending: ctx.mode === 'write' ? ctx.pending.list().length : 0,
          auditLog: ctx.audit.path,
          accounts,
        });
      } catch (error) {
        return formatError(error);
      }
    }
  );

  // ==========================================================================
  // 조회 (readonly에서도 열림)
  // ==========================================================================

  server.tool(
    'ecount_get_product',
    '품목 단건 조회. 정확한 품목코드로 품목명·규격·단위·입고단가 등을 봅니다. ' +
      '[호출제한: 품목 다건 조회와 같이 계정마다 10분/1회. 여러 품목은 ecount_get_products로 한 번에]',
    { account: AccountSchema, ...schemas.GetProductSchema },
    async ({ account, prodCode }) => {
      try {
        const product = await clientOf(account).getProduct(prodCode);
        if (!product) return formatResult({ account, message: `품목을 찾을 수 없습니다: ${prodCode}` });
        return formatResult({ account, product });
      } catch (error) {
        return formatError(error);
      }
    }
  );

  server.tool(
    'ecount_get_products',
    '품목 다건 조회. prodCodes로 여러 품목, prodType으로 품목구분별, 인자 없으면 전체. ' +
      '[호출제한: 계정마다 10분/1회, 결과 10분 캐시]',
    { account: AccountSchema, ...schemas.GetProductsSchema },
    async ({ account, prodCodes, prodType }) => {
      try {
        const products = await clientOf(account).getProducts({ prodCodes, prodType });
        return formatResult({ account, count: products.length, products });
      } catch (error) {
        return formatError(error);
      }
    }
  );

  server.tool(
    'ecount_get_inventory',
    '재고 단건 조회. 기준일과 품목코드의 재고수량. 창고코드를 주면 그 창고만. [호출제한: 1초/1회]',
    { account: AccountSchema, ...schemas.GetInventorySchema },
    async ({ account, baseDate, prodCode, whCode }) => {
      try {
        const inventory = await clientOf(account).getInventory({
          BASE_DATE: baseDate,
          PROD_CD: prodCode,
          WH_CD: whCode,
        });
        return formatResult({ account, date: baseDate, prodCode, warehouseCode: whCode, inventory });
      } catch (error) {
        return formatError(error);
      }
    }
  );

  server.tool(
    'ecount_get_inventory_list',
    '재고 다건 조회. 기준일 필수, 품목 목록을 빼면 전체. [호출제한: 계정마다 10분/1회, 결과 10분 캐시]',
    { account: AccountSchema, ...schemas.GetInventoryListSchema },
    async ({ account, baseDate, prodCodes, whCode, includeZeroStock, includeBalanceExcluded, includeDiscontinued }) => {
      try {
        const inventory = await clientOf(account).getInventoryList({
          BASE_DATE: baseDate,
          PROD_CD: prodCodes?.join('∬'),
          WH_CD: whCode,
          ZERO_FLAG: includeZeroStock ? 'Y' : 'N',
          BAL_FLAG: includeBalanceExcluded ? 'Y' : 'N',
          DEL_GUBUN: includeDiscontinued ? 'Y' : 'N',
        });
        return formatResult({ account, date: baseDate, count: inventory.length, inventory });
      } catch (error) {
        return formatError(error);
      }
    }
  );

  server.tool(
    'ecount_get_inventory_by_warehouse',
    '창고별 재고 단건 조회. 품목 하나가 창고마다 몇 개인지. [호출제한: 1초/1회]',
    { account: AccountSchema, ...schemas.GetInventorySchema },
    async ({ account, baseDate, prodCode, whCode }) => {
      try {
        const inventory = await clientOf(account).getInventoryByWarehouse({
          BASE_DATE: baseDate,
          PROD_CD: prodCode,
          WH_CD: whCode,
        });
        return formatResult({ account, date: baseDate, prodCode, inventory });
      } catch (error) {
        return formatError(error);
      }
    }
  );

  server.tool(
    'ecount_get_inventory_by_warehouse_list',
    '창고별 재고 다건 조회. 기준일 필수. [호출제한: 계정마다 10분/1회, 결과 10분 캐시]',
    { account: AccountSchema, ...schemas.GetInventoryListSchema },
    async ({ account, baseDate, prodCodes, whCode, includeZeroStock, includeBalanceExcluded, includeDiscontinued }) => {
      try {
        const inventory = await clientOf(account).getInventoryByWarehouseList({
          BASE_DATE: baseDate,
          PROD_CD: prodCodes?.join('∬'),
          WH_CD: whCode,
          ZERO_FLAG: includeZeroStock ? 'Y' : 'N',
          BAL_FLAG: includeBalanceExcluded ? 'Y' : 'N',
          DEL_GUBUN: includeDiscontinued ? 'Y' : 'N',
        });
        return formatResult({ account, date: baseDate, count: inventory.length, inventory });
      } catch (error) {
        return formatError(error);
      }
    }
  );

  server.tool(
    'ecount_get_purchase_orders',
    '발주서 조회. 시작일·종료일(YYYYMMDD, 최대 30일) 필수, 거래처·품목으로 거를 수 있음. ' +
      '[호출제한: 계정마다 10분/1회, 결과 10분 캐시]',
    { account: AccountSchema, ...schemas.GetPurchaseOrdersSchema },
    async ({ account, baseDateFrom, baseDateTo, customerCode, prodCode, page }) => {
      try {
        const days =
          (Date.UTC(+baseDateTo.slice(0, 4), +baseDateTo.slice(4, 6) - 1, +baseDateTo.slice(6, 8)) -
            Date.UTC(+baseDateFrom.slice(0, 4), +baseDateFrom.slice(4, 6) - 1, +baseDateFrom.slice(6, 8))) /
          86400000;
        if (days < 0 || days > 30) {
          return formatError(new Error('발주서조회는 시작일~종료일이 30일 이내여야 합니다 (이카운트 제한)'));
        }
        const current = page ?? 1;
        const { orders, totalCount } = await clientOf(account).getPurchaseOrders({
          BASE_DATE_FROM: baseDateFrom,
          BASE_DATE_TO: baseDateTo,
          CUST: customerCode,
          PROD_CD: prodCode,
          PAGE_CURRENT: current,
        });
        return formatResult({
          account,
          period: { from: baseDateFrom, to: baseDateTo },
          page: current,
          count: orders.length,
          totalCount,
          morePages: current * 100 < totalCount,
          orders,
        });
      } catch (error) {
        return formatError(error);
      }
    }
  );

  server.tool(
    'ecount_match_purchase_orders',
    '발주 대조(조회만). 명세서 줄(거래처·품목·수량·일자)을 같은 기간 발주서와 맞춰 봅니다: 일치 / 수량 다름 / 발주 없음, 납기보다 늦은 입고. ' +
      '구매입력 미리보기 전에 쓰세요. 발주서는 마지막 명세서 일자 기준 30일 전부터 1쪽(100건)만 봅니다. ' +
      '이미 입고 처리된 발주인지는 알 수 없습니다. [호출제한: 발주 계정마다 10분/1회, 결과 10분 캐시]',
    {
      account: AccountSchema.describe('발주서를 볼 계정 (발주를 넣은 계정)'),
      items: z
        .array(
          z.object({
            CUST: z.string().max(30).optional().describe('거래처코드'),
            PROD_CD: z.string().min(1).max(20).describe('품목코드'),
            QTY: z.string().describe('명세서 수량'),
            IO_DATE: z.string().regex(/^\d{8}$/).optional().describe('입고일 YYYYMMDD'),
          })
        )
        .min(1)
        .max(300)
        .describe('대조할 명세서 줄'),
    },
    async ({ account, items }) => {
      try {
        const win = poWindow(items, todaySeoul());
        if (win.tooWide) {
          return formatError(
            new Error(`명세서 일자가 30일보다 넓게 퍼져 있습니다. ${win.from} 이후 줄끼리 나눠서 대조하세요 (발주서조회 30일 제한)`)
          );
        }
        const { orders, totalCount } = await clientOf(account).getPurchaseOrders({
          BASE_DATE_FROM: win.from,
          BASE_DATE_TO: win.to,
          PAGE_CURRENT: 1,
        });
        const lines = matchPurchaseOrders(items, orders as unknown as Record<string, unknown>[]);
        const count = (v: string) => lines.filter((l) => l.판정 === v).length;
        return formatResult({
          account: accountName(account, rules),
          발주서기간: win,
          발주서건수: { 받은건수: orders.length, 전체: totalCount },
          ...(totalCount > orders.length
            ? { 주의: `발주서가 ${totalCount}건이라 앞 ${orders.length}건만 대조했습니다. '발주 없음'이 나와도 실제로는 있을 수 있습니다` }
            : {}),
          요약: { 일치: count('일치'), 수량다름: count('수량 다름'), 발주없음: count('발주 없음') },
          결과: lines,
        });
      } catch (error) {
        return formatError(error);
      }
    }
  );

  if (ctx.mode !== 'write') {
    logger.info('readonly 모드: 저장 도구는 등록하지 않음');
    return;
  }

  // ==========================================================================
  // 저장 (write 모드): 미리보기 → 확인
  // ==========================================================================

  const stage = async (
    kind: SaveKind,
    account: string,
    rows: Record<string, unknown>[],
    execute: (c: EcountClient) => Promise<SaveApiResponseData>
  ): Promise<ToolResult> => {
    try {
      const client = clientOf(account);
      const { errors, warnings } = checkItems(kind, account, rows, rules);
      if (errors.length > 0) {
        await ctx.audit.write({ event: 'rejected', kind, account, rowCount: rows.length, rows, errors, warnings });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                { saved: false, 이유: '규칙에 맞지 않아 확인 대기를 만들지 않았습니다', errors, warnings },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }
      const item = ctx.pending.add({
        kind,
        account,
        rows,
        warnings,
        execute: () => execute(client),
      });
      await ctx.audit.write({
        event: 'preview',
        token: item.token,
        kind,
        account,
        rowCount: rows.length,
        rows,
        warnings,
      });
      return formatResult({
        saved: false,
        안내:
          '아직 저장하지 않았습니다. 아래 내용을 사람이 확인한 뒤 ecount_confirm_save에 토큰을 넣어야 저장됩니다.',
        token: item.token,
        만료: new Date(item.expiresAt).toISOString(),
        종류: KIND_LABELS[kind],
        계정: accountName(account, rules),
        서버: serverName,
        건수: rows.length,
        경고: warnings,
        미리보기: summarize(kind, rows),
      });
    } catch (error) {
      return formatError(error);
    }
  };

  const prodNote =
    rules.productionAccounts.length > 0
      ? ` 생산 계정 ${rules.productionAccounts.map((c) => accountName(c, rules)).join('·')}만 됩니다.`
      : '';
  const stageNote =
    ' 바로 저장되지 않고 미리보기와 확인 토큰만 만듭니다. 저장은 ecount_confirm_save(token).';

  server.tool(
    'ecount_create_purchase',
    '구매입력(구매전표) 준비. 명세서 내용을 넣습니다. UPLOAD_SER_NO가 같은 줄은 한 전표. 먼저 ecount_match_purchase_orders로 발주와 대조하세요.' + stageNote,
    { account: AccountSchema, ...schemas.CreatePurchaseSchema },
    async ({ account, items }) =>
      stage('purchase', account, items, (c) => c.createPurchase(items))
  );

  server.tool(
    'ecount_create_sale',
    '판매입력(판매전표) 준비. UPLOAD_SER_NO가 같은 줄은 한 전표.' + stageNote,
    { account: AccountSchema, ...schemas.CreateSaleSchema },
    async ({ account, items }) => stage('sale', account, items, (c) => c.createSale(items))
  );

  server.tool(
    'ecount_create_goods_receipt',
    '생산입고 준비.' + prodNote + stageNote,
    { account: AccountSchema, ...schemas.CreateGoodsReceiptSchema },
    async ({ account, items }) =>
      stage('goods_receipt', account, items, (c) => c.createGoodsReceipt(items))
  );

  server.tool(
    'ecount_create_goods_issued',
    '생산불출 준비.' + prodNote + stageNote,
    { account: AccountSchema, ...schemas.CreateGoodsIssuedSchema },
    async ({ account, items }) =>
      stage('goods_issued', account, items, (c) => c.createGoodsIssued(items))
  );

  server.tool(
    'ecount_create_job_order',
    '작업지시서 준비.' + prodNote + stageNote,
    { account: AccountSchema, ...schemas.CreateJobOrderSchema },
    async ({ account, items }) =>
      stage('job_order', account, items, (c) => c.createJobOrder(items))
  );

  server.tool(
    'ecount_create_product',
    '품목 신규등록 준비. 새 품목은 담당자 확인이 필요합니다.' + stageNote,
    { account: AccountSchema, ...schemas.CreateProductSchema },
    async ({ account, products }) =>
      stage('product', account, products, (c) => c.createProduct(products))
  );

  server.tool(
    'ecount_create_customer',
    '거래처 신규등록 준비. 새 거래처는 담당자 확인이 필요합니다.' + stageNote,
    { account: AccountSchema, ...schemas.CreateCustomerSchema },
    async ({ account, customers }) =>
      stage('customer', account, customers, (c) => c.createCustomer(customers))
  );

  server.tool(
    'ecount_list_pending',
    '확인 대기 중인 저장 목록 (토큰, 종류, 계정, 건수, 경고). 인자 없음.',
    {},
    async () =>
      formatResult(
        ctx.pending.list().map((p) => ({
          token: p.token,
          종류: KIND_LABELS[p.kind],
          계정: p.account,
          건수: p.rows.length,
          경고: p.warnings,
          만료: new Date(p.expiresAt).toISOString(),
        }))
      )
  );

  server.tool(
    'ecount_cancel_save',
    '확인 대기 중인 저장을 취소합니다.',
    { token: z.string().min(1).describe('미리보기에서 받은 토큰') },
    async ({ token }) => {
      const item = ctx.pending.cancel(token);
      if (!item) return formatResult({ message: `없는 토큰입니다: ${token}` });
      await ctx.audit.write({ event: 'cancelled', token: item.token, kind: item.kind, account: item.account });
      return formatResult({ cancelled: true, token: item.token });
    }
  );

  server.tool(
    'ecount_confirm_save',
    '⚠ 실제 저장. 사람이 미리보기를 확인한 뒤에만 부르세요. 토큰은 한 번만 쓸 수 있고 30분 뒤 만료됩니다. ' +
      `[${serverName}에 저장됩니다]`,
    { token: z.string().min(1).describe('미리보기에서 받은 토큰') },
    async ({ token }) => {
      const item = ctx.pending.take(token);
      if (item === undefined) {
        return formatError(new Error(`없는 토큰이거나 이미 쓴 토큰입니다: ${token}`));
      }
      if (item === 'expired') {
        await ctx.audit.write({ event: 'expired', token });
        return formatError(new Error(`만료된 토큰입니다. 미리보기부터 다시 하세요: ${token}`));
      }
      try {
        const result = (await item.execute()) as SaveApiResponseData;
        const out = saveResult(result);
        await ctx.audit.write({
          event: out.failed > 0 ? (out.success > 0 ? 'partial' : 'save_failed') : 'saved',
          token: item.token,
          kind: item.kind,
          account: item.account,
          rowCount: item.rows.length,
          result: out,
        });
        const body = {
          saved: out.failed === 0,
          종류: KIND_LABELS[item.kind],
          계정: accountName(item.account, rules),
          서버: serverName,
          ...(out.failed > 0
            ? {
                주의:
                  out.success > 0
                    ? `${out.success}건은 저장되고 ${out.failed}건은 실패했습니다. 저장된 전표를 확인하고, 실패한 줄만 고쳐서 새로 미리보기 하세요 (전체를 다시 넣으면 중복).`
                    : `${out.failed}건 모두 실패했습니다. 저장된 것은 없습니다. failedDetails를 보고 고쳐서 새로 미리보기 하세요.`,
              }
            : {}),
          ...out,
        };
        return out.failed > 0 ? { ...formatResult(body), isError: true as const } : formatResult(body);
      } catch (error) {
        await ctx.audit.write({
          event: 'failed',
          token: item.token,
          kind: item.kind,
          account: item.account,
          message: formatErrorMessage(error),
        });
        return formatError(error);
      }
    }
  );
}
