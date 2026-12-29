import { answered } from "@babojubot/contracts/testing";
import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  agentDetailSchema,
  artifactSchema,
  eventListSchema,
  flowTemplateCopySchema,
  researchMapSchema,
  runDetailSchema,
  runSummaryListSchema,
  taskDetailSchema,
  taskListSchema,
  conversationPageSchema,
  type ArtifactFileRead,
  type RecoveredIntent,
  type RunRequest,
  type RuntimeAdapter,
  type WakeReason,
  attemptAll,
  conversationMessageSchema,
  inboxItemStateSchema,
  organizationDetailSchema,
  organizationSchema,
  orgTools,
} from "@babojubot/contracts";
import type { z } from "zod";
import {
  acceptIntent,
  controlAgent,
  findIntentByKey,
  type Database,
} from "@babojubot/db";
import {
  failArtifactRecord,
  insertCompletedIntent,
  intentStatusOf,
  lockWaiting,
  queuedOn,
  setIntentRequest,
  setOrganizationStage,
  whileHoldingRun,
  setIntentSettleAttempts,
  setIntentSource,
  setStoredJson,
} from "@babojubot/db/testing";
import { realClock } from "@babojubot/process";
import {
  awaitedLater,
  readOnEvent,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { neverAborted, testFolders } from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stageTierMs, watchDiagnostics } from "@babojubot/process/test-support";
import { Workspaces, WorkspaceIdentityError } from "../src/workspace.ts";
import { calls, idle, scriptedAgents, serverHelpers } from "./scenarios.ts";
import {
  acquireServer,
  acquireTreeCall,
  allOwned,
  drivenWorkspace,
  serveTest,
  serverCalls,
  type ServerCalls,
  type OwnedServer,
} from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    INTENT_RUN_HELD: Record<string, never>;
    /** 붙잡아 둔 읽기가 그 자리에 닿기까지. */
    INTENT_READ_HELD: Record<string, never>;
    /** 요청 조립이 시험의 붙잡기(gate)에 닿기까지. */
    INTENT_ASSEMBLY_HELD: Record<string, never>;
    /** 정리가 붙잡은 요청 조립을 놓아 주기까지. */
    INTENT_ASSEMBLY_RELEASED: Record<string, never>;
    /** 시험이 얻은 실행 시도 행 잠금이 잡히기까지. */
    INTENT_LOCK_HELD: Record<string, never>;
    /** 잠금 뒤로 밀린 요청이 그 잠금을 기다리는지 세는 질의가 끝나기까지. */
    INTENT_LOCK_WAITERS: Record<string, never>;
    /** 재시작 뒤 Lead의 복구 상태가 정해지기까지(되풀이해 읽기). */
    INTENT_RECOVERY_SETTLED: Record<string, never>;
    /** 시험이 쥔 트랜잭션이 끝나기까지. */
    INTENT_LOCK_TRANSACTION: Record<string, never>;
    /** 재시작 사이에 DB·파일을 바꾸는 일이 끝나기까지. */
    INTENT_RESTART_BETWEEN: Record<string, never>;
    /** 시험이 DB에서 읽는 문장이 끝나기까지. */
    INTENT_STATE_READ: Record<string, never>;
    /** 시험이 DB 상태를 바꾸는 문장이 끝나기까지. */
    INTENT_STATE_WRITE: Record<string, never>;
    /** 시험이 쓰는 파일 쓰기가 끝나기까지. */
    INTENT_FILE_WRITE: Record<string, never>;
    /** 시험이 지우는 파일 삭제가 끝나기까지. */
    INTENT_FILE_REMOVE: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** 붙잡힌 읽기에 닿을 호출: 소유자의 획득. */
type HeldCall = ReturnType<ServerCalls["send"]>;

// 실제 모델은 없고, 서버 정지는 같은 프로세스의 정상 종료(`stopServer`)로 만든다.
// 중단 지점은 진행 중 실행 시도의 토큰으로 직접 부른 도구 호출(효과 commit 뒤)과, 같은 입력 표기로 수락만 한 의도(효과 commit 전)로 고정한다.

/**
 * 정산 뒤 다시 읽을 때 없는 것으로 보일 실행 의도 ID와 깨우기 사유 종류. 의도 기록을 지우는 경로가 없고 깨우기 사유가 빠지는 실행
 * 종료는 취소로 모델 전에 끝나, 기록이 맞지 않는 순간을 이 표식으로 만든다. 그 밖의 의도·사유는 그대로 읽는다.
 */
const vanished = vi.hoisted(() => ({
  ids: new Set<string>(),
  wakeKinds: new Set<string>(),
}));
vi.mock("@babojubot/db", async (original) => {
  const real = await original<typeof import("@babojubot/db")>();
  return {
    ...real,
    findIntent: async (...args: Parameters<typeof real.findIntent>) => {
      const [, intentId] = args;
      return vanished.ids.has(intentId) ? undefined : real.findIntent(...args);
    },
    loadRunWakeReasons: async (
      ...args: Parameters<typeof real.loadRunWakeReasons>
    ) => {
      const hidden = new Set(vanished.wakeKinds);
      return (await real.loadRunWakeReasons(...args)).filter(
        (reason) => !hidden.has(reason.kind)
      );
    },
  };
});

type ForRun = Workspaces["forRun"];
type ReadArtifact = Workspaces["readArtifact"];
/**
 * 시험이 바꾸는 조직 폴더 동작: 요청 조립의 작업 폴더 준비(`forRun`)와 산출물 파일 읽기(`readArtifact`). 비어 있으면 실제 동작이다.
 * 각 대역은 실제 호출(`real`)을 받아 그 앞뒤를 정한다. 정리의 첫 단계(`resetDoubles`)가 비운다.
 */
const workspaceDoubles = vi.hoisted(() => ({
  forRun: undefined as
    | undefined
    | ((
        real: () => ReturnType<ForRun>,
        organizationId: string,
        agentId: string
      ) => ReturnType<ForRun>),
  readArtifact: undefined as
    | undefined
    | ((
        real: () => Promise<ArtifactFileRead>,
        organizationId: string,
        requested: string
      ) => Promise<ArtifactFileRead>),
}));
vi.mock("../src/workspace.ts", async (original) => {
  const real = await original<typeof import("../src/workspace.ts")>();
  class Workspaces extends real.Workspaces {
    override forRun(...args: Parameters<ForRun>) {
      const around = workspaceDoubles.forRun;
      const call = () => super.forRun(...args);
      return around ? around(call, args[0], args[1]) : call();
    }
    override readArtifact(...args: Parameters<ReadArtifact>) {
      const around = workspaceDoubles.readArtifact;
      const call = () => super.readArtifact(...args);
      return around ? around(call, args[0], args[1]) : call();
    }
  }
  return { ...real, Workspaces };
});

const resetDoubles = () => {
  vanished.ids.clear();
  vanished.wakeKinds.clear();
  workspaceDoubles.forRun = undefined;
  workspaceDoubles.readArtifact = undefined;
};
beforeEach(() => {
  owner.atClose(resetDoubles);
});

/** 요청은 그 서버를 얻은 소유자(`by`)가 얻는다: 서버보다 늦게 얻은 요청의 끝을 그 소유자의 정리가 서버를 끄기 전에 확인한다. */
const http = (base: () => string, by: TieredOwner = owner) => {
  const { request, send } = serverCalls(by, base);
  const toolRequest = (
    token: string,
    route: string,
    body: unknown,
    key?: string
  ) =>
    [
      "POST",
      `/api/tools${route}`,
      body,
      {
        authorization: `Bearer ${token}`,
        ...(key ? { "idempotency-key": key } : {}),
      },
    ] as const;
  const get = async <S extends z.ZodType>(route: string, schema: S) =>
    answered(await request("GET", route), 200, schema);
  return {
    request,
    get,
    tool: (token: string, route: string, body: unknown, key?: string) =>
      request(...toolRequest(token, route, body, key)),
    sendTool: (token: string, route: string, body: unknown, key?: string) =>
      send(...toolRequest(token, route, body, key)),
    events: (orgId: string) =>
      get(`/api/organizations/${orgId}/events`, eventListSchema),
    runs: (orgId: string, agentId: string) =>
      get(
        `/api/organizations/${orgId}/runs?agentId=${agentId}`,
        runSummaryListSchema
      ),
    run: (orgId: string, runId: string) =>
      get(`/api/organizations/${orgId}/runs/${runId}`, runDetailSchema),
    agent: (orgId: string, agentId: string) =>
      get(`/api/organizations/${orgId}/agents/${agentId}`, agentDetailSchema),
    /** 본문을 주면 그 답장만 본다: 조직을 준비하며 Lead가 남긴 답장을 뺀다. */
    agentReplies: async (orgId: string, ...bodies: string[]) =>
      (
        await get(
          `/api/organizations/${orgId}/messages`,
          conversationPageSchema
        )
      ).messages.filter(
        (m) =>
          m.author === "agent" && (!bodies.length || bodies.includes(m.body))
      ),
    tasks: (orgId: string) =>
      get(`/api/organizations/${orgId}/tasks`, taskListSchema),
    say: async (orgId: string, body: string) =>
      answered(
        await request("POST", `/api/organizations/${orgId}/messages`, {
          body,
        }),
        201,
        conversationMessageSchema
      ),
  };
};

