import type { RunRequest } from "@babojubot/contracts";

const organizationId = "00000000-0000-4000-8000-000000000001";
const agentId = "00000000-0000-4000-8000-000000000002";

/** 관문을 지날 실행 시도 `run-<n>`과 그 토큰 `token-<n>`. */
export const gatedRun = (n: number): RunRequest => ({
  identity: { organizationId, agentId, runId: `run-${n}` },
  access: { toolsBaseUrl: "http://127.0.0.1:1", token: `token-${n}` },
  instructions: [],
  instructionsBundleVersion: null,
  context: {
    organization: {
      id: organizationId,
      name: "gate",
      stage: "researching",
      goal: null,
      completionCriteria: null,
      approvalPolicy: { addWorker: false, publishToGitHub: false },
    },
    agent: { id: agentId, role: "lead", name: "Lead" },
    team: [],
    conversations: [],
    conversation: [],
    researchFlow: null,
  },
  workspace: null,
  previousSession: null,
  execution: "host",
  wakeReasons: [],
  model: null,
});
