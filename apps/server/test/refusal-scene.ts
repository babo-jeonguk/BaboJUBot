import {
  conversationSummaryListSchema,
  organizationDetailSchema,
  orgTools,
  splitOrgToolInput,
  type LifecycleStage,
  type OrgToolInput,
  type OrgToolName,
} from "@babojubot/contracts";
import { answered, present, type Reply } from "@babojubot/contracts/testing";
import { insertLegacyOrganization } from "@babojubot/db/testing";
import type { testFolders } from "@babojubot/process/testing";
import { expect } from "vitest";
import { z } from "zod";
import {
  capturingTokens,
  recordId,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import { serveTest, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험이 DB에 예전 조직을 직접 넣는 문장 하나가 끝나기까지. */
    REFUSALS_LEGACY_WRITE: Record<string, never>;
    /** 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    REFUSALS_RUN_HELD: Record<string, never>;
  }
}

// 거부를 보는 표(`tool-refusals.test.ts`, `owner-refusals.test.ts`)가 함께 쓰는 장면: 붙잡은 실행 시도와 그 토큰, 연구가 만든 기록.

/** 붙잡은 실행 시도. 시험이 그 토큰으로 도구를 직접 부른다. */
export type Caller = {
  organizationId: string;
  agentId: string;
  runId: string;
  token: string;
};

export async function refusalScene(
  owner: ReturnType<typeof testFolders>,
  scripts: Parameters<typeof scriptedAgents>[0] = {}
) {
  const agents = scriptedAgents(scripts);
  const capture = capturingTokens(agents.runtime);
  const t = await serveTest(owner, { runtime: capture.runtime });
  const helpers = serverHelpers(() => t);
  const heldRun = async (
    organizationId: string,
    agentId: string,
    wake: () => Promise<unknown>
  ) => {
    const gate = owner.gate();
    agents.queue(agentId, { steps: [{ do: "hold", until: gate.wait }] });
    await wake();
    await owner.wait(gate.arrived, "REFUSALS_RUN_HELD");
    const caller: Caller = {
      organizationId,
      agentId,
      ...capture.runOf(agentId),
    };
    return { caller, gate };
  };
  /** `목표 설정`의 조직. 제품은 이제 목표 없이 조직을 만들지 않으므로 그 단계는 예전 조직으로만 닿는다. */
  const legacyOrganization = (name: string) =>
    owner.step("REFUSALS_LEGACY_WRITE", () =>
      insertLegacyOrganization(t.db, name, {
        files: [
          {
            path: "AGENTS.md",
            content: "지침",
            source: "roles/lead/AGENTS.md",
            sourceDigest: "0".repeat(64),
          },
        ],
      })
    );
  const conversationOf = async (organizationId: string) => {
    const [first] = await helpers.get(
      `/api/organizations/${organizationId}/conversations`,
      conversationSummaryListSchema
    );
    return present(first, "a conversation of the organization").id;
  };
  return { agents, t, helpers, heldRun, legacyOrganization, conversationOf };
}

/** 조직이 정말 `stage`일 때 부르고, 성공한 뒤 단계가 `moves`대로 바뀌거나 그대로인지 본다. */
export async function calledIn<T>(
  t: ServedTest,
  organizationId: string,
  stage: LifecycleStage,
  { what, moves }: { what: string; moves: boolean },
  call: () => Promise<T>
): Promise<T> {
  const stageNow = async () =>
    answered(
      await t.request("GET", `/api/organizations/${organizationId}`),
      200,
      organizationDetailSchema
    ).stage;
  expect([what, "is called in", await stageNow()]).toEqual([
    what,
    "is called in",
    stage,
  ]);
  const answer = await call();
  expect([what, "moves the stage", (await stageNow()) !== stage]).toEqual([
    what,
    "moves the stage",
    moves,
  ]);
  return answer;
}

const fieldsOf = (input: unknown) =>
  z.record(z.string(), z.unknown()).parse(input);

/** 이 입력으로 부를 때 서버가 받는 경로 변수와 본문. */
export function sentBy(tool: OrgToolName, input: unknown) {
  const fields = fieldsOf(input);
  const { params } = orgTools[tool];
  return {
    params: Object.fromEntries(params.map((name) => [name, fields[name]])),
    body: splitOrgToolInput(tool, fields).rest,
  };
}

export function callTool(
  t: ServedTest,
  { token }: Pick<Caller, "token">,
  tool: OrgToolName,
  input: unknown
): Promise<Reply> {
  const { method } = orgTools[tool];
  const { path, rest } = splitOrgToolInput(tool, fieldsOf(input));
  switch (method) {
    case "GET": {
      const query = new URLSearchParams();
      for (const [name, value] of Object.entries(rest))
        query.set(name, String(value));
      return t.tool(token, method, query.size ? `${path}?${query}` : path);
    }
    case "POST":
    case "PATCH":
      return t.tool(token, method, path, rest);
  }
}

/** 성공해야 하는 호출의 답. */
export async function callOk<K extends OrgToolName>(
  t: ServedTest,
  caller: Pick<Caller, "token">,
  tool: K,
  input: OrgToolInput<K>,
  status: 200 | 201 | 202 = 201
) {
  return answered(
    await callTool(t, caller, tool, input),
    status,
    orgTools[tool].output
  );
}

/** `연구 진행` 조직에 표가 가리키는 기록을 부르는 쪽의 도구로 만든다. 작업은 모두 부르는 쪽이 맡고, 글마다 조직의 이름이 있다. */
export async function researchRecords(
  t: ServedTest,
  caller: Caller,
  organizationName: string
) {
  const text = (about: string) => `${organizationName}의 ${about}`;
  const made = async <K extends OrgToolName>(tool: K, input: OrgToolInput<K>) =>
    recordId(await callOk(t, caller, tool, input));
  const task = (title: string, researchNodeId?: string) =>
    made("create_task", {
      title: text(title),
      assigneeAgentId: caller.agentId,
      ...(researchNodeId && { researchNodeId }),
    });
  const node = (
    kind: "problem" | "hypothesis" | "experiment",
    parentNodeId?: string
  ) =>
    made("create_research_node", {
      kind,
      title: text(kind),
      ...(parentNodeId && { parentNodeId }),
    });
  const problem = await node("problem");
  const discarded = await node("experiment", problem);
  await callOk(t, caller, "discard_research_node", { nodeId: discarded }, 200);
  const taskId = await task("작업");
  const memory = await made("write_memory", {
    scope: "organization",
    content: text("기억"),
  });
  const artifact = (title: string) =>
    made("record_artifact", {
      taskId,
      title: text(title),
      format: "text",
      content: text(title),
    });
  return {
    memory,
    problem,
    discarded,
    task: taskId,
    finishedTask: await task("끝낼 작업"),
    linkedTask: await task("다른 노드로 옮길 작업", problem),
    unlinkedTask: await task("노드에서 뗄 작업", problem),
    artifact: await artifact("보고서"),
    figure: await artifact("그림"),
    orphan: await node("hypothesis"),
    branch: await node("hypothesis"),
    child: await node("experiment", problem),
    spare: await node("experiment", problem),
  };
}
export type ResearchRecord = keyof Awaited<ReturnType<typeof researchRecords>>;
