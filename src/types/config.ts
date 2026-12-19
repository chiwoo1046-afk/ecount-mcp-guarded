/**
 * ECOUNT MCP Server Configuration Types
 *
 * 수정판: 여러 회사코드(계정)를 한 서버에서 고르고,
 * 기본은 조회 전용(readonly)이며 저장은 ECOUNT_MODE=write 일 때만 열린다.
 * 회사마다 다른 점검 규칙(계정 이름·창고·생산 계정)은 규칙 파일(JSON)에 둔다.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * ECOUNT API 인증 설정
 */
export interface EcountCredentials {
  /** 회사코드 (6자리) */
  comCode: string;
  /** 사용자 ID (마스터 ID) */
  userId: string;
  /** API 인증키 */
  apiCertKey: string;
}

/**
 * Retry 설정 (Exponential Backoff)
 */
export interface RetryOptions {
  /** 최대 재시도 횟수 (기본: 3) */
  maxAttempts?: number;
  /** 초기 대기 시간 ms (기본: 2000) */
  initialDelayMs?: number;
  /** 최대 대기 시간 ms (기본: 8000) */
  maxDelayMs?: number;
}

/**
 * 서버 환경 설정
 */
export interface ServerConfig {
  /** 테스트 서버 사용 여부 (기본: false) */
  useTestServer?: boolean;
  /** 디버그 로깅 활성화 (기본: false) */
  debug?: boolean;
  /** 세션 파일 저장 경로 */
  sessionFilePath?: string;
  /** Rate Limit 상태 파일 저장 경로 (멀티 프로세스 지원용) */
  rateLimitFilePath?: string;
  /** 캐시 TTL (밀리초, 기본: 10분) */
  cacheTtlMs?: number;
  /** Exponential Backoff 재시도 설정 */
  retry?: RetryOptions;
}

/**
 * 계정 하나의 MCP 클라이언트 설정
 */
export interface EcountMcpConfig {
  credentials: EcountCredentials;
  server?: ServerConfig;
}

/**
 * 회사별 저장 전 점검 규칙 (규칙 파일 JSON과 같은 모양)
 *
 * 모두 비워 두면 공통 점검(일자·금액·부가세·수량)만 한다.
 */
export interface CompanyRules {
  /** 계정 코드 → 보여 줄 이름 (예: {"111111": "본사"}) */
  labels: Record<string, string>;
  /** 생산입고·생산불출·작업지시서를 넣는 계정. 비우면 제한 없음 */
  productionAccounts: string[];
  /** 재고에서 빼는 소모품 창고 코드. 이 창고를 쓰면 경고 */
  consumableWarehouses: string[];
  /** 계정 코드 → 그 계정 창고코드의 앞자리들. 다르면 경고 */
  warehousePrefixes: Record<string, string[]>;
  /**
   * 전표 종류 → 칸 → 기대값. 값이 다르면 경고 ("" = 비워야 함).
   * 예: {"purchase": {"IO_TYPE": "21", "EMP_CD": ""}}
   */
  expectFields: Record<string, Record<string, string>>;
}

export const EMPTY_RULES: CompanyRules = {
  labels: {},
  productionAccounts: [],
  consumableWarehouses: [],
  warehousePrefixes: {},
  expectFields: {},
};

/** 패키지 폴더 (dist/types 또는 src/types 에서 두 칸 위) */
const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function strList(v: unknown, where: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new Error(`규칙 파일의 ${where}는 문자열 목록이어야 합니다`);
  }
  return v as string[];
}

