[English](README.md) | 한국어

# BaboJUBot

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js: >=24.20 <25](https://img.shields.io/badge/Node.js-%3E%3D24.20%20%3C25-339933.svg)](https://nodejs.org/)

> 인간 거버넌스와 관찰 가능한 워크플로우를 갖춘 자율 AI 연구 팀 플랫폼

BaboJUBot은 자율 AI 연구 팀을 통해 복잡한 연구 목표를 실제 실행과 검증이 완료된 결과로 이끌어 줍니다.

연구 목표마다 자율적인 **Research Lead**와 전문 **작업자(Worker) 에이전트**로 구성된 독립 연구 조직을 생성합니다. 가설 수립과 실험 검증부터 구조화된 보고까지 AI 팀이 자율적으로 연구를 수행하며, 사용자는 핵심 승인 체크포인트를 통해 전체 통제권을 유지합니다.

---

## 주요 기능

- **목표 단위 AI 연구 조직**: 연구 목표마다 독립된 기억·맥락·작업 공간을 갖춘 전용 AI 팀을 운영합니다. 작업 공간 경계는 기본적으로 프로바이더 지침을 따르며, 선택적으로 Docker 컨테이너 격리를 켤 수 있습니다.
- **인간 중심 거버넌스**: 핵심 결정권은 항상 사용자에게 있습니다. AI 팀이 초기 계획·팀 구성·연구 환경 명세를 제안하면 사용자가 승인한 뒤에야 연구가 시작됩니다. 조직별 승인 정책으로 추가 행동에 대한 승인을 켤 수 있으며, 최종 완료는 항상 사용자가 결정합니다.
- **시각적 연구 지도**: 주 부모 트리와 교차 보조 연결을 함께 보여 주는 실시간 대화형 그래프로 연구 진행 상황을 추적합니다. 근거가 쌓이면서 가설이 분기·연결되거나 되돌릴 수 있게 폐기되는 흐름을 한눈에 볼 수 있습니다.
- **실시간 개입 및 대화**: 웹 대시보드에서 Research Lead와 직접 대화합니다. 다음 실행에 반영할 지시를 줄 세우거나, 프로바이더가 지원하면 실행 중에 끼워 넣고, 필요 시 즉시 중단하고 방향을 전환할 수 있습니다.
- **영속 연구 산출물**: 연구 중 생성된 구조화된 Markdown 보고서, 요약, 코드, 데이터 파일을 확인합니다. 파일 산출물은 원본 파일이 바뀌어도 등록 시점의 바이트를 그대로 보존하며, Markdown·텍스트는 본문으로 표시하고 다른 형식은 메타데이터와 함께 보여 줍니다.
- **관찰 가능한 대시보드**: 실시간 이벤트 스트림으로 기록된 에이전트 활동, 진행 중인 실행 시도, 조직별 지표, 프로바이더가 보고한 실행 시도별 토큰 사용량과 추정 비용을 확인할 수 있습니다.

---

## 빠른 시작

### 사전 요구사항

- **Node.js**: 24.x 중 24.20.0 이상
- **pnpm**: 10.33.0
- **Git**
- **Rust (`rustup`)** 및 **시스템 C 링커** (Linux `cc`, macOS Xcode Command Line Tools, Windows MSVC 빌드 도구) — `pnpm build`에서 실행 시도별 네이티브 감독 실행기(`packages/process/supervisor`)를 컴파일하는 데 필요합니다(툴체인 버전은 `packages/process/supervisor/rust-toolchain.toml`에 고정).
- **Docker** *(선택)* — **설정**에서 **격리 실행(Isolated execution)** 을 켤 때만 필요합니다.

pnpm 버전은 `package.json`의 `packageManager`에 고정되어 있습니다. 최신 pnpm은 저장소 안에서 자동으로 고정 버전으로 전환되며, 그 밖의 환경에서는 Node.js에 포함된 `corepack enable`로 맞출 수 있습니다.

### 설치 및 실행

저장소를 복제하고 한 번 빌드한 뒤 BaboJUBot을 시작합니다:

```bash
git clone https://github.com/babo-jeonguk/BaboJUBot.git
cd BaboJUBot
pnpm install
pnpm build
pnpm start
```

브라우저에서 **`http://127.0.0.1:3100`** (`PORT`를 지정한 경우 해당 포트)으로 접속하면 대시보드가 열립니다.

**첫 실행 확인하기:** 기본 설정에서는 외부 모델을 호출하지 않는 내장 데모 연결로 시작합니다. 사이드바의 `＋` 버튼을 눌러 테스트 연구 조직을 만들면, API 키나 로그인 없이도 데모 Research Lead가 응답하고 **Inbox**에 초기 연구 승인 요청을 올립니다.

코드를 업데이트(`git pull`)한 뒤에는 `pnpm build`를 다시 실행하고 `pnpm start`를 재시작하세요. BaboJUBot 자체를 개발하며 hot reload(`pnpm dev`)를 쓰고 싶다면 [개발용 실행과 장시간 연구 실행](CONTRIBUTING.ko.md#개발용-실행과-장시간-연구-실행)을 참고하세요.

---

## AI 모델 연결

BaboJUBot은 설치된 LLM 코딩 CLI들과 연결해 동작합니다:

| 프로바이더 | `BABOJUBOT_PROVIDERS` 키 | 로그인 방식 | 격리 실행 (Docker) |
| --- | --- | --- | --- |
| **Anthropic Claude Code** | `claude` | `pnpm provider:login claude` | 지원 |
| **OpenAI Codex** | `codex` | `pnpm provider:login codex` | 지원 |
| **OpenCode** | `opencode` | `pnpm provider:login opencode` *(무료 모델은 선택)* | 지원 |
| **Google Antigravity** | `antigravity` | `pnpm provider:login antigravity` | 지원 |
| **Kiro CLI** | `kiro` | 호스트 로그인 (`~/.kiro`) | 호스트 전용 (격리 실행 시 거부) |
| **Grok Build** | `grok` | 호스트 로그인 (`grok login`) | 호스트 전용 (격리 실행 시 거부) |
| **Cursor Agent** | `cursor` | 호스트 로그인 (`agent login`) | 호스트 전용 (격리 실행 시 거부) |

1. 사용할 프로바이더 CLI를 설치하고 로그인합니다(격리된 제품 폴더를 쓰는 프로바이더는 `pnpm provider:login <키>`, `kiro`·`grok`·`cursor`는 각 CLI의 호스트 로그인 사용).
2. 필요한 연결을 지정해 BaboJUBot을 시작합니다:

```bash
BABOJUBOT_PROVIDERS=claude,codex pnpm start
```

3. 대시보드의 **설정**에서 각 연결의 준비 상태를 확인하고, 새 Research Lead와 작업자의 기본 연결·모델 및 연결별 동시 실행 상한을 지정합니다.

**격리 실행** 스위치(기본 꺼짐)를 켜면 각 실제 모델 실행 시도가 Docker 컨테이너 안에서 동작합니다. 실제 모델 호출은 사용자 본인의 구독이나 API 크레딧을 사용합니다. 계정 별칭(`claude:work`), 환경 변수 등 자세한 내용은 [프로바이더 안내](docs/providers.md)를 참고하세요.

---

## 동작 흐름

```text
1. 목표 정의 ──> 2. 계획 승인 ──> 3. 자율 연구 실행 ──> 4. 최종 검토
  (사용자)          (Inbox)         (연구 지도 & 대화)       (사용자)
```

1. **연구 정의**: 대시보드 사이드바의 `＋`를 클릭해 연구 목표(예: *"분산 합의 알고리즘의 성능 병목 조사"*)와 선택적 완료 기준을 입력합니다.
2. **계획 검토 및 승인**: Research Lead가 깨어나 워크플로우를 설계하고 초기 계획, 제안 팀 구성, 연구 환경 명세를 **Inbox**에 제출합니다. 한 번의 클릭으로 승인하거나 수정을 요청할 수 있습니다.
3. **관찰 및 방향 조정**: Lead가 전문 작업자들에게 작업을 분담합니다. **연구 지도**에 결과가 쌓이는 과정을 보고 산출물을 확인하며, 언제든 Lead와 대화해 우선순위를 바꾸거나 새 지시를 전달할 수 있습니다.
4. **최종 승인**: 완료 기준이 충족되었다고 판단하면 Lead가 근거 산출물을 모아 최종 검토 패키지를 제출합니다. 요약과 산출물을 검토한 뒤 최종 완료를 확정합니다.

---

## 지원 범위 및 현재 한계

- **플랫폼**: 실제 모델 호출은 **Linux**에서 검증되었습니다. **macOS**와 **Windows**는 자동 CI 검사만 수행합니다.
- **인터페이스**: 현재 웹 대시보드만 제공합니다(메신저 앱 연동은 미구현). 현재 대시보드 UI 라벨은 **한국어**로 제공됩니다.
- **운영 형태**: 단일 사용자가 로컬 머신에서 직접 실행하는 용도로 설계되었으며, 다중 사용자 인증·권한 모델은 범위 밖입니다.

---

## 데이터, 프라이버시 및 보안

- **로컬 접근**: 대시보드와 API는 로그인 없이 `127.0.0.1`에서 열리므로 같은 머신의 모든 프로그램이 접근할 수 있습니다.
- **로컬 저장**: 내장 Postgres 데이터베이스, 조직 폴더, 캡처된 파일 산출물은 `BABOJUBOT_HOME`(기본값: 저장소 내 Git 제외 로컬 데이터 폴더)에 저장됩니다.
- **외부 모델 전송**: 로컬 실행이 곧 오프라인 실행을 뜻하지는 않습니다. 실제 AI 프로바이더를 연결하면 프롬프트, 작업 공간 맥락, 도구 결과가 설정한 외부 프로바이더로 전송됩니다.
- **작업 공간 경계**: **격리 실행**(Docker)은 기본 꺼짐 상태이며, 꺼져 있을 때는 컨테이너 강제가 아니라 프로바이더 지침에 따라 작업 공간 경계를 유지합니다.

---

## 문제 해결

- **감독 실행기 누락으로 (내장 Postgres를 쓰는) 서버나 실행 시도가 시작되지 않을 때**: Rust(`rustup`)와 시스템 C 링커가 설치되어 있는지 확인한 뒤 `pnpm build`(또는 `pnpm --filter @babojubot/process run build`)를 실행하세요.
- **격리 실행을 켰을 때 프로바이더가 준비 안 됨으로 표시될 때**: `kiro`, `grok`, `cursor`는 호스트 로그인을 사용하므로 Docker 격리 실행 시 의도적으로 거부됩니다. 격리 실행을 끄거나 `claude`, `codex`, `opencode`, `antigravity`를 사용하세요.
- **진행 중인 실행 시도가 `server_restart`로 끊길 때**: hot reload 모드(`pnpm dev`)에서 `git pull` 등으로 불러온 파일이 바뀌면 서버가 재시작됩니다. 실제 연구 실행에는 `pnpm build` 후 `pnpm start`를 사용하세요.
- **로컬 데이터 초기화**: 서버를 중지하고 `BABOJUBOT_HOME`을 새 경로로 지정하거나 기존 `BABOJUBOT_HOME` 데이터 폴더를 삭제하세요.

---

## 개발 및 기여

BaboJUBot을 직접 개발·테스트하거나 기여하고 싶으신가요?

기여 규칙, 개발 모드, 데모 시나리오, 테스트 및 CI 안내는 **[기여 및 개발 가이드](CONTRIBUTING.ko.md)** 를 참고하세요.

---

## 라이선스

BaboJUBot은 [MIT 라이선스](LICENSE)로 배포됩니다.
