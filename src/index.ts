#!/usr/bin/env node
/**
 * 이카운트 오픈 API MCP 서버 (여러 계정·조회 전용 기본·저장 전 확인)
 *
 * 원본: cobbleai/mcp-server-ecount (MIT). 바꾼 점은 ../README.md 참고.
 */

import { loadConfigFromEnv } from './types/config.js';
import { runServer } from './server.js';

const VERSION = '0.2.0';
const NAME = 'ecount-mcp-guarded';

const HELP = `
${NAME} v${VERSION} — 이카운트 오픈 API MCP 서버

환경변수:
  ECOUNT_<코드>_USER_ID   계정(회사코드)별 마스터 ID (예: ECOUNT_111111_USER_ID)
  ECOUNT_<코드>_API_KEY   계정별 API 인증키 (실서버)
  ECOUNT_<코드>_TEST_API_KEY  계정별 테스트 인증키 (테스트 서버일 때)
  ECOUNT_ACCOUNTS         쓸 계정, 쉼표로 (예: 111111,222222). 생략하면 USER_ID가 있는 계정 전부
  ECOUNT_MODE             readonly(기본, 조회만) | write(저장 준비·확인 도구 추가)
  ECOUNT_USE_TEST_SERVER  true면 테스트 서버 (테스트 인증키일 때)
  ECOUNT_STATE_DIR        세션·호출제한·작업기록 폴더 (기본 ~/.ecount-mcp)
  ECOUNT_RULES_FILE       회사별 점검 규칙 JSON (기본: 패키지 폴더 rules.json, 예시 rules.example.json)
  DEBUG                   true면 자세한 로그(stderr)
`;

async function main(): Promise<void> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(HELP);
    process.exit(0);
  }
  if (process.argv.includes('--version') || process.argv.includes('-v')) {
    console.log(VERSION);
    process.exit(0);
  }
  try {
    const config = loadConfigFromEnv();
    await runServer({ config, name: NAME, version: VERSION });
  } catch (error) {
    // stdout은 MCP 통신용이라 stderr로만 쓴다. 인증키는 메시지에 넣지 않는다.
    console.error('이카운트 MCP 서버 시작 실패:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

main();
