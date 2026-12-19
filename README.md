# ecount-mcp-guarded

이카운트(ECOUNT) ERP **오픈 API**를 Claude Code 같은 MCP 클라이언트에서 쓰게 해 주는 MCP 서버입니다.
여러 회사코드(계정)를 한 서버에서 쓰고, **기본은 조회 전용**이며, 저장은 **미리보기 → 사람 확인** 뒤에만 됩니다.

[cobbleai/mcp-server-ecount](https://github.com/cobbleai/mcp-server-ecount)(MIT)를 고친 판입니다.
원작자 표시는 `LICENSE`, 가져온 원본 커밋은 `UPSTREAM_COMMIT`에 있습니다.

> 이카운트 공식 제품이 아닙니다. 이카운트와 관련 없는 개인 수정판입니다.

## 원본에서 바꾼 점

| 바꾼 것 | 내용 |
|---|---|
| 여러 계정 | 회사코드 여러 개를 한 서버에서 씁니다. 모든 도구에 `account`가 **필수**라서 계정을 빼먹을 수 없습니다 |
| 계정별 호출 제한 | 호출 제한·오류 카운터·조회 캐시를 계정마다 따로 둡니다 (원본은 하나를 같이 써서 계정이 섞였습니다) |
| 조회 전용 기본 | `ECOUNT_MODE`를 안 주면 `readonly`. 저장 도구 자체가 안 보입니다 |
| 저장 전 확인 | `write` 모드에서도 저장 도구는 **미리보기와 6자리 토큰**만 만듭니다. `ecount_confirm_save(토큰)`을 불러야 실제로 저장됩니다. 토큰은 한 번만, 30분 동안만 쓸 수 있습니다 |
| 저장 전 점검 | 공통: 일자 없음·형식 오류·미래·45일 넘음, 수량 0 이하, 수량×단가≠공급가액, 부가세≠10%, 거래처·창고 없음, 신규 품목·거래처. 회사별: 규칙 파일(아래)로 생산 계정 제한, 소모품 창고, 계정별 창고 앞자리 |
| 작업 기록 | 미리보기·저장·취소·실패를 `ECOUNT_STATE_DIR/audit-YYYYMM.jsonl`에 남깁니다. 인증키·세션ID는 남기지 않습니다 |
| 발주서조회 | 원본의 주소·요청 형식을 공식 설명서대로 고침 (`/OAPI/V2/Purchases/GetPurchasesOrderList`, `CUST_CD`, `ListParam`, 30일까지) |
| 품목 조회 제한 | 단건 품목 조회도 다건 API를 쓰므로 10분/1회 제한으로 셈 |
| 뺀 기능 | 견적서, 주문서, 회계전표(매출·매입), 쇼핑몰 주문, 출퇴근, 게시판 |
| 로그인 시점 | 시작할 때 한꺼번에 로그인하지 않고, 계정을 처음 쓸 때 로그인합니다 |

## 도구

- 조회(항상): `ecount_test_connection`, `ecount_server_status`, `ecount_get_product(s)`, `ecount_get_inventory(_list)`,
  `ecount_get_inventory_by_warehouse(_list)`, `ecount_get_purchase_orders`,
  `ecount_match_purchase_orders`(입고 명세서 줄을 발주서와 대조: 일치·수량 다름·발주 없음·납기 지남. 조회만, 30일·100건까지)
- 저장 준비(write 모드): `ecount_create_purchase`, `ecount_create_sale`, `ecount_create_goods_receipt`,
  `ecount_create_goods_issued`, `ecount_create_job_order`, `ecount_create_product`, `ecount_create_customer`
- 확인(write 모드): `ecount_list_pending`, `ecount_cancel_save`, **`ecount_confirm_save`**

판매현황·구매현황 같은 목록 조회 API는 이카운트 오픈 API에 없어서 이 서버로도 받을 수 없습니다.

## 설치

Node.js 18 이상.

```bash
git clone https://github.com/<이 저장소>.git
cd ecount-mcp-guarded
npm install
npm run build
```

Windows에서 PowerShell이 `npm`을 막으면 `npm.cmd`로 실행하세요.

## 환경변수

| 이름 | 뜻 |
|---|---|
| `ECOUNT_<코드>_USER_ID` | 계정(회사코드 6자리)별 마스터 ID. 예: `ECOUNT_111111_USER_ID` |
| `ECOUNT_<코드>_API_KEY` | 계정별 실서버 API 인증키 |
| `ECOUNT_<코드>_TEST_API_KEY` | 계정별 테스트 인증키 (`ECOUNT_USE_TEST_SERVER=true`일 때만 읽음) |
| `ECOUNT_ACCOUNTS` | 쓸 계정, 쉼표로. 생략하면 `USER_ID`가 있는 계정 전부. 목록을 줬는데 키가 빠지면 시작하지 않습니다 |
| `ECOUNT_MODE` | `readonly`(기본) 또는 `write` |
| `ECOUNT_USE_TEST_SERVER` | `true`면 테스트 서버(sboapi) |
| `ECOUNT_STATE_DIR` | 세션·호출 제한·작업 기록 폴더 (기본 `~/.ecount-mcp`) |
| `ECOUNT_RULES_FILE` | 회사별 점검 규칙 JSON (기본: 패키지 폴더의 `rules.json`, 없으면 공통 점검만) |

**인증키는 OS 사용자 환경변수에 직접** 넣으세요. 채팅, MCP 등록 명령, 저장소에는 넣지 않습니다.
Windows: 시작 → "시스템 환경 변수 편집" → 환경 변수 → 사용자 변수. 바꾼 뒤에는 터미널 창을 모두 닫고 다시 여세요.

## 회사별 점검 규칙 (`rules.json`)

`rules.example.json`을 `rules.json`으로 복사해 고칩니다. `rules.json`은 `.gitignore`에 있습니다.

```json
{
  "labels": { "111111": "생산", "222222": "판매A", "333333": "판매B" },
  "productionAccounts": ["111111"],
  "consumableWarehouses": ["104", "204"],
  "warehousePrefixes": { "222222": ["1"], "333333": ["2", "5"] },
  "expectFields": { "purchase": { "IO_TYPE": "21" } }
}
```

| 키 | 하는 일 |
|---|---|
| `labels` | 계정 코드 옆에 보여 줄 이름 |
| `productionAccounts` | 생산입고·생산불출·작업지시서를 이 계정에서만 허용 (다른 계정이면 **막음**). 이 계정에 구매·판매를 넣으면 경고 |
| `consumableWarehouses` | 이 창고를 쓰면 경고 |
| `warehousePrefixes` | 계정 창고코드의 앞자리. 다르면 경고 |
| `expectFields` | 전표 종류별 칸의 보통 값. 다르면 경고 (`""`는 비워야 하는 칸) |

## Claude Code 등록

처음에는 **테스트 서버 + 조회 전용 + 계정 하나**로 시작하세요.

```bash
claude mcp add ecount --scope user -e ECOUNT_USE_TEST_SERVER=true -e ECOUNT_MODE=readonly -e ECOUNT_ACCOUNTS=111111 -- node /경로/ecount-mcp-guarded/dist/index.js
```

`write` 모드를 켤 때는 **반드시** Claude Code 설정(`~/.claude/settings.json`)에서 확인 도구를 "매번 묻기"로 두세요.
그러면 AI가 혼자 저장할 수 없고 사람이 매번 승인해야 합니다. `allow`에는 넣지 마세요.

```json
{
  "permissions": {
    "ask": ["mcp__ecount__ecount_confirm_save"]
  }
}
```

## 이카운트 쪽 준비 (공식 오픈 API 안내 기준)

- 메뉴: Self-Customizing > 정보관리 > API인증키발급 > API인증현황. 여기서 인증키 발급과 **IP 등록**(최대 20개)을 합니다.
- **IP는 회사코드(계정)마다 따로 등록**합니다. 안 하면 로그인부터 "인증 정보가 올바르지 않습니다"로 실패합니다.
- 실제 인증키는 **검증된 API만** 쓸 수 있습니다. 쓸 API를 테스트 인증키로 테스트 서버에서 한 번 성공하면 회사 단위로 검증됩니다.
  검증 뒤에 실제 키를 다시 받을 필요는 없었습니다.
- 테스트 인증키는 2주(연장 3번). 같은 요청을 반복하면 예고 없이 막힐 수 있으니 API마다 한 번씩만 시험하세요.
- **테스트 서버도 실제 장부 데이터를 읽는 것으로 보였습니다.** 저장 API를 테스트 서버로 시험하면 실제 장부에 들어갈 수 있다고 보고 조심하세요.
- 입력 API(구매입력 등)는 그 입력 메뉴의 웹자료올리기 항목이 설정돼 있어야 합니다.

## 검증 상태

| API | 상태 |
|---|---|
| 품목조회, 재고현황(단건·다건), 창고별재고현황(단건·다건), 발주서조회 | 실제 계정에서 테스트 서버·실서버 동작 확인 |
| 구매입력 | 공식 설명서와 대조했습니다. 수량 필수, 거래유형·구매No.·부대비용·발주연동 등 칸 추가, 모르는 칸은 거부, 소수 자릿수·자동계산 없음(단가만 넣으면 공급가액·부가세 0원) 경고, 일부만 저장되면 `saved: false`와 실패 줄을 돌려줍니다. **실제 저장 시험은 아직입니다** |
| **그 밖의 저장 API** | **공식 설명서와 아직 대조하지 않았고 실제 저장도 시험하지 않았습니다.** 원본의 주소 중 일부(`BasicProduct/SaveBasicProduct`, `BasicCust/SaveBasicCust`)는 다른 문서와도 다릅니다. `write` 모드를 쓰기 전에 쓸 API마다 공식 설명서와 대조하세요 |

## 이카운트 호출 제한

- Zone·로그인·다건 조회: 10분에 1번 / 단건 조회: 1초에 1번 / 저장: 10초에 1번 (테스트 서버는 더 짧음)
- 1회 300건, 하루 5,000건, 1시간 연속 오류 30건이면 막힘. HTTP 302·412는 한도 초과
- 같은 회사 안에서는 사용자 ID가 달라도 합쳐집니다. 다른 자동화와 같은 시간에 돌리지 마세요

## 개발

```bash
npm install
npm test
npm run build
```

## 라이선스

MIT. 원본 저작권 표시는 `LICENSE`에 그대로 있습니다.
