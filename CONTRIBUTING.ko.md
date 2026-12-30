[English](CONTRIBUTING.md) | 한국어

# BaboJUBot 기여 및 개발 가이드

이 문서는 BaboJUBot에 기여하는 방법, 로컬 개발 환경 구성, 데모 시나리오, 로컬 검사 및 CI 통과 기준을 안내합니다. 제품 소개와 사용자 시작 방법은 `README.ko.md`, 재시작 복구와 종료 방법은 [서버 운영](docs/operations.md)을 참고하세요.

## 기여 방법

외부 기여자와 AI 코딩 에이전트의 기여 모두 환영합니다. PR을 올리기 전에 아래 규칙을 따라 주세요.

- **이슈부터 시작하기:** 먼저 기존 이슈를 확인하세요. 규모가 크거나 설계 선택이 필요한 변경은 구현 전에 이슈를 열어 범위와 방향을 맞추는 것을 권장합니다. 저장소의 이슈 템플릿을 사용해 주세요:
  - [버그 제보](.github/ISSUE_TEMPLATE/bug.md)
  - [작업 티켓](.github/ISSUE_TEMPLATE/ticket.md)
  - [기능 명세](.github/ISSUE_TEMPLATE/spec.md)
- **브랜치와 PR 형식:** 작업 브랜치(외부 기여자는 fork의 브랜치)에서 작업하고 `main`을 대상으로 PR을 열어 주세요. [PR 양식](.github/PULL_REQUEST_TEMPLATE.md)을 따릅니다.
- **언어와 커밋:** 커밋 메시지, GitHub 이슈, PR 본문은 **영어**로 작성합니다. 커밋 메시지는 [커밋 규칙](docs/agents/public-content.md#commits-and-branches)(`<type>(<scope>): <summary>`)을 따릅니다.
- **AI 에이전트를 활용한 기여:** AI 코딩 에이전트를 사용하는 경우에도 `AGENTS.md`와 [CODING_STANDARDS.md](docs/agents/CODING_STANDARDS.md)를 따르도록 안내해 주세요. 제출하는 변경을 이해하고 직접 검토·검증할 책임은 기여자에게 있습니다.
- **품질 관문 (필수):** 모든 PR은 [CODING_STANDARDS.md](docs/agents/CODING_STANDARDS.md)를 준수하고 정적 분석·시험·필수 CI 검사(`ci / …`)를 통과해야 합니다:
  - `pnpm verify:changed` (바뀐 것과 관련된 로컬 시험; 모든 묶음은 CI가 돌림)
  - `pnpm lint` (`eslint-disable` 인라인 주석 금지; [개발 시작](#개발-시작) 참고)
  - `pnpm typecheck`
  - `pnpm check`
  - 관련 `pnpm test` 및 `pnpm test:e2e`
- **리뷰 및 메인테이너 수정:** 메인테이너가 수정을 요청하거나, 사소한 수정·정리·리베이스 등을 위해 PR 브랜치에 직접 커밋을 올릴 수 있습니다. PR 생성 시 GitHub의 **Allow edits by maintainers** 옵션을 켜 두는 것을 권장합니다.

## 개발 시작

### 사전 요구사항

- **Node.js**: 24.x 중 24.20.0 이상 (`package.json`의 `engines`; `.npmrc`에 따라 더 낮은 판에서는 `pnpm install`이 거부합니다)
- **pnpm**: 10.33.0 (`package.json`에 고정)
- **Git**
- **Rust (`rustup`)** 및 **시스템 C 링커** (Linux `cc`, macOS Xcode Command Line Tools, Windows MSVC 빌드 도구) — 실행 시도마다 띄우는 네이티브 감독 실행기(`packages/process/supervisor`)를 checkout에서 빌드하는 데 필요합니다. Rust 버전은 `packages/process/supervisor/rust-toolchain.toml`에 고정되어 있으며 `rustup`이 자동으로 설치합니다. 감독 실행기를 빌드하지 않으면 서버와 시험이 실행 시도를 띄우지 않고 그 이유를 보고합니다([ADR-0006](docs/adr/0006-per-run-native-supervisor.md)).
- **GitHub CLI (`gh`)**: 인증 완료 상태, GitHub 이슈·PR 작업에 필요합니다.

### 설치 및 주요 명령

```bash
pnpm install
pnpm --filter @babojubot/process run build
pnpm dev
```

| 명령 | 용도 및 주의사항 |
| --- | --- |
| `pnpm --filter @babojubot/process run build` | 이 시스템 대상으로 감독 실행기를 빌드합니다. 감독 실행기 소스나 `Cargo.lock`이 바뀌면 다시 실행합니다. |
| `pnpm dev` | 개발용 hot reload 모드. 서버(`http://127.0.0.1:3100`, 내장 가짜 프로바이더 데모)와 대시보드(`http://127.0.0.1:5173`)를 함께 띄웁니다. |
| `pnpm test` | 패키지별 Vitest(서버·DB 테스트는 실행마다 embedded Postgres 하나를 띄우고 테스트마다 DB를 복제) 후 `pnpm test:root`(테스트 실패 종료 코드 확인 및 boot-check 시험)를 실행합니다. |
| `pnpm test:e2e` | 프로덕션 빌드된 대시보드로 Playwright E2E를 실행합니다. 처음 한 번 `pnpm --filter @babojubot/web exec playwright install chromium`이 필요합니다. |
| `pnpm typecheck` | 전체 패키지, 패키지 밖 도구(`typecheck:tools`), 남은 JS(`typecheck:js`)를 모두 타입 검사합니다. |
| `pnpm typecheck:src` | 제품 코드만 타입 검사합니다. |
| `pnpm typecheck:test` | 시험 코드를 시작점으로 타입 검사합니다(가져다 쓰는 제품 코드 포함). |
| `pnpm typecheck:tools` | 패키지 밖 TypeScript(에이전트 도구·`.ts` 스크립트)를 엄격 설정(`tsconfig.tools.json`)으로 타입 검사합니다. `pnpm typecheck`에 포함됩니다. |
| `pnpm typecheck:js` | 남은 JS(스크립트·가짜 프로그램·JS 시험)를 타입 검사합니다. `pnpm typecheck`, CI(`ci / typecheck`), `verify:changed`에 포함됩니다. |
| `pnpm lint` | 시험 코드 전용 규칙(폴더 삭제는 `removeFolder` 사용 등)과 제품 코드 규칙(외부 데이터 검증 후 사용, 파싱 직후 타입 단언 금지, 비동기 실패 방치 금지, 폐기 예정 API 금지, 프로그램 실행은 `@babojubot/process`로만)을 검사합니다. 인라인 주석(`eslint-disable`, `/* eslint … */`, `/* global */`)은 효과가 없고 오류로 실패하며, 불가피한 예외는 이유와 함께 `eslint.config.js`에 좁혀 등록합니다. |
| `pnpm check` | 아래 검사를 차례로 실행합니다. `node:test` 묶음은 `scripts/run-node-tests.mjs <묶음>[,<묶음>...]`이 `scripts/test-suites.ts` 정의대로 실행해 CI에서 묶음별 실행·통과 수를 판정하며, 추가 Bash 없이 Node로 동작합니다. 실행기는 시험 파일마다 그 묶음의 티어와 소유자를 넘기고 `ownedTest`는 그 묶음이 덮지 못하는 시험을 거절하므로, `node:test` 파일은 `node --test`가 아니라 실행기로 돌립니다. `node scripts/run-node-tests.mjs <묶음> <파일>...`은 묶음 하나의 일부를 돌리며, 보고 폴더를 주거나 요구하는 곳에서는 거절합니다(일부의 보고서는 수 확인을 통과할 수 없음). |
| `pnpm check:docs` | Markdown과 코드 주석의 로컬 링크와 절·Git 무시 경로·필수 파일·worker 설정 검사(`scripts/check-project.mjs`)와 코드 지도의 파일 표기·심볼·시험 이름·패키지 입구·`pnpm` 스크립트 검사(`scripts/check-code-map.mjs`)를 실행합니다. |
| `pnpm check:comments` | `pnpm lint`의 주석 규칙(작업 기록 금지, 구분선 금지, 이어진 주석은 120자 3줄까지)을 ESLint가 읽지 않는 추적 파일에 적용합니다: Rust, SQL, shell, PowerShell, CSS, HTML, Dockerfile, TOML, `#` 줄 주석·INI 파일, 일반 텍스트(`.txt`), 주석 있는 JSON, YAML, 여러 줄 YAML 문자열 값 전부, 한 줄 `run` 값(`scripts/check-comments.ts`). shell, PowerShell, Dockerfile, HTML, SQL, CSS, INI, 일반 텍스트 파일에서는 문맥(문자열·heredoc 등)과 관계없이 모든 주석 표시를 주석으로 보고, 여러 줄 YAML 문자열 값의 `#`·`<# #>`·`//`·`/* */`와 한 줄 `run` 값의 `#`·`<# #>`도 같습니다. 스캐너가 읽지 못하는 모양과 모르는 파일 형식은 검사를 실패시킵니다. |
| `pnpm check:mock-loads` | `vi.mock`·`vi.doMock` factory가 불러오는 모듈이 값 import로 대역 대상 모듈에 닿으면, 그 불러오기가 자기 자신을 기다리게 되므로 실패합니다(`scripts/check-mock-loads.ts`). |
| `pnpm check:rules` | lint 규칙 회귀(`scripts/*lint-rules.test.{mjs,ts}`, `scripts/eslint-imports.test.mjs`)와 접근 모양 생성기 시험(`scripts/lint-access-shapes.test.mjs`). 규칙이 필요할 때만 타입 정보를 생성합니다(`scripts/lint-rule-testing.mjs`). |
| `pnpm check:agents` | worker 실행 시간 한도·종료, 시도·멈춤 판정, 변경 인수 검사(`.agents/scripts/*.test.ts`)를 실행합니다. |
| `pnpm check:scripts` | CI·보고 회귀 검사(테스트 집계, 실패 이유 분류, 미배정 macOS 재시도·건너뛰기, 내려받기 재시도, 실행 판정, 파일 경계 결과표, E2E 결과 판정, 묶음 실행·통과 수 판정, 바뀐 파일 범위, 게시문 검사)와 실제 프로바이더·장애 검사 도구 시험(`scripts/live/*.test.mjs`)을 실행합니다. |
| `pnpm lint:unreached-code` | 제품의 함수·class·메서드·함수인 필드·상수가 제품 코드와 개발 스크립트 어디에서도 닿지 않으면, 곧 시험만 쓰거나 아무도 쓰지 않으면 실패합니다(`scripts/check-unreached-code.ts`). 저장소 전체의 타입을 읽으므로 CI(`ci / typecheck`)에서 돌고 `pnpm check`와 `verify:changed`에는 없습니다. |
| `pnpm verify:changed` | 새로 추가된 JS 파일이 있으면 이름을 알리고 실패합니다(새 스크립트·시험은 TypeScript로 작성; `scripts/javascript-files.ts`). 이 작업 폴더에서 마지막으로 모두 통과한 커밋(없으면 `origin/main`과의 merge-base) 뒤로 바뀐 것을 봅니다: 바뀐 파일을 lint하고, `pnpm typecheck`와 필요한 `pnpm check` 부분을 돌리고, 바뀐 패키지 안에서 관련된 시험만 돌립니다. CI에 맡긴 묶음과 파일 이름을 출력합니다. 공용 설정이 바뀌면 `pnpm lint`·`pnpm typecheck`·`pnpm check` 전체를 돌리고 패키지 시험과 나머지 묶음은 CI에 맡깁니다. `--base <ref>`는 HEAD와 그 ref의 merge-base와 비교하며 마지막으로 통과한 커밋을 옮기지 않고, `--dry-run`은 계획만 출력합니다. |

**`pnpm install` 주의사항:** `pnpm-workspace.yaml`의 `onlyBuiltDependencies`로 `@embedded-postgres/*`의 postinstall만 실행합니다. 이 스크립트가 Postgres native library의 심볼릭 링크를 생성하므로 `--ignore-scripts`로 설치하면 embedded Postgres가 뜨지 않습니다. 내장 Postgres는 네이티브 감독 실행기 아래에서 돌므로 실행기를 먼저 빌드해야 하며(`pnpm --filter @babojubot/process run build`), Windows 관리자 계정에서도 동작합니다.

### 개발용 실행과 장시간 연구 실행

`pnpm dev`는 서버를 `node --watch`로 띄워 서버가 불러온 소스나 의존 패키지(`node_modules` 포함) 파일이 바뀔 때마다 서버를 재시작합니다. 재시작하면 진행 중인 실행 시도가 `server_restart`로 종료됩니다. 깨우기는 다시 대기해 이어지지만, `git pull`·브랜치 전환·다른 세션의 편집이 반복되면 장시간 연구가 계속 끊길 수 있습니다. 코드를 고치며 확인할 때만 `pnpm dev`를 쓰고, 장시간 연구나 실제 모델 연구는 파일 감시 없이 실행합니다.

```bash
pnpm build                              # 감독 실행기와 대시보드(apps/web/dist) 빌드
BABOJUBOT_PROVIDERS=opencode pnpm start # 파일 감시 없이 대시보드와 API를 함께 제공
```

대시보드와 API 모두 `http://127.0.0.1:3100`(`PORT` 지정 시 해당 포트)에서 제공됩니다. 서버 시작 시 `apps/web/dist`가 있어야 대시보드를 제공하므로 먼저 빌드해야 합니다. 프로바이더 등의 환경 변수는 `pnpm start` 앞에 지정합니다. 코드 변경은 자동 반영되지 않으므로 `pnpm build` 후 서버를 직접 재시작해야 합니다. 이 방식은 자동 재시작만 막으며, 실행 중 의존성 갱신이나 파일 삭제까지 막는 배포 격리는 아닙니다.

### 데모 시나리오

`pnpm dev` 서버는 기본적으로 가짜 프로바이더를 사용합니다. 실제 모델·유료 API·자격 증명 없이 대시보드(`http://127.0.0.1:5173`)에서 판 1 흐름 전체를 직접 체험할 수 있습니다. 개발 DB(`BABOJUBOT_HOME` 아래 `postgres`)는 유지되므로 이전에 만든 조직도 그대로 남습니다.

1. 사이드바 레일의 `＋`(새 연구 조직)를 누르고 조직 이름, 연구 목표 `공개 자료로 오류 유형을 정리한다`, 완료 기준 `유형 목록과 근거 메모`를 입력해 생성합니다.
2. Lead 대화가 열리고, 생성으로 깨어난 Lead가 초기 연구 승인을 요청했다고 답합니다. 완료 기준을 비워 두면 Lead가 목표에서 도출한 기준을 같은 요청에 제안합니다.
3. **Inbox**에서 초기 연구 승인 요청을 열어 계획·팀·연구 환경 명세를 확인하고 승인합니다. 작업자 2명이 생성되고 Lead가 각자 작업 하나씩을 할당합니다.
4. 조직 › 작업에서 완료된 작업의 자기 보고·산출물과 연결된 연구 노드(클릭 시 연구 지도로 이동)를 확인합니다. 산출물이 있어도 연구는 `연구 진행` 단계로 유지됩니다.
5. 조직 › 에이전트의 조직도에서 Lead 아래 작업자 2명을 확인하고 카드를 눌러 에이전트 상세로 이동합니다. 이름을 눌러 수정(`Enter` 저장, `Esc` 취소)하고, 얼굴을 꾸미거나 heartbeat를 켜고 끌 수 있습니다. 조직 › 설정에서 `작업자 추가` 승인 정책을 켭니다.
6. 조직 › 대시보드에서 조직을 일시정지하고 Lead 대화에 `작업자 추가: researcher`를 보냅니다. 메시지는 입력창 위 `줄 세운 메시지`에 남습니다. 조직을 재개하면 Lead가 작업자 추가 승인을 요청하고, **Inbox**에서 승인하면 조직도의 작업자가 3명이 됩니다.
7. Lead 대화에 `결과 제출 부탁해요`를 보내면 Lead가 산출물을 근거로 결과를 제출합니다. **Inbox**에서 결과 제출을 열어 요약·완료 기준·근거 산출물(전체 내용은 `원래 화면에서 자세히 보기`)을 확인한 뒤 `최종 완료`를 확정합니다. 의견을 적어 수정 요청하면 연구 진행으로 돌아가 Lead가 다시 제출합니다.

[데모 흐름 E2E](apps/web/e2e/demo-flow.spec.ts)가 같은 순서를 화면 조작으로 검증합니다(`pnpm test:e2e demo-flow`). 추가로 아래 가짜 프로바이더 트리거로 여러 상태를 확인할 수 있습니다:

- Lead 대화(또는 특정 작업의 작업자에게는 작업 댓글)에서 `실패 연습`·`실행 유지 연습`을 요청하면 실패한 실행 시도와 계속 실행 중인 에이전트를 확인할 수 있습니다(홈의 걱정하는 얼굴·작업 말풍선 확인용).
- `끼워 넣기 연습`을 요청하면 가짜 Lead가 실행 중 끼워 넣은 메시지를 받을 때까지 기다렸다가 반영했다고 답합니다.
- `메모해 주세요: <내용>`과 `세션 메모를 알려 주세요`로 세션 이어가기를 확인할 수 있습니다(에이전트 기억과는 별개인 세션 내 메모).
- 위 흐름은 모두 기본 대화에서 진행됩니다. 대화 목록의 `＋ 새 대화`로 다른 주제를 보내면 가짜 Lead가 해당 대화에 답하고, 승인 직후 분담·작업 완료 보고처럼 스스로 알리는 메시지는 기본 대화로 전달됩니다.

## CI

[CI](.github/workflows/scaffold.yml)는 `main` 대상 PR의 생성·갱신·재개와 `main` push에서 실행됩니다. 기능 브랜치 push만으로는 돌지 않으며, 같은 PR의 오래된 실행은 자동 취소됩니다. job 목록·실행 환경·시한은 workflow 파일이 기준입니다.

- 문서 검사·타입·lint·빌드·E2E(`ci / …`)와 독립 테스트 job(`tests / …`, macOS·Windows의 `runtime on …`, Windows E2E shard 둘)을 실행합니다. 변경 파일이 Markdown뿐이면 문서 검사만 돌리고 나머지는 건너뛴 채 성공으로 표시합니다.
- 조직 경계 파일 읽기 및 그 계약·시험·환경 준비·의존성·CI 설정이 바뀌면([판정 스크립트](scripts/ci-changes.mjs)) 파일 시스템별 전체 검증 job(`files / …`)도 함께 돌고, 볼륨별 결과표를 job 요약과 artifact로 남깁니다. Windows 전체 검증은 `RUNNER_TEMP` 형식과 무관하게 전용 NTFS·FAT32 VHDX와 NTFS 기반 SMB loopback 공유를 준비해 실행하며, 일반 Windows job(`runtime on windows-latest`)은 OS 기본 임시 폴더의 실제 파일 시스템을 기록하고 `BABOJUBOT_REQUIRE_WINDOWS_SHORT_NAMES=1`로 8.3 짧은 이름 시험(C34)을 필수로 확인합니다.
- `main`의 필수 검사는 `ci / …` job 전체이며, 그중 `ci / test`가 각 테스트 job 결과를 직접 판정해 실패 이유(시험 실패·실행 컴퓨터 미배정·취소·알 수 없음)를 job 요약 표에 남깁니다. macOS job(`runtime on macos-latest`, `files / macos`)이 첫 시도에서 실행 컴퓨터를 배정받지 못하면 [재시도 workflow](.github/workflows/ci-unassigned-retry.yml)가 실패한 job을 한 번 다시 돌립니다. 끝난 첫 시도 전체가 failure이고, `ci / test`가 failure이며, 나머지 실패가 모두 미배정 macOS job(하나 이상)일 때만입니다. 같은 workflow·브랜치·이벤트에서 `run_number`가 가장 큰 실행인지는 분류 전과 재실행 요청 직전에 두 번 확인합니다. 직전 시도와 이번 시도 모두 미배정이면 `ci / test`가 그 job을 건너뛰고 나머지 결과로 판정하며, job 요약 표와 경고 주석에 "macOS 미검증(실행 컴퓨터 미배정 2회)"으로 남깁니다. 시험 실패, 사람이 누른 취소, 원인을 알 수 없는 취소, 조회 실패, Linux·Windows job의 미배정은 그대로 실패이고, 건너뛰는데 job 요약에 표를 쓰지 못해도 실패이며, job 목록이 완전하지 않거나 100개를 넘으면 실패 이유가 알 수 없음이 되어 판정은 실패하고 재시도는 거절됩니다. 재시도 workflow는 `main`에 있어야 동작하므로 병합된 뒤부터 적용됩니다.
- 실제 OpenCode 시험은 `BABOJUBOT_TEST_OPENCODE`로 실행 파일을, 링크 불가 디스크의 인증 중계 시험은 `BABOJUBOT_TEST_NO_LINK_DIR`로 해당 폴더를 지정하면 실행되고, 지정하지 않으면 건너뜁니다. CI는 두 변수를 모두 지정합니다.
- 실제 Docker 격리 시험은 Linux에서 `BABOJUBOT_DOCKER_FIXTURE`가 `node scripts/prepare-runtime-docker-fixture.ts prepare --invocation <id> --out <file>`이 쓴 인계 파일을 가리킬 때만 실행되고, 아니면 건너뜁니다. `remove --invocation <id>`는 그 준비가 만든 이미지를 지웁니다. CI는 시험 전에 이미지를 준비하고 끝난 뒤 지웁니다.
- 실제 OpenCode 시험은 버전별 독립 job으로 실행됩니다: `tests / opencode`(지원하는 가장 오래된 기준)와 `tests / opencode newest`(확인된 최신 안정판). 새 버전 확인·업그레이드 절차는 [새 OpenCode 판 확인](docs/providers.md#verifying-a-new-opencode-version)을 참고하세요.
- 다른 변경에서도 `gh workflow run CI --ref <branch>`(특정 커밋은 `-f sha=<40자 SHA>`)로 전체 검사를 수동 실행할 수 있습니다.
- 표준 GitHub-hosted runner를 사용하는 공개 저장소이므로 CI 실행 시간은 무료입니다([GitHub Actions 과금 문서](https://docs.github.com/en/billing/concepts/product-billing/github-actions)).

CI 판정·결과 보고 스크립트 위치는 [코드 지도: 개발 환경](docs/code-map/dev-environment.md)에 정리되어 있습니다.

## 데이터베이스 및 설정

- `DATABASE_URL`이 설정되어 있으면 해당 외부 Postgres에 연결하고, 없으면 `BABOJUBOT_HOME` 아래 `postgres`에 embedded Postgres를 띄웁니다(`BABOJUBOT_HOME` 기본값은 저장소의 Git 제외 로컬 데이터 폴더이며 [`apps/server/src/main.ts`](apps/server/src/main.ts)에 정의되어 있습니다). 두 경로 모두 시작 시 동일한 migration을 적용합니다.
- **`BABOJUBOT_HOME`당 서버 하나 원칙:** embedded Postgres는 같은 폴더에서 두 번째 서버가 뜨는 것을 막지만, `DATABASE_URL`이나 `BABOJUBOT_EPHEMERAL_DB=1`을 쓰면 막지 않습니다. 같은 `BABOJUBOT_HOME`에 두 번째 서버를 띄우면 나중에 시작한 서버의 시작 정리가 먼저 돈 서버의 컨테이너와 프로세스 기록을 지울 수 있고, 조직 로그인 자리도 서버 간에 조율되지 않습니다.
- 운영 환경에서는 `pnpm build` 후 `DATABASE_URL=… pnpm start`로 실행하면 서버가 API와 빌드된 대시보드를 함께 제공합니다.
- 서버를 이름, HTTPS proxy, 주소 변환을 거쳐 열려면 `BABOJUBOT_PUBLIC_ORIGINS`에 그 출처를 `https://research.example`처럼 정확히 적습니다. 여럿이면 쉼표로 나눕니다. proxy는 원래 `Host`를 그대로 넘겨야 합니다. 이 컴퓨터의 이름(`localhost` 등), 서버가 듣는 주소, 여기에 적은 출처가 아닌 곳에서 온 요청은 거절합니다.
- 그 밖의 서버 환경 변수(`PORT`, `HOST`, `EMBEDDED_POSTGRES_PORT`, `BABOJUBOT_SHUTDOWN_TIMEOUT_MS`, `BABOJUBOT_FAKE_PROVIDERS`)는 [`apps/server/src/main.ts`](apps/server/src/main.ts) 상단에 정리되어 있습니다. 서버 종료와 데이터 폴더 동작은 [서버 운영](docs/operations.md#server-shutdown-and-data-directory)을, 기술 스택은 [ADR-0004](docs/adr/0004-paperclip-aligned-stack.md)를 따릅니다.

## 검증 기준

- 검사 시점·완료 기준·결과 재사용: [검증 기준](docs/agents/verification.md)
- 제품 코드·시험·CI 작성 규칙: [CODING_STANDARDS.md](docs/agents/CODING_STANDARDS.md)

## 문서

- 문서별 담당 범위는 [문서 작성 규칙](docs/agents/documentation.md)에서 확인합니다.
- 패키지별 책임: [전체 구조](docs/architecture/architecture.md#package-layout)
- 코드 및 테스트 위치: [코드 지도](docs/code-map/README.md)
- 실제 실행 인스턴스의 파일·기억·실험 결과는 `BABOJUBOT_HOME`(기본값은 저장소의 Git 제외 로컬 데이터 폴더) 아래 또는 설정된 외부 저장소에 저장되며, 최종 저장 방식은 후속 이슈에서 결정합니다.

## 라이선스 및 외부 코드 참고

BaboJUBot은 상위 프로젝트의 구조를 참고하되 독립적으로 작성합니다. 외부 코드를 재사용할 때는 해당 버전·파일·의존성의 라이선스를 확인해 주세요. BaboJUBot 자체는 [MIT 라이선스](LICENSE)로 배포됩니다.