/** 규칙 JSON 검사 */
export function parseRules(raw: unknown): CompanyRules {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('규칙 파일은 JSON 객체여야 합니다');
  }
  const r = raw as Record<string, unknown>;
  const labels: Record<string, string> = {};
  if (r.labels !== undefined) {
    if (typeof r.labels !== 'object' || r.labels === null || Array.isArray(r.labels)) {
      throw new Error('규칙 파일의 labels는 {"코드": "이름"} 이어야 합니다');
    }
    for (const [k, v] of Object.entries(r.labels)) {
      if (typeof v !== 'string') throw new Error(`규칙 파일 labels.${k}는 문자열이어야 합니다`);
      labels[k] = v;
    }
  }
  const warehousePrefixes: Record<string, string[]> = {};
  if (r.warehousePrefixes !== undefined) {
    if (typeof r.warehousePrefixes !== 'object' || r.warehousePrefixes === null || Array.isArray(r.warehousePrefixes)) {
      throw new Error('규칙 파일의 warehousePrefixes는 {"코드": ["1"]} 이어야 합니다');
    }
    for (const [k, v] of Object.entries(r.warehousePrefixes)) {
      warehousePrefixes[k] = strList(v, `warehousePrefixes.${k}`);
    }
  }
  const expectFields: Record<string, Record<string, string>> = {};
  if (r.expectFields !== undefined) {
    if (typeof r.expectFields !== 'object' || r.expectFields === null || Array.isArray(r.expectFields)) {
      throw new Error('규칙 파일의 expectFields는 {"purchase": {"칸": "값"}} 이어야 합니다');
    }
    for (const [kind, fields] of Object.entries(r.expectFields)) {
      if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
        throw new Error(`규칙 파일 expectFields.${kind}는 {"칸": "값"} 이어야 합니다`);
      }
      expectFields[kind] = {};
      for (const [k, v] of Object.entries(fields)) {
        if (typeof v !== 'string') throw new Error(`규칙 파일 expectFields.${kind}.${k}는 문자열이어야 합니다`);
        expectFields[kind][k] = v;
      }
    }
  }
  return {
    labels,
    expectFields,
    productionAccounts: strList(r.productionAccounts, 'productionAccounts'),
    consumableWarehouses: strList(r.consumableWarehouses, 'consumableWarehouses'),
    warehousePrefixes,
  };
}

/**
 * 규칙 파일 읽기: ECOUNT_RULES_FILE → 없으면 패키지 폴더의 rules.json → 없으면 빈 규칙
 */
