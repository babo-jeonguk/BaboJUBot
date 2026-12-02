# 문서 지도와 작성 기준

질문마다 기준 문서를 하나만 둡니다. 다른 문서는 필요한 요약·링크로 연결합니다.

## 제품 기준

| 질문 | 기준 문서·책임 |
| --- | --- |
| 제품의 가치·핵심 기능·사용자 시작 방법은 무엇인가? | [README](../README.md): 제품 가치 제안·핵심 기능·실행법·프로바이더 연결 |
| 지금 무엇이 구현돼 동작하는가? | [현재 구현 현황](current-implementation.md): 구현된 동작·규칙·응답 코드 |
| 무엇을 제공하고 제외하는가? | [features](features.md): 확정 기능·화면 범위. 완료 근거는 이슈/PR |
| 개념은 무엇을 뜻하는가? | [GLOSSARY](../GLOSSARY.md): 공통 용어 정의 |
| 책임·계약·상태·불변 조건은 어디서 강제하는가? | [architecture](architecture.md): 목표 구조·module·seam. 실제 파일은 코드 지도 |
| 왜 이 기술·구조를 선택했는가? | [ADR](adr/): 확정 결정의 맥락·대안·이유·결과 |
| 이 작업의 요구·결정·완료 조건·결과는 무엇인가? | [Issues](https://github.com/babo-jeonguk/BaboJUBot/issues): 작업별 계약·상태. [PRs](https://github.com/babo-jeonguk/BaboJUBot/pulls): 구현·검증 근거 |

## 개발 운영

작업할 때 읽을 문서는 [AGENTS](../AGENTS.md)의 Routing이 정합니다([CLAUDE](../CLAUDE.md)는 참조만 유지). 개발 문서는 네 층으로 나누고 층마다 맡는 질문이 다릅니다.

| 층 | 맡는 질문 | 문서 |
| --- | --- | --- |
| 단계 | 무엇을, 어떤 순서로, 언제 끝났다고 보는가 | [issue-tracker](agents/issue-tracker.md)(+[triage-labels](agents/triage-labels.md)) → [implementation](agents/implementation.md) → [review-fixes](agents/review-fixes.md) → [pr-merge](agents/pr-merge.md) |
| 도구 | 어떻게 하는가 | [verification](agents/verification.md), [worker](agents/worker.md), [dev-orchestration](agents/dev-orchestration.md), [commit-messages](agents/commit-messages.md), [domain](agents/domain.md), [code-map](agents/code-map.md) |
| 작성 기준 | 코드·시험·CI가 어떤 모양이어야 하는가 | [CODING_STANDARDS](../CODING_STANDARDS.md)(판단 규칙, 리뷰 기준), [lint 설정](../eslint.config.js)·`pnpm check`(코드 모양으로 판정하는 규칙) |
| 양식 | 어떤 모양으로 쓰는가 | [PR 양식](../.github/PULL_REQUEST_TEMPLATE.md), [이슈 양식](../.github/ISSUE_TEMPLATE/), [외부 리뷰 요청](agents/review-fixes.md#외부-리뷰-요청-형식), [worker brief](agents/worker.md#3-brief) |

사람용 설치·명령·데모·DB·CI는 [CONTRIBUTING](../CONTRIBUTING.md)이 맡습니다.

## 배경과 조사 기록

작성 당시 요구·관찰·권고를 날짜·버전·미확인 범위와 함께 보존합니다. 현재 요구·채택 결정은 위 기준 문서와 이슈에서 확인합니다.

| 기록 | 답하는 질문 |
| --- | --- |
| [project-intent.md](project-intent.md) | 사용자가 어떤 배경에서 요구했고 인터뷰를 거치며 무엇을 바꿨는가? |
| [comparative-survey.md](research/comparative-survey.md) | 어떤 서비스·프로젝트를 후속 조사 후보로 찾았는가? |
| [paperclip.md](research/paperclip.md) | Paperclip 1차 조사에서 어떤 구조와 실행 계약을 확인했는가? |
| [reference-code-structure.md](research/reference-code-structure.md) | 여섯 프로젝트가 코드를 어떤 책임으로 나눴는가? |
| [agent-runtime-models.md](research/agent-runtime-models.md) | 실행 시도 하나와 지침·도구 주입을 어떻게 구성하는가? |
| [agent-interaction-models.md](research/agent-interaction-models.md) | 에이전트 간 협력과 사용자 개입을 어떻게 전달하는가? |
| [paperclip-dashboard.md](research/paperclip-dashboard.md) | Paperclip의 운영자 화면·기능에는 무엇이 있는가? |
| [dashboard-references.md](research/dashboard-references.md) | 다른 제품의 운영자 UI에서 무엇을 추가로 참고할 수 있는가? |
| [issue-1](research/issue-1-references.md)·[issue-50](research/issue-50-references.md)·[issue-51](research/issue-51-references.md)·[issue-52](research/issue-52-references.md)·[issue-53](research/issue-53-references.md)·[issue-54](research/issue-54-references.md)·[issue-55](research/issue-55-references.md)·[issue-56](research/issue-56-references.md)·[issue-57](research/issue-57-references.md)·[issue-58](research/issue-58-references.md)·[issue-59](research/issue-59-references.md)·[issue-60](research/issue-60-references.md)·[issue-61](research/issue-61-references.md)·[issue-62](research/issue-62-references.md)·[issue-63](research/issue-63-references.md)·[issue-64](research/issue-64-references.md)·[issue-77](research/issue-77-references.md)·[issue-84](research/issue-84-references.md)·[issue-86](research/issue-86-references.md)·[issue-94](research/issue-94-references.md)·[issue-95](research/issue-95-references.md)·[issue-96](research/issue-96-references.md)·[issue-97](research/issue-97-references.md)·[issue-98–101](research/issue-98-101-references.md)·[issue-125](research/issue-125-references.md)·[issue-140](research/issue-140-references.md)·[issue-141](research/issue-141-references.md)·[issue-142](research/issue-142-references.md)·[issue-143](research/issue-143-references.md)·[issue-144](research/issue-144-references.md)·[issue-145](research/issue-145-references.md)·[issue-146](research/issue-146-references.md)·[issue-147](research/issue-147-references.md)·[issue-149](research/issue-149-references.md)·[issue-148](research/issue-148-references.md)·[issue-150](research/issue-150-references.md)·[issue-189](research/issue-189-references.md)·[issue-205](research/issue-205-references.md)·[issue-211](research/issue-211-references.md)·[inbox-detail](research/inbox-detail-references.md)·[home](research/home-references.md) | 각 이슈·주제의 구현 전 조사에서 어떤 근거와 권고를 얻었는가? |
| [executor-capabilities.md](research/executor-capabilities.md) | 네 프로바이더(Claude Code·Codex·OpenCode·Antigravity)는 실행·출력·도구·지침·세션·취소·사용량·권한에서 무엇을 지원하는가? |
| [executor-selection-references.md](research/executor-selection-references.md) | 여러 프로바이더를 쓰는 프로젝트는 에이전트별 프로바이더 선택·변경·준비 확인을 어떻게 다루는가? |
| [executor-isolation-references.md](research/executor-isolation-references.md) | 프로바이더 실행을 어떻게 격리하고 개인 설정·로그인을 분리하는가? |
| [issue-102-references.md](research/issue-102-references.md) | 선택형 Docker 실행에서 폴더·네트워크 경계, 안전 확인, 컨테이너 정리와 기존 프로바이더 연결을 어떻게 구성하는가? |
| [provider-connection-references.md](research/provider-connection-references.md) | 프로바이더를 어떤 방식으로 띄워 도구·세션·취소·사용량을 다루는가(Paseo 중심)? |
| [provider-prompt-caching.md](research/provider-prompt-caching.md) | 프로바이더별 프롬프트 캐시·압축은 세션 이어가기 비용에 어떻게 작용하는가? |
| [design-guidelines-pan2.md](research/design-guidelines-pan2.md) | 판 2 화면은 Apple HIG·One UI·Material 3·SEED·토스 가이드의 어떤 패턴을 따르고, 설명문 없이 상태를 어떻게 보이는가? |
| [artifact-path-confinement.md](research/artifact-path-confinement.md) | 에이전트가 준 파일 경로를 Linux·macOS·Windows에서 공유 폴더 안에 가두려면 어떤 표기를 먼저 거부하고 어떻게 푸는가? |
| [ai-anti-patterns-beyond-lint.md](research/ai-anti-patterns-beyond-lint.md) | AI 코딩 에이전트가 반복하는 안티 패턴 중 현행 검사에 걸리지 않는 것은 무엇이고, 어떤 증거로 판정할 수 있는가? |
| [test-anti-patterns-beyond-lint.md](research/test-anti-patterns-beyond-lint.md) | 정적 분석이 놓치는 시험 안티 패턴은 무엇이고, 어떤 근거로 찾고 막을 수 있는가? |
| [codebase-bad-examples-audit.md](research/codebase-bad-examples-audit.md) | 2026-11-18 제품 코드에 에이전트가 따라 쓰기 쉬운 나쁜 본보기가 어디에 몇 군데 있고, 좋은 형태는 무엇인가? |
| [coding-standards-references.md](research/coding-standards-references.md) | mattpocock-skills의 code-review는 `CODING_STANDARDS.md`를 누가·언제 읽고 어떤 모양을 기대하는가? |

[harness/README.md](../harness/README.md)는 연구 하네스 디렉터리의 안내입니다.
각 Role·Soul·Skill·템플릿이 해당 연구 절차를 소유하고, 개발 에이전트의 운영 규칙과 구분합니다.

- [프로바이더 운영 안내](providers.md): 연결 설정, 제품 로그인, 정리, 압축, 수동 실제 시험.
- [#98–101 구현 근거](research/issue-98-101-implementation.md): 원문 재확인, 확정 결정, 검증 범위.
- [#149 구현 기록](research/issue-149-implementation.md): 컨테이너 시작 환경·mount·네트워크 경계의 원문 재확인, 배치 비교, 검증 범위.
- [#144 구현 기록](research/issue-144-implementation.md): 결정 표시·캐시 갱신 공통화의 권고 적용, 원문 확인, 검증 범위.
- [#154 실모델 장애 검사 기록](research/issue-154-chaos-verification.md): 대상 커밋·환경·명령·결과·미실행 범위, 발견한 결함.
- [#153 파일 경로 격리 검증 기록](research/issue-153-file-boundary-verification.md): 파일 시스템 여덟 곳의 환경 식별·사례별 결과·CI 시간·미검증 범위.
- [#311 Windows CI의 ReFS 전환과 NTFS 시험 볼륨](research/issue-311-references.md): 러너 전환 근거와 Windows 파일 경계 검증 조건.
- [OpenCode 2.x 지침 주입 조사](research/opencode-2-instructions.md): 기본 지침 보존과 세션 지침 API 추가.
- [#205 Windows 후손 정리 조사](research/issue-205-references.md): 로컬 C# 묶음 실행기·백신 차단·libuv 소유권 연쇄의 선례와 미검증 조건.
- [#205 구현 기록](research/issue-205-implementation.md): 묶음 실행기의 원문 확인, 사용자 결정, Windows CI 첫 단계 확인과 시험 결과·미검증 범위.
- [하위 프로세스 정리 조사](research/orphan-process-cleanup-references.md): 프로바이더가 먼저 죽은 뒤 새 세션 자손을 회수하는 OS별 수단(cgroup·subreaper·표식 탐색·Job Object)의 선례와 한계.
- [#268 감독 실행기 조사](research/issue-268-references.md)에서 플랫폼별 배포, 제어 통로, 실행기 사망과 재시작 복구의 권고를 확인합니다.
- [#219 구현 기록](research/issue-219-implementation.md): Linux·macOS 표식 정리의 원문 확인, 사용자 결정, 수정 전후 시험 도구 결과와 미검증 범위.
- [#189 Windows E2E 정상 종료 조사](research/issue-189-references.md): IPC 종료 요청·공용 서버 수명 소유·Windows E2E CI 권고와 미검증 범위.
- [#211 구현 기록](research/issue-211-implementation.md): 변경 응답 캐시 쓰기 공통 규칙의 원문 확인, 적용·제외 위치, 순서 강제 시험과 대조 결과.
- [#211 늦은 조회 덮어쓰기 조사](research/issue-211-references.md): 변경 응답을 덮는 먼저 출발한 조회의 취소·순서를 강제하는 시험·E2E 대상 범위 좁히기 근거.
- [고정 시간 대기 조사](research/fixed-time-waits-references.md): 늦은 응답을 시험이 붙잡고 풀어 주는 방식과 조건·상한이 있는 다시 확인의 선례.
- [서버 종료 순서 조사](research/graceful-shutdown-references.md): 종료 신호를 누가 받고 DB를 언제 닫는지, embedded-postgres 종료 hook 처리.
- [내장 Postgres 수명 조사](research/embedded-postgres-lifecycle-references.md): 강제 종료 뒤 남은 DB 정리, pg_ctl로 켜고 끄기, Windows 정지와 관리자 계정.
- [#209 구현 기록](research/issue-209-implementation.md): 인증 중계가 링크 불가 컴퓨터에서 읽는 로그인 자리의 원문 재확인, 경합 시험, 검증 범위.
- [링크 불가 컴퓨터의 격리 실행 로그인 조사](research/relay-login-no-links-references.md): 링크를 만들 수 없을 때 공유 로그인의 단일 원본·인증 중계의 읽는 자리·실패 안내를 다른 도구가 어떻게 다루는가, 실제 vfat 확인과 선택지 셋.
- [반복 지적 코드 패턴 조사](research/review-pattern-history.md): PR·이슈·대화 기록에서 되풀이된 지적, 실제 영향, 기계 판정 가능성과 규칙으로 만들지 않을 것.
- [정적 분석 규칙 조사](research/static-analysis-rules-references.md): 반복 패턴별 lint·타입·검사 도구의 적중·오탐·비용과 채택·보류·배제 권고.

## 작성·갱신 기준

1. **책임:** 한 문서는 한 주된 질문, 한 절은 같은 기준의 하위 질문·단계·비교 축을 맡습니다. 중복 책임은 합치거나 경계를 나눕니다.
2. **원본:** 사실·규칙은 위 기준 위치에만 정의합니다. 파일·명령·설정의 원본은 코드·manifest·config이며 문서에는 탐색에 필요한 정보만 둡니다. 기능 범위·강제 구조·수정 위치는 각각 features·architecture·code-map이 맡습니다.
3. **구성:** 문서 첫 줄에 다루는 범위와 다루지 않는 것의 위치를 적습니다. 단계 문서는 순서·완료 조건만 쓰고 도구 사용법은 도구 문서로 링크하며, 도구 문서는 단계 순서를 쓰지 않습니다. 양식 파일은 모양만 담습니다. 참고 정보는 필요한 단계에 둡니다. 목차는 링크로 연결합니다. 새 문서는 기존 내용을 이동하거나 새 질문의 책임을 명시한 뒤 이 지도에 추가하고, 작업 시 필수인 문서는 AGENTS Routing에 연결합니다. 빈 문서는 미리 만들지 않습니다.
4. **갱신:** 기준 변경과 영향받는 링크·요약은 같은 변경에 반영합니다. 인터뷰·조사 원문은 보존하고 달라진 전제에는 현행 기준 링크를 붙입니다.
5. **검토:** 책임 중복·누락, 현재/과거 구분, 링크를 확인합니다. Git이 추적하지 않는 파일·폴더를 링크하거나 경로로 가리키지 않습니다(`pnpm check:docs`가 링크와 `.gitignore`의 점 폴더 경로를 거부하며, 그 폴더를 작업 위치로 정하는 `.agents`·`.opencode` 도구 정의만 예외). 확정 문서의 의미 충돌은 [도메인 규칙](agents/domain.md#모호성과-충돌-보고)에 따라 근거와 함께 보고합니다.