/** 실행 의도가 고정하는 입력 표기(경로 변수와 본문)와 그 digest. 도구 경로가 쓰는 것과 같다. */
const draft = (
  tool:
    "send_message" | "record_artifact" | "create_task" | "create_research_node",
  body: unknown,
  key: string | null,
  source: unknown = null
) => {
  const request = JSON.stringify({ params: {}, body });
  return {
    key,
    tool,
    request,
    digest: createHash("sha256").update(request).digest("hex"),
    source,
  };
};

const recoveries = (reasons: WakeReason[]) =>
  reasons.filter(
    (r): r is Extract<WakeReason, { kind: "intent_recovery" }> =>
      r.kind === "intent_recovery"
  );
const outcomes = (intents: RecoveredIntent[]) =>
  intents.map((i) => [i.tool, i.outcome.status]);

/** 재시작 뒤 Lead의 복구 상태가 정해지기까지. 막힘은 `agent.recovery_blocked` Event가 알린다. */
const recoverySettled = async (
  server: string,
  api: ReturnType<typeof http>,
  org: { id: string; lead: { id: string } }
) => {
  const { recovery } = await owner.step(
    "INTENT_RECOVERY_SETTLED",
    (signal) =>
      readOnEvent(
        { server, organizationId: org.id },
        () => api.agent(org.id, org.lead.id),
        (agent) => agent.recovery !== null,
        signal
      ),
    { cancel: { endMs: stageTierMs.step } }
  );
  return recovery;
};

/** 서버 재시작 뒤 복구 깨우기를 받은 Lead 요청을, 건 횟수까지 프로바이더가 모델을 부르기 전에 실패로 끝낸다(세션 없음). */
function failingBeforeModel(real: RuntimeAdapter) {
  let fault:
    { leadId: string; times: number; failed: RunRequest[] } | undefined;
  const runtime: RuntimeAdapter = {
    ...real,
    async execute(request, control) {
      if (
        fault &&
        request.identity.agentId === fault.leadId &&
        request.wakeReasons.some((r) => r.kind === "intent_recovery") &&
        fault.failed.length < fault.times
      ) {
        fault.failed.push(request);
        return {
          stopReason: "failed",
          error: "프로바이더가 모델을 부르기 전에 실패했습니다.",
          summary: null,
          usage: null,
          nextSession: null,
        };
      }
      return real.execute(request, control);
    },
  };
  return {
    runtime,
    /** `failed`는 실패로 끝낸 요청이다. `stop` 뒤에는 진짜로 돈다. */
    failBeforeModel(leadId: string, times: number) {
      const armed = { leadId, times, failed: [] as RunRequest[] };
      fault = armed;
      return {
        failed: armed.failed,
        stop: () => {
          fault = undefined;
        },
      };
    },
  };
}

/**
 * 연구 진행 중인 조직과, Lead가 실행 시도 안에서 멈춘 상태. 멈춘 실행 시도의 요청(토큰 포함)을 돌려준다.
 * `restart`는 서버를 멈추고 같은 DB·폴더로 다시 띄운 뒤 대기 깨우기를 모두 처리한다.
 */
async function heldLead(
  name: string,
  {
    otherOrganization = false,
    by = owner,
    dataDir,
  }: {
    otherOrganization?: boolean;
    by?: TieredOwner;
    dataDir?: string;
  } = {}
) {
  const root =
    dataDir ??
    (await owner.within(owner.make("intent-recovery-"), "SERVER_WORKSPACE"));
  const agents = scriptedAgents();
  const { runtime, failBeforeModel } = failingBeforeModel(agents.runtime);
  const t = await serveTest(by, { runtime, dataDir: root });
  const { researching, say, tasksOf } = serverHelpers(() => t);
  const withTask = async (orgName: string) => {
    const org = await researching(agents, orgName);
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "근거 정리", assigneeAgentId: org.workers[0]!.id },
      })
    );
    agents.queue(org.workers[0]!.id, idle);
    await say(org.id, "작업 만들기");
    await t.drain();
    return org;
  };
  // 다른 조직의 작업: 이 조직의 도구 호출이 가리키면 없는 작업과 같아야 한다.
  const other = otherOrganization ? await withTask("다른 조직") : undefined;
  const otherTask = other && (await tasksOf(other.id))[0]!;
  const org = await withTask(name);
  const gate = by.gate();
  let held!: RunRequest;
  agents.queue(org.lead.id, (request) => {
    held = request;
    return { steps: [{ do: "hold", until: gate.wait }] };
  });
  await say(org.id, "멈출 실행");
  await by.wait(gate.arrived, "INTENT_RUN_HELD");
  let restarted: OwnedServer | undefined;
  const baseUrl = () => restarted?.url ?? t.baseUrl;
  const api = http(baseUrl, by);
  const task = (await api.tasks(org.id))[0]!;
  const restart = async (
    between?: () => Promise<void>,
    { drain = true }: { drain?: boolean } = {}
  ) => {
    if (restarted) await by.end(restarted);
    else await t.stopServer();
    if (between) await by.step("INTENT_RESTART_BETWEEN", () => between());
    restarted = await by.within(
      acquireServer(
        by,
        { db: t.db, runtime, dataDir: root },
        { what: "the restarted server" }
      ),
      "SERVER_START"
    );
    if (drain) await restarted.drain();
  };
  return {
    agents,
    failBeforeModel,
    org,
    task,
    held,
    gate,
    api,
    restart,
    root,
    t,
    current: (): Pick<OwnedServer, "drain" | "tickHeartbeats"> =>
      restarted ?? t,
    baseUrl,
    other: other && { org: other, task: otherTask! },
    db: t.db as Database,
  };
}

/** 다시 해도 같은 까닭으로 막힐 기록을 남긴 Lead. 막히면 첫 시도에서 끝나고 모델은 부르지 않는다. */
async function brokenRecovery(name: string) {
  const lead = await heldLead(name);
  const { org, agents, api, restart } = lead;
  const blockedAtOnce = async () => {
    const modelRuns = agents.of(org.lead.id).length;
    const watched = watchDiagnostics(owner, "error");
    await restart();
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "inconsistent_record",
      since: expect.any(String),
    });
    expect(
      watched.seen().filter((d) => d.event === "runs.intent-recovery-failed")
    ).toEqual([]);
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
  };
  return { ...lead, blockedAtOnce };
}

/** 같은 서버에 조직을 하나 더 만들어 그 Lead가 같은 키 문자열로 답장한다. */
async function heldOtherOrganization(
  api: ReturnType<typeof http>,
  agents: ReturnType<typeof scriptedAgents>,
  current: () => Pick<OwnedServer, "drain">
) {
  const created = answered(
    await api.request("POST", "/api/organizations", {
      name: "다른 조직",
      goal: "다른 목표",
      completionCriteria: "다른 기준",
    }),
    201,
    organizationDetailSchema
  );
  const lead = created.agents.find((a) => a.role === "lead")!;
  await current().drain();
  const gate = owner.gate();
  let held!: RunRequest;
  agents.queue(lead.id, (request) => {
    held = request;
    return { steps: [{ do: "hold", until: gate.wait }] };
  });
  await api.say(created.id, "답장해 줘");
  await owner.wait(gate.arrived, "INTENT_RUN_HELD");
  const reply = await api.tool(
    held.access.token,
    "/messages",
    { body: "다른 조직 답장" },
    "k-shared"
  );
  answered(reply, 201, orgTools.send_message.output);
  gate.open();
  await current().drain();
  return {
    replies: (await api.agentReplies(created.id))
      .map((m) => m.body)
      .filter((b) => b === "다른 조직 답장"),
  };
}