export function loadRules(env: Env = process.env, packageDir: string = PACKAGE_DIR): CompanyRules {
  const explicit = env.ECOUNT_RULES_FILE?.trim();
  const path = explicit || join(packageDir, 'rules.json');
  if (!existsSync(path)) {
    if (explicit) throw new Error(`ECOUNT_RULES_FILE 파일이 없습니다: ${explicit}`);
    return EMPTY_RULES;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (e) {
    throw new Error(`규칙 파일을 읽지 못했습니다 (${path}): ${e instanceof Error ? e.message : e}`);
  }
  return parseRules(raw);
}

export type ServerMode = 'readonly' | 'write';

/** 계정 하나 */
export interface AccountConfig {
  code: string;
  label: string;
  config: EcountMcpConfig;
}

/** 전체 서버 설정 */
export interface MultiAccountConfig {
  accounts: AccountConfig[];
  mode: ServerMode;
  useTestServer: boolean;
  debug: boolean;
  /** 세션·호출제한·기록 파일을 두는 폴더 */
  stateDir: string;
  /** 확인 대기 전표의 유효 시간 (ms) */
  pendingTtlMs: number;
  /** 회사별 점검 규칙 */
  rules: CompanyRules;
}

type Env = Record<string, string | undefined>;

/**
 * 환경변수에서 설정 로드
 *
 * ECOUNT_ACCOUNTS      쓸 계정 목록, 쉼표로 구분 (예: 111111,222222). 생략하면 ECOUNT_<코드>_USER_ID 가 있는 계정 전부
 * ECOUNT_<코드>_USER_ID / ECOUNT_<코드>_API_KEY  계정별 마스터 ID와 인증키
 * ECOUNT_<코드>_TEST_API_KEY  테스트 서버용 테스트 인증키 (ECOUNT_USE_TEST_SERVER=true일 때만)
 * ECOUNT_MODE          readonly(기본) | write
 * ECOUNT_USE_TEST_SERVER  true면 테스트 서버(sboapi)
 * ECOUNT_STATE_DIR     상태 파일 폴더 (기본: ~/.ecount-mcp)
 * ECOUNT_RULES_FILE    회사별 점검 규칙 JSON (기본: 패키지 폴더의 rules.json, 없으면 공통 점검만)
 */
export function loadConfigFromEnv(
  env: Env = process.env,
  rules: CompanyRules = loadRules(env)
): MultiAccountConfig {
  const useTestServer = env.ECOUNT_USE_TEST_SERVER === 'true';
  const debug = env.DEBUG === 'true';
  const modeRaw = (env.ECOUNT_MODE ?? 'readonly').trim().toLowerCase();
  if (modeRaw !== 'readonly' && modeRaw !== 'write') {
    throw new Error(`ECOUNT_MODE는 readonly 또는 write만 됩니다: ${env.ECOUNT_MODE}`);
  }
  const mode = modeRaw as ServerMode;
  const stateDir = env.ECOUNT_STATE_DIR || join(homedir(), '.ecount-mcp');
  const cacheTtlMs = env.ECOUNT_CACHE_TTL_MS ? parseInt(env.ECOUNT_CACHE_TTL_MS, 10) : undefined;

  const explicit = env.ECOUNT_ACCOUNTS?.split(',').map((s) => s.trim()).filter(Boolean);
  const found = Object.keys(env)
    .map((k) => /^ECOUNT_(\d{6})_USER_ID$/.exec(k)?.[1])
    .filter((c): c is string => c !== undefined)
    .sort();
  const codes = explicit && explicit.length > 0 ? explicit : found;

  const accounts: AccountConfig[] = [];
  const missing: string[] = [];
  for (const code of codes) {
    if (!/^\d{6}$/.test(code)) {
      throw new Error(`계정 코드는 숫자 6자리여야 합니다: ${code}`);
    }
    const userId = env[`ECOUNT_${code}_USER_ID`];
    // 테스트 서버는 테스트 인증키(2주)를 따로 쓴다. 실제 키와 섞이지 않게 이름을 나눈다.
    const apiCertKey = useTestServer
      ? env[`ECOUNT_${code}_TEST_API_KEY`]
      : env[`ECOUNT_${code}_API_KEY`];
    if (!userId || !apiCertKey) {
      missing.push(code);
      continue;
    }
    const prefix = `${useTestServer ? 'test' : 'prod'}-${code}`;
    accounts.push({
      code,
      label: rules.labels[code] ?? code,
      config: {
        credentials: { comCode: code, userId, apiCertKey },
        server: {
          useTestServer,
          debug,
          sessionFilePath: join(stateDir, `${prefix}-session.json`),
          rateLimitFilePath: join(stateDir, `${prefix}-ratelimit.json`),
          cacheTtlMs,
        },
      },
    });
  }

  // 목록을 직접 준 경우에는 하나라도 빠지면 멈춘다 (엉뚱한 계정으로 가는 일 방지)
  if (explicit && explicit.length > 0 && missing.length > 0) {
    throw new Error(
      `계정 ${missing.join(', ')}의 ECOUNT_<코드>_USER_ID / ECOUNT_<코드>_${useTestServer ? 'TEST_' : ''}API_KEY 가 없습니다`
    );
  }
  if (accounts.length === 0) {
    throw new Error(
      '쓸 수 있는 계정이 없습니다. ECOUNT_<코드>_USER_ID 와 ECOUNT_<코드>_API_KEY 를 넣어 주세요'
    );
  }

  return {
    accounts,
    mode,
    useTestServer,
    debug,
    stateDir,
    pendingTtlMs: 30 * 60 * 1000,
    rules,
  };
}
