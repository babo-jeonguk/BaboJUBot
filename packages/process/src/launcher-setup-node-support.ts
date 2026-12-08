import { before } from "node:test";
import { prepareSupervisorForTests } from "./supervisor-setup-support.ts";
import { outerMarginMs, preparingProcessMs } from "./tree-limits-support.ts";

// node:test 시험 파일이 프로그램을 트리로 띄우기 전(`runTree`)에 감독 실행기를 준비한다(vitest는 `launcher-setup-support.ts`).
// 시험 파일은 이 입구(`@babojubot/process/launcher-setup-node`)를 불러오기만 한다. 준비는 파일의 첫 시험 전 hook(`before`)에서 돌고,
// 준비하지 못하면 그 이유로 파일의 시험을 시작하지 않는다. 파일을 불러올 때 기다리면 상한도 러너 시한도 없어 hook에 시한을 둔다.
// vitest와 달리 준비 모듈을 바로 불러온다: node:test에는 시험 파일이 나중에 등록하는 모듈 대역(`vi.mock`)이 없다.

/** 준비 hook의 시한: 준비를 부른 프로세스가 끝나기까지의 제품 상한 합(`preparingProcessMs`)과 여유. */
const launcherSetupMs = preparingProcessMs + outerMarginMs;

before(prepareSupervisorForTests, { timeout: launcherSetupMs });