describe("execution intent recovery across a server restart", () => {
  it("returns the first result of a write committed before the response was lost, both to the next run before the model and to a retransmission with a new token", async () => {
    const { agents, org, held, api, restart, current } =
      await heldLead("응답 유실 조직");
    const token = held.access.token;
    const first = await api.tool(
      token,
      "/messages",
      { body: "보낸 답장" },
      "k-c"
    );
    answered(first, 201, orgTools.send_message.output);
    const messagesBefore = (await api.events(org.id)).filter(
      (e) => e.type === "message.created" && e.payload.author === "agent"
    ).length;
    let next!: RunRequest;
    let nextToken = "";
    agents.queue(org.lead.id, (request) => {
      next = request;
      nextToken = request.access.token;
      return idle;
    });
    await restart();
    const [recovery] = recoveries(next.wakeReasons);
    expect(recovery).toMatchObject({ interruptedRunId: held.identity.runId });
    expect(recovery!.intents).toEqual([
      {
        intentId: expect.any(String),
        tool: "send_message",
        request: { params: {}, body: { body: "보낸 답장" } },
        outcome: { status: "completed", result: first.body },
      },
    ]);
    expect(next.wakeReasons.map((r) => r.kind).sort()).toEqual([
      "intent_recovery",
      "owner_message",
    ]);
    expect(
      (await api.agentReplies(org.id, "보낸 답장")).map((m) => m.body)
    ).toEqual(["보낸 답장"]);
    // 옛 토큰은 거부된다. 다음 실행 시도는 이미 끝났으므로 새 토큰의 재전송은 다시 멈춘 실행 시도에서 확인한다.
    expect(
      await api.tool(token, "/messages", { body: "보낸 답장" }, "k-c")
    ).toEqual({
      status: 401,
      body: { error: { code: "invalid_token" } },
    });
    expect(nextToken).not.toBe(token);
    const gate = owner.gate();
    let third!: RunRequest;
    agents.queue(org.lead.id, (request) => {
      third = request;
      return { steps: [{ do: "hold", until: gate.wait }] };
    });
    await api.say(org.id, "다시 확인");
    await owner.wait(gate.arrived, "INTENT_RUN_HELD");
    const again = await api.tool(
      third.access.token,
      "/messages",
      { body: "보낸 답장" },
      "k-c"
    );
    expect(again).toEqual(first);
    gate.open();
    await current().drain();
    expect(
      (await api.agentReplies(org.id, "보낸 답장")).map((m) => m.body)
    ).toEqual(["보낸 답장"]);
    const agentMessages = (events: Awaited<ReturnType<typeof api.events>>) =>
      events.filter(
        (e) => e.type === "message.created" && e.payload.author === "agent"
      ).length;
    expect(agentMessages(await api.events(org.id))).toBe(messagesBefore);
  });

  it("performs an accepted write that had no effect yet exactly once before the model runs, even when the recovering run is interrupted again", async () => {
    const { agents, org, held, api, restart, db } =
      await heldLead("효과 전 조직");
    const accepted = await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "복구로 보낼 답장" }, "k-b")
      )
    );
    expect(accepted.kind).toBe("accepted");
    const gate = owner.gate();
    let second!: RunRequest;
    agents.queue(org.lead.id, (request) => {
      second = request;
      return { steps: [{ do: "hold", until: gate.wait }] };
    });
    await restart(undefined, { drain: false });
    await owner.wait(gate.arrived, "INTENT_RUN_HELD");
    expect(outcomes(recoveries(second.wakeReasons)[0]!.intents)).toEqual([
      ["send_message", "completed"],
    ]);
    expect(
      (await api.agentReplies(org.id, "복구로 보낼 답장")).map((m) => m.body)
    ).toEqual(["복구로 보낼 답장"]);
    let third!: RunRequest;
    agents.queue(org.lead.id, (request) => {
      third = request;
      return idle;
    });
    await restart();
    const thirdRecoveries = recoveries(third.wakeReasons);
    expect(thirdRecoveries.map((r) => r.interruptedRunId)).toEqual([
      held.identity.runId,
    ]);
    expect(outcomes(thirdRecoveries[0]!.intents)).toEqual([
      ["send_message", "completed"],
    ]);
    expect(
      (await api.agentReplies(org.id, "복구로 보낼 답장")).map((m) => m.body)
    ).toEqual(["복구로 보낼 답장"]);
    const runs = await api.runs(org.id, org.lead.id);
    expect(runs.slice(0, 3).map((r) => r.status)).toEqual([
      "completed",
      "server_restart",
      "server_restart",
    ]);
  });

  it("registers the bytes fixed at acceptance even after the file changes or disappears, and blocks instead of reading a new file when the fixed source is gone", async () => {
    const { agents, org, task, held, api, restart, db, root, current } =
      await heldLead("파일 원본 조직");
    const workspaces = new Workspaces(root, db);
    const folder = held.workspace!.cwd;
    await owner.step("INTENT_FILE_WRITE", () =>
      writeFile(path.join(folder, "보고서.md"), "# 수락 때 원문")
    );
    const input = { taskId: task.id, title: "보고서", path: "보고서.md" };
    // 나중에 되찾을 고정 원본 자료를 미리 읽어 둔다.
    const source = await owner.within(
      acquireTreeCall(
        owner,
        () => workspaces.readArtifact(org.id, "보고서.md"),
        "the read of 보고서.md"
      ),
      "SERVER_TREE_CALL"
    );
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("record_artifact", input, "k-file", source)
      )
    );
    // 고정한 원본이 없는 의도(기록 모순으로 원본 자료가 사라짐)도 하나 둔다.
    const lost = await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft(
          "record_artifact",
          { ...input, title: "원본 잃음" },
          "k-lost",
          source
        )
      )
    );
    if (lost.kind !== "accepted") throw new Error("not accepted");
    await owner.step("INTENT_STATE_WRITE", async () => {
      await setIntentSource(db, lost.intent.id, null);
      await writeFile(path.join(folder, "보고서.md"), "# 바뀐 내용");
    });
    const modelRuns = agents.of(org.lead.id).length;
    await restart();
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "missing_source",
      since: expect.any(String),
    });
    const [blockedRun] = await api.runs(org.id, org.lead.id);
    expect(blockedRun).toMatchObject({ status: "failed" });
    const types = (await api.events(org.id)).map((e) => e.type);
    expect(types).toContain("agent.recovery_blocked");
    const taskArtifacts = async () =>
      answered(
        await api.request(
          "GET",
          `/api/organizations/${org.id}/tasks/${task.id}`
        ),
        200,
        taskDetailSchema
      ).artifacts;
    const artifacts = async () => (await taskArtifacts()).map((a) => a.title);
    expect(await artifacts()).toEqual(["보고서"]);

    await api.say(org.id, "막힌 동안 보낸 말");
    await current().tickHeartbeats();
    await current().drain();
    await restart();
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "missing_source",
      since: expect.any(String),
    });
    const retry = async () =>
      api.request(
        "POST",
        `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
        {}
      );
    answered(await retry(), 200, agentDetailSchema);
    await current().drain();
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "missing_source",
      since: expect.any(String),
    });
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    await owner.step("INTENT_STATE_WRITE", () =>
      setIntentSource(db, lost.intent.id, source)
    );
    answered(await retry(), 200, agentDetailSchema);
    await current().drain();
    expect((await api.agent(org.id, org.lead.id)).recovery).toBeNull();
    const resumed = agents.of(org.lead.id).slice(modelRuns);
    expect(resumed).toHaveLength(1);
    const [recovery] = recoveries(resumed[0]!.request.wakeReasons);
    expect(outcomes(recovery!.intents)).toEqual([
      ["record_artifact", "completed"],
      ["record_artifact", "completed"],
    ]);
    expect(
      resumed[0]!.request.wakeReasons
        .filter((r) => r.kind === "owner_message")
        .map((r) => (r as { body: string }).body)
    ).toEqual(["멈출 실행", "막힌 동안 보낸 말"]);
    expect(await artifacts()).toEqual(["보고서", "원본 잃음"]);
    for (const summary of await taskArtifacts()) {
      const artifact = answered(
        await api.request(
          "GET",
          `/api/organizations/${org.id}/artifacts/${summary.id}`
        ),
        200,
        artifactSchema
      );
      expect(artifact.content).toBe("# 수락 때 원문");
    }
    expect((await api.events(org.id)).map((e) => e.type)).toEqual(
      expect.arrayContaining([
        "agent.recovery_retried",
        "agent.recovery_resolved",
      ])
    );
  });

  it("blocks a recovery whose fixed source is broken instead of recording an artifact from it", async () => {
    const { agents, org, task, held, api, restart, db } =
      await heldLead("깨진 원본 조직");
    const accepted = await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft(
          "record_artifact",
          { taskId: task.id, title: "보고서", path: "보고서.md" },
          "k-broken",
          null
        )
      )
    );
    if (accepted.kind !== "accepted") throw new Error("not accepted");
    await owner.step("INTENT_STATE_WRITE", () =>
      setIntentSource(db, accepted.intent.id, {
        ok: true,
        snapshot: { content: "내용만 남음" },
      })
    );
    const modelRuns = agents.of(org.lead.id).length;
    await restart();
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "inconsistent_record",
      since: expect.any(String),
    });
    expect(
      answered(
        await api.request(
          "GET",
          `/api/organizations/${org.id}/tasks/${task.id}`
        ),
        200,
        taskDetailSchema
      ).artifacts
    ).toEqual([]);
  });

  it("blocks a recovery at once when the text artifact it left was given a fixed file, instead of trying it again", async () => {
    const { org, held, task, blockedAtOnce, api, db } =
      await brokenRecovery("글 산출물 조직");
    const accepted = await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft(
          "record_artifact",
          {
            taskId: task.id,
            title: "글 보고서",
            format: "text",
            content: "본문",
          },
          "k-text",
          {
            ok: true,
            snapshot: {
              format: "text",
              content: "파일 내용",
              file: {
                name: "파일.txt",
                path: "파일.txt",
                mediaType: "text/plain",
                size: 13,
              },
              bytes: Buffer.from("파일 내용").toString("base64"),
            },
          } satisfies ArtifactFileRead
        )
      )
    );
    expect(accepted.kind).toBe("accepted");
    await blockedAtOnce();
    expect(
      (
        await api.get(
          `/api/organizations/${org.id}/tasks/${task.id}`,
          taskDetailSchema
        )
      ).artifacts
    ).toEqual([]);
  });

  it("blocks a recovery at once when a record its command reads is broken, instead of trying it again", async () => {
    const { org, held, blockedAtOnce, api, db } =
      await brokenRecovery("깨진 템플릿 조직");
    const map = `/api/organizations/${org.id}/research-map`;
    const before = await api.get(map, researchMapSchema);
    const accepted = await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft(
          "create_research_node",
          { kind: "idea", title: "남은 생각", body: "" },
          "k-node"
        )
      )
    );
    expect(accepted.kind).toBe("accepted");
    const template = await api.get(
      `/api/organizations/${org.id}/flow-template`,
      flowTemplateCopySchema
    );
    await owner.step("INTENT_STATE_WRITE", () =>
      setStoredJson(
        db,
        { table: "flow_templates", id: template.id, column: "node_kinds" },
        { note: "종류가 아님" }
      )
    );
    await blockedAtOnce();
    expect(await api.get(map, researchMapSchema)).toEqual(before);
  });

  it("keeps counting settlement attempts across restarts, and only the owner's retry, not reading or archiving the Inbox item, lets it settle again", async () => {
    const { agents, org, held, api, restart, db, current } =
      await heldLead("재시도 한도 조직");
    const accepted = await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "한도 뒤 답장" }, "k-limit")
      )
    );
    if (accepted.kind !== "accepted") throw new Error("not accepted");
    // 앞선 재시작들에서 이미 한도만큼 정산을 시작했다가 멈춘 기록.
    await owner.step("INTENT_STATE_WRITE", () =>
      setIntentSettleAttempts(db, accepted.intent.id, 3)
    );
    const modelRuns = agents.of(org.lead.id).length;
    await restart();
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "retry_exhausted",
      since: expect.any(String),
    });
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    expect(await api.agentReplies(org.id, "한도 뒤 답장")).toEqual([]);
    const [blockedRun] = await api.runs(org.id, org.lead.id);
    for (const change of [{ read: true }, { archived: true }])
      answered(
        await api.request(
          "PUT",
          `/api/organizations/${org.id}/inbox/run_failure/${blockedRun!.id}`,
          change
        ),
        200,
        inboxItemStateSchema
      );
    await restart();
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "retry_exhausted",
      since: expect.any(String),
    });
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    answered(
      await api.request(
        "POST",
        `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
        {}
      ),
      200,
      agentDetailSchema
    );
    await current().drain();
    expect((await api.agent(org.id, org.lead.id)).recovery).toBeNull();
    expect(
      (await api.agentReplies(org.id, "한도 뒤 답장")).map((m) => m.body)
    ).toEqual(["한도 뒤 답장"]);
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns + 1);
  });

  it("keeps one effect for concurrent retransmissions of one intent and separate effects for separate intents with the same content", async () => {
    const { org, held, api, db } = await heldLead("동시 재전송 조직");
    const token = held.access.token;
    const same = await queuedOn(
      owner,
      db,
      { organization: org.id },
      Array.from(
        { length: 4 },
        () => () =>
          api.tool(token, "/messages", { body: "같은 의도" }, "k-same")
      )
    );
    expect(same.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    expect(
      new Set(
        same.map((r) => answered(r, 201, orgTools.send_message.output).id)
      ).size
    ).toBe(1);
    expect(same[0]!.status).toBe(201);
    answered(
      await api.tool(token, "/messages", { body: "같은 의도" }, "k-other"),
      201,
      orgTools.send_message.output
    );
    answered(
      await api.tool(token, "/messages", { body: "같은 의도" }),
      201,
      orgTools.send_message.output
    );
    expect(
      await api.tool(token, "/messages", { body: "다른 입력" }, "k-same")
    ).toEqual({
      status: 409,
      body: { error: { code: "idempotency_conflict" } },
    });
    expect(
      await api.tool(token, "/tasks", { title: "다른 도구" }, "k-same")
    ).toEqual({
      status: 409,
      body: { error: { code: "idempotency_conflict" } },
    });
    expect(
      (await api.agentReplies(org.id, "같은 의도")).map((m) => m.body)
    ).toEqual(["같은 의도", "같은 의도", "같은 의도"]);
  });

  it("returns a completed result after the stage closed the tool, but settles a pending write of a closed tool as a refusal without effect", async () => {
    const { agents, org, task, held, api, restart, db } =
      await heldLead("단계 변경 조직");
    const token = held.access.token;
    const assigneeAgentId = org.workers[0]!.id;
    const created = await api.tool(
      token,
      "/tasks",
      { title: "끝난 쓰기", assigneeAgentId },
      "k-done"
    );
    answered(created, 201, orgTools.create_task.output);
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft(
          "create_task",
          { title: "남은 쓰기", assigneeAgentId },
          "k-pending"
        )
      )
    );
    // 결과 제출로 연구 단계를 넘긴다. 작업 만들기는 이제 닫혔다.
    const artifact = await api.tool(
      token,
      "/artifacts",
      { taskId: task.id, title: "근거", format: "text", content: "근거" },
      "k-artifact"
    );
    const recorded = answered(artifact, 201, orgTools.record_artifact.output);
    expect(recorded).toMatchObject({ title: "근거" });
    const result = await api.tool(
      token,
      "/results",
      { summary: "결과", artifactIds: [recorded.id] },
      "k-result"
    );
    answered(result, 201, orgTools.submit_result.output);
    expect(
      await api.tool(
        token,
        "/tasks",
        { title: "새 쓰기", assigneeAgentId },
        "k-new"
      )
    ).toEqual({
      status: 409,
      body: { error: { code: "stage_closed" } },
    });
    expect(
      await api.tool(
        token,
        "/tasks",
        { title: "끝난 쓰기", assigneeAgentId },
        "k-done"
      )
    ).toEqual(created);
    let next!: RunRequest;
    agents.queue(org.lead.id, (request) => {
      next = request;
      return idle;
    });
    await restart();
    const [recovery] = recoveries(next.wakeReasons);
    expect(recovery!.intents.map((i) => [i.request?.body, i.outcome])).toEqual([
      [
        { title: "끝난 쓰기", assigneeAgentId },
        { status: "completed", result: created.body },
      ],
      [
        { title: "남은 쓰기", assigneeAgentId },
        { status: "refused", reason: "stage" },
      ],
      [
        { taskId: task.id, title: "근거", format: "text", content: "근거" },
        { status: "completed", result: artifact.body },
      ],
      [
        { summary: "결과", artifactIds: [recorded.id] },
        { status: "completed", result: result.body },
      ],
    ]);
    expect((await api.tasks(org.id)).map((x) => x.title).sort()).toEqual([
      "근거 정리",
      "끝난 쓰기",
    ]);
  });

  it("drops a pending write of a run the owner cancelled and refuses its retransmission", async () => {
    const { agents, org, held, api, db, current } = await heldLead("취소 조직");
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "취소된 답장" }, "k-cancel")
      )
    );
    answered(
      await api.request(
        "POST",
        `/api/organizations/${org.id}/agents/${org.lead.id}/interrupt`,
        {}
      ),
      200,
      agentDetailSchema
    );
    await current().drain();
    const [cancelled] = await api.runs(org.id, org.lead.id);
    expect(cancelled).toMatchObject({ status: "cancelled" });
    const gate = owner.gate();
    let next!: RunRequest;
    agents.queue(org.lead.id, (request) => {
      next = request;
      return { steps: [{ do: "hold", until: gate.wait }] };
    });
    await api.say(org.id, "다음");
    await owner.wait(gate.arrived, "INTENT_RUN_HELD");
    expect(recoveries(next.wakeReasons)).toEqual([]);
    expect(
      await api.tool(
        next.access.token,
        "/messages",
        { body: "취소된 답장" },
        "k-cancel"
      )
    ).toEqual({ status: 409, body: { error: { code: "intent_cancelled" } } });
    gate.open();
    await current().drain();
    expect(await api.agentReplies(org.id, "취소된 답장")).toEqual([]);
  });

  it("waits for a paused agent before settling, and keeps keys apart across agents and organizations", async () => {
    const { agents, org, held, api, restart, db, current } =
      await heldLead("일시정지 조직");
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "재개 뒤 답장" }, "k-shared")
      )
    );
    // 서버가 멈춘 동안 사용자가 Lead를 일시정지했다(대시보드와 같은 저장 경로).
    let pauseKind: string | undefined;
    await restart(async () => {
      pauseKind = (await controlAgent(db, org.id, org.lead.id, "pause")).kind;
    });
    expect(pauseKind).toBe("ok");
    expect(await api.agentReplies(org.id, "재개 뒤 답장")).toEqual([]);
    expect(
      await owner.step("INTENT_STATE_READ", () =>
        intentStatusOf(db, org.lead.id, "k-shared")
      )
    ).toBe("accepted");
    let next!: RunRequest;
    agents.queue(org.lead.id, (request) => {
      next = request;
      return idle;
    });
    answered(
      await api.request(
        "POST",
        `/api/organizations/${org.id}/agents/${org.lead.id}/resume`,
        {}
      ),
      200,
      agentDetailSchema
    );
    await current().drain();
    expect(outcomes(recoveries(next.wakeReasons)[0]!.intents)).toEqual([
      ["send_message", "completed"],
    ]);
    expect(
      (await api.agentReplies(org.id, "재개 뒤 답장")).map((m) => m.body)
    ).toEqual(["재개 뒤 답장"]);
    const other = await heldOtherOrganization(api, agents, current);
    expect(other.replies).toEqual(["다른 조직 답장"]);
    expect(
      (await api.agentReplies(org.id, "재개 뒤 답장")).map((m) => m.body)
    ).toEqual(["재개 뒤 답장"]);
  });
});

