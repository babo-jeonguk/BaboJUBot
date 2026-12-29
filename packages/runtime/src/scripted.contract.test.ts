import { vi } from "vitest";
import {
  defaultApprovalPolicy,
  type RunIdentity,
  type RunRequest,
} from "@babojubot/contracts";
import {
  describeRuntimeContract,
  type RuntimeContractScene,
} from "./runtime-contract.ts";
import { createScriptedRuntime } from "./scripted.ts";
import { stageTierMs } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { type CallLimits } from "./providers/test-folders.ts";
// 계약 검사가 실행 시도가 띄운 프로그램을 보도록 경계 대역을 먼저 읽는다(scripted는 스스로 ./providers/start-process.ts를 읽지 않는다).
import "./providers/start-process.ts";

// 실행 시도가 띄운 프로그램의 끝을 계약 시험이 신호로 본다(runtime-contract.ts 약속 2). 실행 시도의 프로그램(`startProcess`)과
// 공용 실행(`launchTree`·`runTree`)을 모두 본다.
vi.mock("./providers/start-process.ts", async (importOriginal) =>
  (await import("./providers/program-watch-support.ts")).watchPrograms(
    await importOriginal()
  )
);
vi.mock("@babojubot/process", async (importOriginal) =>
  (await import("./providers/program-watch-support.ts")).watchProcessPackage(
    await importOriginal()
  )
);
const resources = testFolders({ tier: "quick" });

function leadRequest(
  access: RunRequest["access"],
  identity: RunIdentity,
  body: string
): RunRequest {
  const { organizationId, agentId } = identity;
  const conversationId = crypto.randomUUID();
  const lead = { id: agentId, role: "lead" as const, name: "Research Lead" };
  return {
    identity,
    access,
    wakeReasons: [
      {
        kind: "owner_message",
        wakeId: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
        conversationId,
        body,
      },
    ],
    context: {
      organization: {
        id: organizationId,
        name: "조직",
        stage: "researching",
        goal: "목표",
        completionCriteria: "기준",
        approvalPolicy: defaultApprovalPolicy,
      },
      agent: lead,
      team: [lead],
      conversations: [
        {
          id: conversationId,
          title: "기본 대화",
          isDefault: true,
          createdAt: new Date().toISOString(),
        },
      ],
      conversation: [],
      researchFlow: null,
    },
    instructionsBundleVersion: null,
    instructions: [],
    workspace: null,
    model: null,
    previousSession: null,
    execution: "host",
  };
}

const saying =
  (body: string): RuntimeContractScene =>
  (access, identity) =>
    leadRequest(access, identity, body);

const scenes = {
  // 사용자 메시지에 답장하고 끝난다(맥락 조회 → 진행 활동 → 답장).
  finishes: saying("진행 상황을 알려 주세요"),
  // `실행 유지 연습`은 맥락을 읽고(일을 시작했다는 신호) 취소될 때까지 끝내지 않는다.
  worksUntilCancelled: saying("실행 유지 연습"),
};

/** 프로그램을 띄우지 않고 취소를 받으면 곧 돌아와 제품 상한이 없는 일이라, 단계 티어 상한을 준다. */
const scriptedCallLimits = {
  execute: stageTierMs.step,
  checkReadiness: stageTierMs.step,
  // 가짜 프로바이더의 끼워 넣기는 같은 프로세스 안에서 곧 답한다.
  steer: stageTierMs.step,
} satisfies CallLimits;

// 가짜 프로바이더도 실제 HTTP로 가짜 도구 서버에 붙는다.
describeRuntimeContract(resources, "scripted runtime", {
  launches: "nothing",
  callLimits: scriptedCallLimits,
  provider: () => createScriptedRuntime(),
  ...scenes,
  unusableSession: { turns: 1, expired: true },
  // 맡긴 말을 세션 메모에 담고, 다음 실행 시도가 받은 세션의 메모를 답장으로 알린다.
  resumes: {
    plant: (note) => saying(`메모해 주세요: ${note}`),
    recall: saying("세션 메모를 알려 주세요"),
    recalled: ({ messages }, note) => messages.some((m) => m.includes(note)),
  },
  // `끼워 넣기 연습`은 끼워 넣은 말을 받을 때까지 일하고, 받은 말을 반영했다고 답장한 뒤 끝난다.
  steers: {
    scene: saying("끼워 넣기 연습"),
    took: ({ messages }, body) => messages.some((m) => m.includes(body)),
  },
});

describeRuntimeContract(
  resources,
  "scripted runtime supporting nothing optional",
  {
    launches: "nothing",
    callLimits: scriptedCallLimits,
    provider: () =>
      createScriptedRuntime({
        settings: {
          capabilities: {
            steer: false,
            resume: false,
            reinjectInstructionsOnResume: false,
            usageTokens: false,
            usageCost: false,
            precompact: false,
          },
          readiness: { status: "not_ready", reason: "product_login_missing" },
          loginCommand: null,
        },
      }),
    ...scenes,
  }
);
