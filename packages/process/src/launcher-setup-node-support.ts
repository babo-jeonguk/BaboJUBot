import { before } from "node:test";
import { prepareSupervisorForTests } from "./supervisor-setup-support.ts";
import { outerMarginMs, preparingProcessMs } from "./tree-limits-support.ts";

// 파일을 불러올 때 기다리면 상한도 러너 시한도 없어 첫 시험 전 hook(`before`)에 시한을 두고 준비한다.
// vitest와 달리 준비 모듈을 바로 불러온다: node:test에는 나중에 등록하는 모듈 대역(`vi.mock`)이 없다.

const launcherSetupMs = preparingProcessMs + outerMarginMs;

before(prepareSupervisorForTests, { timeout: launcherSetupMs });