describe("recovery delivery and stored records at the edges", () => {
  /** 다음 Lead 요청 조립의 작업 폴더 준비(`Workspaces.forRun`)를 바꾼다. 정산과 모델 호출 사이의 경계를 고정한다. */
  const onLeadAssemble = (
    leadId: string,
    around: (
      real: () => ReturnType<Workspaces["forRun"]>
    ) => ReturnType<Workspaces["forRun"]>
  ) => {
    workspaceDoubles.forRun = (real, _organizationId, agentId) =>
      agentId === leadId ? around(real) : real();
  };

  it("opens a gate the test held in the request assembly before closing the servers, even when the test body never opens it", async () => {
    const { driven, dataDir, cleanup } = await drivenWorkspace(
      owner,
      realClock,
      "process",
      "intent-recovery-"
    );
    const { org, held, restart, db } = await heldLead("열지 않은 gate 조직", {
      by: driven,
      dataDir,
    });
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "열지 않은 답장" }, "k-unopened")
      )
    );
    const assembling = driven.gate();
    const resumed = owner.signal();
    onLeadAssemble(org.lead.id, async (real) => {
      await assembling.wait(neverAborted);
      resumed.fire();
      return real();
    });
    await restart(undefined, { drain: false });
    await driven.wait(assembling.arrived, "INTENT_ASSEMBLY_HELD");
    // 본문이 실패해 gate를 열지 못한 길과 같다. 회차를 닫는 정리의 첫 단계가 붙잡힌 조립의 gate를 연다.
    // 바깥 신호와 회차 마침을 함께 모아, 신호가 오지 않아도 두 결과를 모두 받는다.
    const closing = awaitedLater(cleanup("passed")());
    await attemptAll(
      [
        () => owner.wait(resumed.arrived, "INTENT_ASSEMBLY_RELEASED"),
        () => closing,
      ],
      "the held request assembly was not let go by the cleanup"
    );
  });

  it("keeps the recovery delivery when building the model request fails after settlement, blocks at the limit, and delivers it after the owner's retry", async () => {
    const { agents, org, held, api, restart, db, current } =
      await heldLead("요청 조립 실패 조직");
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "조립 전 답장" }, "k-assemble")
      )
    );
    let broken = true;
    onLeadAssemble(org.lead.id, (real) =>
      broken ? Promise.reject(new Error("요청 조립 실패")) : real()
    );
    const modelRuns = agents.of(org.lead.id).length;
    await restart();
    expect(
      (await api.agentReplies(org.id, "조립 전 답장")).map((m) => m.body)
    ).toEqual(["조립 전 답장"]);
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "retry_exhausted",
      since: expect.any(String),
    });
    broken = false;
    answered(
      await api.request(
        "POST",
        `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
        {}
      ),
      200,
      agentDetailSchema
    );
    await current().drain();
    const resumed = agents.of(org.lead.id).slice(modelRuns);
    expect(resumed).toHaveLength(1);
    expect(
      outcomes(recoveries(resumed[0]!.request.wakeReasons)[0]!.intents)
    ).toEqual([["send_message", "completed"]]);
    expect((await api.agent(org.id, org.lead.id)).recovery).toBeNull();
    expect(
      (await api.agentReplies(org.id, "조립 전 답장")).map((m) => m.body)
    ).toEqual(["조립 전 답장"]);
  });

  it("keeps the recovery delivery when the owner cancels after settlement but before the model receives the request", async () => {
    const { agents, org, held, api, restart, db, current } =
      await heldLead("조립 중 취소 조직");
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "취소 전 답장" }, "k-boundary")
      )
    );
    const assembling = owner.gate();
    let armed = true;
    onLeadAssemble(org.lead.id, async (real) => {
      if (armed) {
        armed = false;
        await assembling.wait(neverAborted);
      }
      return real();
    });
    const modelRuns = agents.of(org.lead.id).length;
    agents.queue(org.lead.id, idle);
    await restart(undefined, { drain: false });
    await owner.wait(assembling.arrived, "INTENT_ASSEMBLY_HELD");
    answered(
      await api.request(
        "POST",
        `/api/organizations/${org.id}/agents/${org.lead.id}/interrupt`,
        {}
      ),
      200,
      agentDetailSchema
    );
    assembling.open();
    await current().drain();
    const [after, cancelled] = await api.runs(org.id, org.lead.id);
    expect([after!.status, cancelled!.status]).toEqual([
      "completed",
      "cancelled",
    ]);
    expect((await api.agent(org.id, org.lead.id)).recovery).toBeNull();
    const resumed = agents.of(org.lead.id).slice(modelRuns);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.request.identity.runId).toBe(after!.id);
    expect(resumed[0]!.request.wakeReasons.map((r) => r.kind)).toEqual([
      "intent_recovery",
    ]);
    expect(
      outcomes(recoveries(resumed[0]!.request.wakeReasons)[0]!.intents)
    ).toEqual([["send_message", "completed"]]);
    expect(
      (await api.agentReplies(org.id, "취소 전 답장")).map((m) => m.body)
    ).toEqual(["취소 전 답장"]);
  });

  it("keeps the owner's recovery retry resolved when the owner cancels while the retried run builds the request, and the next run receives the result", async () => {
    const { agents, org, held, api, restart, db, current } =
      await heldLead("재시도 중 취소 조직");
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "재시도 전 답장" }, "k-retry-cancel")
      )
    );
    let mode: "fail" | "hold" = "fail";
    const assembling = owner.gate();
    let armed = false;
    onLeadAssemble(org.lead.id, async (real) => {
      if (mode === "fail") throw new Error("요청 조립 실패");
      if (armed) {
        armed = false;
        await assembling.wait(neverAborted);
      }
      return real();
    });
    const modelRuns = agents.of(org.lead.id).length;
    await restart();
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "retry_exhausted",
      since: expect.any(String),
    });

    mode = "hold";
    armed = true;
    agents.queue(org.lead.id, idle);
    answered(
      await api.request(
        "POST",
        `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
        {}
      ),
      200,
      agentDetailSchema
    );
    await owner.wait(assembling.arrived, "INTENT_ASSEMBLY_HELD");
    answered(
      await api.request(
        "POST",
        `/api/organizations/${org.id}/agents/${org.lead.id}/interrupt`,
        {}
      ),
      200,
      agentDetailSchema
    );
    assembling.open();
    await current().drain();

    const [after, cancelled] = await api.runs(org.id, org.lead.id);
    expect([after!.status, cancelled!.status]).toEqual([
      "completed",
      "cancelled",
    ]);
    expect((await api.agent(org.id, org.lead.id)).recovery).toBeNull();
    const events = await api.events(org.id);
    const resolvedAt = events.findIndex(
      (e) => e.type === "agent.recovery_resolved"
    );
    const cancelledAt = events.findIndex(
      (e) => e.type === "run.finished" && e.payload.runId === cancelled!.id
    );
    expect(resolvedAt).toBeGreaterThanOrEqual(0);
    expect(resolvedAt).toBeLessThan(cancelledAt);
    const cancelledFinish = events[cancelledAt];
    if (cancelledFinish?.type !== "run.finished")
      throw new Error("the cancelled run has no run.finished event");
    expect(cancelledFinish.payload.stopReason).toBe("cancelled");
    expect(cancelledFinish.payload.requeuedWakeIds?.length).toBeGreaterThan(0);
    const resumed = agents.of(org.lead.id).slice(modelRuns);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.request.identity.runId).toBe(after!.id);
    expect(resumed[0]!.request.wakeReasons.map((r) => r.kind)).toEqual([
      "intent_recovery",
    ]);
    expect(
      outcomes(recoveries(resumed[0]!.request.wakeReasons)[0]!.intents)
    ).toEqual([["send_message", "completed"]]);
    expect(
      (await api.agentReplies(org.id, "재시도 전 답장")).map((m) => m.body)
    ).toEqual(["재시도 전 답장"]);
  });

  it("marks the original input as unknown instead of an empty input when a completed record has none", async () => {
    const { agents, org, held, api, restart, db } =
      await heldLead("입력 없는 기록 조직");
    const sent = await api.tool(
      held.access.token,
      "/messages",
      { body: "옛 판 답장" },
      "k-legacy"
    );
    answered(sent, 201, orgTools.send_message.output);
    // 이 기능 전 판이 남긴 영수증은 입력을 남기지 않았다(migration 0032 뒤 `request`가 비어 있음).
    await owner.step("INTENT_STATE_WRITE", () =>
      setIntentRequest(db, org.lead.id, "k-legacy", null)
    );
    let next!: RunRequest;
    agents.queue(org.lead.id, (request) => {
      next = request;
      return idle;
    });
    await restart();
    expect(recoveries(next.wakeReasons)[0]!.intents).toEqual([
      {
        intentId: expect.any(String),
        tool: "send_message",
        request: null,
        outcome: { status: "completed", result: sent.body },
      },
    ]);
  });

  it("delivers a completed result with an unknown input, but blocks a pending write whose stored input cannot be read, instead of retrying admission forever", async () => {
    const { agents, org, held, api, restart, db, current, baseUrl } =
      await heldLead("손상된 입력 조직");
    const sent = await api.tool(
      held.access.token,
      "/messages",
      { body: "완료된 답장" },
      "k-done"
    );
    answered(sent, 201, orgTools.send_message.output);
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "손상된 답장" }, "k-corrupt")
      )
    );
    await owner.step("INTENT_STATE_WRITE", async () => {
      await setIntentRequest(db, org.lead.id, "k-done", "{손상");
      await setIntentRequest(db, org.lead.id, "k-corrupt", "{손상");
    });
    const modelRuns = agents.of(org.lead.id).length;
    await restart(undefined, { drain: false });
    expect(await recoverySettled(baseUrl(), api, org)).toEqual({
      state: "blocked",
      reason: "inconsistent_record",
      since: expect.any(String),
    });
    await current().drain();
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    expect(await api.agentReplies(org.id, "손상된 답장")).toEqual([]);
    const [blockedRun] = await api.runs(org.id, org.lead.id);
    const detail = await api.run(org.id, blockedRun!.id);
    const recovery = detail.wakeReasons.find(
      (r) => r.kind === "intent_recovery"
    ) as Extract<WakeReason, { kind: "intent_recovery" }>;
    expect(recovery.intents.map((i) => [i.request, i.outcome.status])).toEqual([
      [null, "completed"],
      [null, "pending"],
    ]);
  });

  it("blocks a recovery whose intent record cannot be read back after settling, instead of counting it settled", async () => {
    const { agents, org, held, api, restart, db, current, baseUrl } =
      await heldLead("다시 읽기 실패 조직");
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "다시 읽지 못한 답장" }, "k-vanish")
      )
    );
    const stored = await owner.step("INTENT_STATE_READ", () =>
      findIntentByKey(db, org.lead.id, "k-vanish")
    );
    vanished.ids.add(stored!.id);
    const modelRuns = agents.of(org.lead.id).length;
    await restart(undefined, { drain: false });
    expect(await recoverySettled(baseUrl(), api, org)).toEqual({
      state: "blocked",
      reason: "inconsistent_record",
      since: expect.any(String),
    });
    await current().drain();
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
  });

  it("blocks a recovery whose wake reason is gone when read back after settling, instead of handing the model the reason read before", async () => {
    const { agents, org, held, api, restart, db, current, baseUrl } =
      await heldLead("사유 다시 읽기 실패 조직");
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "사유를 다시 읽지 못한 답장" }, "k-wake")
      )
    );
    vanished.wakeKinds.add("intent_recovery");
    const modelRuns = agents.of(org.lead.id).length;
    await restart(undefined, { drain: false });
    expect(await recoverySettled(baseUrl(), api, org)).toEqual({
      state: "blocked",
      reason: "inconsistent_record",
      since: expect.any(String),
    });
    await current().drain();
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    answered(
      await api.request(
        "POST",
        `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
        {}
      ),
      200,
      agentDetailSchema
    );
    await current().drain();
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "inconsistent_record",
      since: expect.any(String),
    });
    const types = (await api.events(org.id)).map((e) => e.type);
    expect(types).toContain("agent.recovery_retried");
    expect(types).not.toContain("agent.recovery_resolved");
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
  });

  it("returns the first result to a concurrent retransmission whose file read starts before the first acceptance and ends after the file is gone", async () => {
    const { org, task, held, api } = await heldLead("동시 파일 조직");
    const folder = held.workspace!.cwd;
    await owner.step("INTENT_FILE_WRITE", () =>
      writeFile(path.join(folder, "동시.md"), "# 처음 내용")
    );
    const input = { taskId: task.id, title: "동시 산출물", path: "동시.md" };
    const secondReading = owner.gate();
    const firstSettled = owner.gate();
    let reads = 0;
    // 먼저 읽기에 닿은 호출은 다른 호출이 기존 의도 조회를 지나 파일 읽기에 닿을 때까지 기다린다.
    // 뒤의 호출은 앞의 호출이 정산되고 파일이 사라진 뒤에 읽는다.
    workspaceDoubles.readArtifact = async (real) => {
      const n = ++reads;
      if (n === 1) await secondReading.wait(neverAborted);
      if (n === 2) {
        secondReading.open();
        await firstSettled.wait(neverAborted);
      }
      return real();
    };
    const firstCall = api.sendTool(
      held.access.token,
      "/artifacts",
      input,
      "k-race"
    );
    await owner.wait(secondReading.arrived, "INTENT_READ_HELD", {
      unless: firstCall,
    });
    const secondCall = api.sendTool(
      held.access.token,
      "/artifacts",
      input,
      "k-race"
    );
    await owner.wait(firstSettled.arrived, "INTENT_READ_HELD", {
      unless: secondCall,
    });
    const winner = await owner.within(firstCall, "SERVER_REQUEST");
    answered(winner, 201, orgTools.record_artifact.output);
    await owner.step("INTENT_FILE_REMOVE", () =>
      rm(path.join(folder, "동시.md"))
    );
    firstSettled.open();
    const answers = [winner, await owner.within(secondCall, "SERVER_REQUEST")];
    expect(answers).toEqual([winner, winner]);
    expect(reads).toBe(2);
    const detail = answered(
      await api.request("GET", `/api/organizations/${org.id}/tasks/${task.id}`),
      200,
      taskDetailSchema
    );
    expect(detail.artifacts.map((a) => a.title)).toEqual(["동시 산출물"]);
  });
});

describe("recovery delivery confirmed by the provider's session and counted across restarts", () => {
  it("requeues the recovery wake when the provider fails before the model and leaves no session, so the next run receives the result", async () => {
    const { agents, failBeforeModel, org, held, api, restart } =
      await heldLead("프로바이더 준비 실패 조직");
    const sent = await api.tool(
      held.access.token,
      "/messages",
      { body: "준비 실패 전 답장" },
      "k-provider"
    );
    answered(sent, 201, orgTools.send_message.output);
    const { failed } = failBeforeModel(org.lead.id, 1);
    let next!: RunRequest;
    agents.queue(org.lead.id, (request) => {
      next = request;
      return idle;
    });
    await restart();
    expect(failed).toHaveLength(1);
    const [after, failedRun] = await api.runs(org.id, org.lead.id);
    expect([after!.status, failedRun!.status]).toEqual(["completed", "failed"]);
    expect(next.identity.runId).toBe(after!.id);
    expect(outcomes(recoveries(next.wakeReasons)[0]!.intents)).toEqual([
      ["send_message", "completed"],
    ]);
    expect((await api.agent(org.id, org.lead.id)).recovery).toBeNull();
    expect(
      (await api.agentReplies(org.id, "준비 실패 전 답장")).map((m) => m.body)
    ).toEqual(["준비 실패 전 답장"]);
  });

  it("counts recovery delivery attempts in the database even when every intent is already settled, so failures and restarts cannot reset the limit", async () => {
    const { agents, failBeforeModel, org, held, api, restart, current } =
      await heldLead("전달 한도 조직");
    answered(
      await api.tool(
        held.access.token,
        "/messages",
        { body: "한도 전 답장" },
        "k-delivery"
      ),
      201,
      orgTools.send_message.output
    );
    const { failed, stop } = failBeforeModel(org.lead.id, 100);
    const modelRuns = agents.of(org.lead.id).length;
    await restart();
    expect(failed).toHaveLength(3);
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "retry_exhausted",
      since: expect.any(String),
    });
    await restart();
    expect(failed).toHaveLength(3);
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    stop();
    let next!: RunRequest;
    agents.queue(org.lead.id, (request) => {
      next = request;
      return idle;
    });
    answered(
      await api.request(
        "POST",
        `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
        {}
      ),
      200,
      agentDetailSchema
    );
    await current().drain();
    expect(outcomes(recoveries(next.wakeReasons)[0]!.intents)).toEqual([
      ["send_message", "completed"],
    ]);
    expect((await api.agent(org.id, org.lead.id)).recovery).toBeNull();
  });

  it("blocks a recovery whose settled intents already used up their attempts before earlier restarts", async () => {
    const { agents, org, held, api, restart, db } =
      await heldLead("정산 끝난 한도 조직");
    answered(
      await api.tool(
        held.access.token,
        "/messages",
        { body: "정산 끝난 답장" },
        "k-settled"
      ),
      201,
      orgTools.send_message.output
    );
    await owner.step("INTENT_STATE_WRITE", async () => {
      const intent = await findIntentByKey(db, org.lead.id, "k-settled");
      await setIntentSettleAttempts(db, intent!.id, 3);
    });
    const modelRuns = agents.of(org.lead.id).length;
    await restart();
    expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    expect((await api.agent(org.id, org.lead.id)).recovery).toEqual({
      state: "blocked",
      reason: "retry_exhausted",
      since: expect.any(String),
    });
  });

  it("returns the first result to a same-key retransmission whose stage check runs after the first call settled and the stage closed the tool", async () => {
    const { org, held, api, db } = await heldLead("단계 경합 조직");
    const assigneeAgentId = org.workers[0]!.id;
    const body = { title: "경합 작업", assigneeAgentId };
    const stored = draft("create_task", body, "k-stage-race");
    const result = {
      id: "00000000-0000-4000-8000-000000000000",
      organizationId: org.id,
      title: "경합 작업",
      description: "",
      status: "open",
      assigneeAgentId,
      parentTaskId: null,
      researchNodeId: null,
      createdByAgentId: org.lead.id,
      createdByRunId: held.identity.runId,
      startedAt: null,
      report: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const eventsBefore = (await api.events(org.id)).length;
    const locked = owner.signal();
    const permit = owner.gate();
    const rollback = new AbortController();
    // 재전송의 기존 의도 조회는 지났고 단계 검사는 실행 시도 행 잠금을 기다리는 동안, 앞선 호출의 정산과 단계 변경이 commit된다.
    const holding = owner.acquire(
      () =>
        whileHoldingRun(db, held.identity.runId, async (tx) => {
          locked.fire();
          await permit.wait(rollback.signal);
          await insertCompletedIntent(tx, {
            organizationId: org.id,
            agentId: org.lead.id,
            runId: held.identity.runId,
            key: "k-stage-race",
            tool: "create_task",
            request: stored.request,
            digest: stored.digest,
            result,
          });
          await setOrganizationStage(tx, org.id, "result_review");
        }),
      "ends by itself",
      "the run row lock transaction"
    );
    await owner.wait(locked.arrived, "INTENT_LOCK_HELD", {
      unless: holding,
    });
    const retransmission: HeldCall = api.sendTool(
      held.access.token,
      "/tasks",
      body,
      "k-stage-race"
    );
    let observation: { failure: unknown } | undefined;
    try {
      await lockWaiting(owner, "INTENT_LOCK_WAITERS", db, { count: 1 });
    } catch (failure) {
      observation = { failure };
    }
    if (observation !== undefined) {
      const waitFailure = observation.failure;
      rollback.abort(waitFailure);
      // 관찰 오류, 되돌린 transaction의 실제 끝(되돌린 이유와 다르면 그 거절), 잠금 뒤로 밀린 요청의 결과를 모두 모은다.
      await attemptAll(
        [
          () => {
            throw waitFailure;
          },
          async () => {
            // 받은 거절은 거절 이유 그 자체다.
            const reason = await owner.rejection(
              holding,
              "INTENT_LOCK_TRANSACTION"
            );
            if (reason !== waitFailure) throw reason;
          },
          async () => {
            const answer = await owner.within(retransmission, "SERVER_REQUEST");
            throw new Error(
              `the retransmission answered ${JSON.stringify(answer)}`
            );
          },
        ],
        "the retransmission did not wait on the run's row lock"
      );
      return;
    }
    permit.open();
    await owner.within(holding, "INTENT_LOCK_TRANSACTION");
    expect(await owner.within(retransmission, "SERVER_REQUEST")).toEqual({
      status: 201,
      body: result,
    });
    expect(
      (await api.events(org.id)).slice(eventsBefore).map((e) => e.type)
    ).toEqual([]);
  });
});

describe("file artifact preparation outside the locks and its settlement through the shared write path", () => {
  /** 조직 폴더에 파일을 쓰고 그 경로를 가리키는 산출물 입력을 만든다. */
  const fileOf = async (
    held: RunRequest,
    taskId: string,
    name: string,
    content: string
  ) => {
    await owner.step("INTENT_FILE_WRITE", () =>
      writeFile(path.join(held.workspace!.cwd, name), content)
    );
    return { taskId, title: name, path: name };
  };
  const artifactsOf = async (
    api: ReturnType<typeof http>,
    orgId: string,
    taskId: string
  ) =>
    answered(
      await api.request("GET", `/api/organizations/${orgId}/tasks/${taskId}`),
      200,
      taskDetailSchema
    ).artifacts;

  /**
   * 조직 폴더 reader 대역(앞서 건 대역을 바꾼다). 읽은 경로를 `reads`에 남긴다. 앞의 `held`개 읽기는 모두 들어오면 `arrived`로 알리고
   * `release`까지 기다린 뒤 `finish`대로 끝낸다(실제 읽기를 넘겨받음). 나머지 읽기는 실제로 읽는다.
   */
  const holdReads = (
    finish: (
      read: () => Promise<ArtifactFileRead>
    ) => Promise<ArtifactFileRead> = (read) => read(),
    held = 1
  ) => {
    const reads: string[] = [];
    const gates = Array.from({ length: held }, () => owner.gate());
    workspaceDoubles.readArtifact = async (
      real,
      _organizationId,
      requested
    ) => {
      reads.push(requested);
      const gate = gates[reads.length - 1];
      if (!gate) return real();
      await gate.wait(neverAborted);
      return finish(real);
    };
    return {
      reads,
      /** 붙잡힌 읽기가 모두 닿기를 기다린다. 읽기마다 그 읽기에 닿을 호출(소유자의 획득)이 먼저 끝나면 그 끝으로 실패한다. */
      arrived: (...calls: HeldCall[]) =>
        allOwned(
          gates.map((gate, at) =>
            owner.wait(gate.arrived, "INTENT_READ_HELD", {
              unless: calls[at] ?? calls[0]!,
            })
          )
        ),
      release: () => {
        for (const gate of gates) gate.open();
      },
    };
  };
  const countReads = () => holdReads(undefined, 0).reads;
  const invalidToken = {
    status: 401,
    body: { error: { code: "invalid_token" } },
  };
  const interrupt = (
    api: ReturnType<typeof http>,
    orgId: string,
    agentId: string
  ) =>
    api.request(
      "POST",
      `/api/organizations/${orgId}/agents/${agentId}/interrupt`,
      {}
    );
  const controlRequest = (
    api: ReturnType<typeof http>,
    orgId: string,
    agentId: string,
    control: "interrupt" | "pause" | "stop"
  ) => {
    switch (control) {
      case "interrupt":
        return interrupt(api, orgId, agentId);
      case "pause":
      case "stop":
        return api.request(
          "POST",
          `/api/organizations/${orgId}/${control}`,
          {}
        );
    }
  };
  /** 산출물 기록이 남긴 Event: 기록, 그 도구의 거절, 그 도구를 적은 활동(제어면의 도구 기록과 런타임의 도구 사용). */
  const artifactEffects = async (
    api: ReturnType<typeof http>,
    orgId: string
  ) => {
    const events = await api.events(orgId);
    const effects: typeof events = [];
    for (const e of events) {
      if (e.organizationId !== orgId) continue;
      switch (e.type) {
        case "artifact.recorded":
          effects.push(e);
          continue;
        case "tool.refused":
          if (e.payload.tool === "record_artifact") effects.push(e);
          continue;
        case "run.activity": {
          const { activity } = e.payload.activity;
          switch (activity.type) {
            case "progress":
              continue;
            case "tool_use":
            case "org_tool":
              if (activity.tool === "record_artifact") effects.push(e);
              continue;
          }
          continue;
        }
        default:
          continue;
      }
    }
    return effects;
  };

  it("refuses a new file artifact for another organization's task or a missing task before reading the file, and checks the task again when settling", async () => {
    const { org, held, api, db, other, root } = await heldLead(
      "작업 소속 조직",
      { otherOrganization: true }
    );
    const reads = countReads();
    const notFound = { status: 404, body: { error: { code: "not_found" } } };
    for (const taskId of [
      other!.task.id,
      "00000000-0000-4000-8000-000000000000",
    ]) {
      const input = await fileOf(held, taskId, "소속.md", "# 소속 확인");
      expect(
        await api.tool(held.access.token, "/artifacts", input, `k-${taskId}`)
      ).toEqual(notFound);
      expect(
        await owner.step("INTENT_STATE_READ", () =>
          findIntentByKey(db, org.lead.id, `k-${taskId}`)
        )
      ).toBe(undefined);
    }
    expect(reads).toEqual([]);
    const workspaces = new Workspaces(root, db);
    const input = await fileOf(held, other!.task.id, "소속.md", "# 소속 확인");
    const source = await owner.within(
      acquireTreeCall(
        owner,
        () => workspaces.readArtifact(org.id, "소속.md"),
        "the read of 소속.md"
      ),
      "SERVER_TREE_CALL"
    );
    await owner.step("INTENT_STATE_WRITE", () =>
      acceptIntent(
        db,
        { id: held.identity.runId },
        draft("record_artifact", input, "k-settle-owner", source)
      )
    );
    expect(
      await api.tool(held.access.token, "/artifacts", input, "k-settle-owner")
    ).toEqual(notFound);
    expect(
      await owner.step("INTENT_STATE_READ", () =>
        intentStatusOf(db, org.lead.id, "k-settle-owner")
      )
    ).toBe("refused");
    expect(await artifactsOf(api, other!.org.id, other!.task.id)).toEqual([]);
    expect((await api.events(other!.org.id)).map((e) => e.type)).not.toContain(
      "artifact.recorded"
    );
  });

  it.each([
    ["a general exception", false],
    ["a refusal value", false],
    ["an organization folder identity error", true],
  ] as const)(
    "converges a same-key call whose file read ends with %s after another call succeeded on the first result, unless it is an identity error",
    async (ending, blocked) => {
      const { org, task, held, api, db } = await heldLead("같은 키 경쟁 조직");
      const input = await fileOf(held, task.id, "경쟁.md", "# 승자 내용");
      const reader = holdReads(async () => {
        switch (ending) {
          case "a general exception":
            throw new Error("reader crashed");
          case "a refusal value":
            return { ok: false, refusal: "file_not_found" };
          case "an organization folder identity error":
            throw new WorkspaceIdentityError({
              code: "MARK_MISMATCH",
              file: "workspace-identity.json",
            });
        }
      });
      const loser = api.sendTool(
        held.access.token,
        "/artifacts",
        input,
        "k-race"
      );
      await reader.arrived(loser);
      const winner = await api.tool(
        held.access.token,
        "/artifacts",
        input,
        "k-race"
      );
      const recorded = answered(winner, 201, orgTools.record_artifact.output);
      reader.release();
      expect(await owner.within(loser, "SERVER_REQUEST")).toEqual(
        blocked
          ? { status: 500, body: { error: { code: "internal" } } }
          : winner
      );
      expect(
        await owner.step("INTENT_STATE_READ", () =>
          findIntentByKey(db, org.lead.id, "k-race")
        )
      ).toMatchObject({
        status: "completed",
        result: winner.body,
      });
      const artifacts = await artifactsOf(api, org.id, task.id);
      expect(artifacts.map((a) => a.id)).toEqual([recorded.id]);
      expect(recorded.content).toBe("# 승자 내용");
      expect(
        (await artifactEffects(api, org.id)).map((e) => e.type).sort()
      ).toEqual(["artifact.recorded", "run.activity"]);
    }
  );

  it("keeps the original error without accepting anything when no other call won, never borrows another key's or input's result, and refuses a cancelled run", async () => {
    const { org, task, held, api, db } = await heldLead("경쟁 거부 조직");
    const token = held.access.token;
    const input = await fileOf(held, task.id, "거부.md", "# 내용");
    const crash = async (): Promise<ArtifactFileRead> => {
      throw new Error("reader crashed");
    };
    const internal = { status: 500, body: { error: { code: "internal" } } };
    let reader = holdReads(crash);
    const alone = api.sendTool(token, "/artifacts", input, "k-alone");
    await reader.arrived(alone);
    reader.release();
    expect(await owner.within(alone, "SERVER_REQUEST")).toEqual(internal);
    expect(
      await owner.step("INTENT_STATE_READ", () =>
        findIntentByKey(db, org.lead.id, "k-alone")
      )
    ).toBe(undefined);
    reader = holdReads(crash);
    const otherKey = api.sendTool(token, "/artifacts", input, "k-mine");
    await reader.arrived(otherKey);
    const theirs = await api.tool(token, "/artifacts", input, "k-theirs");
    answered(theirs, 201, orgTools.record_artifact.output);
    reader.release();
    expect(await owner.within(otherKey, "SERVER_REQUEST")).toEqual(internal);
    expect(
      await owner.step("INTENT_STATE_READ", () =>
        findIntentByKey(db, org.lead.id, "k-mine")
      )
    ).toBe(undefined);
    reader = holdReads(crash);
    const otherInput = api.sendTool(
      token,
      "/artifacts",
      { ...input, title: "다른 입력" },
      "k-input"
    );
    await reader.arrived(otherInput);
    answered(
      await api.tool(token, "/artifacts", input, "k-input"),
      201,
      orgTools.record_artifact.output
    );
    reader.release();
    expect(await owner.within(otherInput, "SERVER_REQUEST")).toEqual({
      status: 409,
      body: { error: { code: "idempotency_conflict" } },
    });
    // 입력이 달라도 충돌보다 실행 신원이 먼저다.
    reader = holdReads(crash, 2);
    const cancelled = api.sendTool(token, "/artifacts", input, "k-cancelled");
    const cancelledOther = api.sendTool(
      token,
      "/artifacts",
      { ...input, title: "다른 입력" },
      "k-cancelled"
    );
    await reader.arrived(cancelled, cancelledOther);
    answered(
      await api.tool(token, "/artifacts", input, "k-cancelled"),
      201,
      orgTools.record_artifact.output
    );
    answered(await interrupt(api, org.id, org.lead.id), 200, agentDetailSchema);
    reader.release();
    // 두 답을 모두 받은 뒤 한 번에 견준다: 앞의 답이 틀려도 뒤의 답이 함께 보인다.
    // 두 답의 상한을 함께 시작해 함께 받는다.
    const answers = await allOwned([
      owner.within(cancelled, "SERVER_REQUEST"),
      owner.within(cancelledOther, "SERVER_REQUEST"),
    ]);
    expect(answers).toEqual([invalidToken, invalidToken]);
    expect(
      (await artifactsOf(api, org.id, task.id)).map((a) => a.title)
    ).toEqual(["거부.md", "거부.md", "거부.md"]);
  });

  it.each(["pause", "stop", "interrupt", "run end"] as const)(
    "completes %s while a file read is held and leaves no artifact effect after the read ends",
    async (control) => {
      const { org, task, held, gate, api, db, t } =
        await heldLead("제어 우선 조직");
      const input = await fileOf(held, task.id, "느린.md", "# 느린 읽기");
      const reader = holdReads();
      const call = api.sendTool(
        held.access.token,
        "/artifacts",
        input,
        "k-slow"
      );
      await reader.arrived(call);
      // 읽기가 멈춰 있는 동안 제어가 끝난다(DB 잠금을 쥔 채 읽지 않는다).
      switch (control) {
        case "run end": {
          const stream = await t.subscribe({
            kind: "organization",
            organizationId: org.id,
          });
          gate.open();
          const finished = await (async () => {
            for (;;) {
              const event = await stream.next();
              if (event.type !== "run.finished") continue;
              if (event.payload.runId === held.identity.runId) return event;
            }
          })();
          expect(finished.payload.stopReason).toBe("completed");
          expect((await api.run(org.id, held.identity.runId)).status).toBe(
            "completed"
          );
          await owner.end(stream);
          break;
        }
        case "interrupt":
        case "pause":
        case "stop": {
          const done = await controlRequest(api, org.id, org.lead.id, control);
          switch (control) {
            case "interrupt":
              answered(done, 200, agentDetailSchema);
              break;
            case "pause":
            case "stop":
              answered(done, 200, organizationSchema);
              break;
          }
          break;
        }
      }
      reader.release();
      expect(await owner.within(call, "SERVER_REQUEST")).toEqual(invalidToken);
      expect(
        await owner.step("INTENT_STATE_READ", () =>
          findIntentByKey(db, org.lead.id, "k-slow")
        )
      ).toBe(undefined);
      expect(await artifactsOf(api, org.id, task.id)).toEqual([]);
      expect(await artifactEffects(api, org.id)).toEqual([]);
    }
  );

  it("rolls back the artifact, its bytes, the first result and both events when settlement fails in the database, and settles the kept intent once from the fixed bytes after a restart", async () => {
    const { agents, org, task, held, api, restart, db } =
      await heldLead("정산 실패 조직");
    const input = await fileOf(held, task.id, "실패.md", "# 수락 때 내용");
    // 넣은 DB 장애는 이 시험의 DB 안에 있어 DB와 함께 지워진다.
    const fault = await owner.step("INTENT_STATE_WRITE", () =>
      failArtifactRecord(db)
    );
    expect(
      await api.tool(held.access.token, "/artifacts", input, "k-fail")
    ).toEqual({ status: 500, body: { error: { code: "internal" } } });
    expect(await owner.step("INTENT_STATE_READ", () => fault.failed())).toBe(1);
    await owner.step("INTENT_STATE_WRITE", () => fault.remove());
    expect(
      await owner.step("INTENT_STATE_READ", () =>
        findIntentByKey(db, org.lead.id, "k-fail")
      )
    ).toMatchObject({
      status: "accepted",
      result: null,
      source: { ok: true, snapshot: { content: "# 수락 때 내용" } },
    });
    expect(await artifactsOf(api, org.id, task.id)).toEqual([]);
    expect(await artifactEffects(api, org.id)).toEqual([]);
    await owner.step("INTENT_FILE_WRITE", () =>
      writeFile(path.join(held.workspace!.cwd, "실패.md"), "# 바뀐 내용")
    );
    const reads = countReads();
    agents.queue(org.lead.id, idle);
    await restart(() => rm(path.join(held.workspace!.cwd, "실패.md")));
    agents.queue(org.lead.id, idle);
    await restart();
    expect(reads).toEqual([]);
    const artifacts = await artifactsOf(api, org.id, task.id);
    expect(artifacts).toHaveLength(1);
    expect(
      answered(
        await api.request(
          "GET",
          `/api/organizations/${org.id}/artifacts/${artifacts[0]!.id}`
        ),
        200,
        artifactSchema
      ).content
    ).toBe("# 수락 때 내용");
    expect(
      await owner.step("INTENT_STATE_READ", () =>
        intentStatusOf(db, org.lead.id, "k-fail")
      )
    ).toBe("completed");
    expect(
      (await artifactEffects(api, org.id)).map((e) => e.type).sort()
    ).toEqual(["artifact.recorded", "run.activity"]);
  });
});
