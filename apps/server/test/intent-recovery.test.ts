import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  agentDetailSchema,
  artifactSchema,
  eventListSchema,
  runDetailSchema,
  runSummaryListSchema,
  taskDetailSchema,
  taskListSchema,
  conversationPageSchema,
  type ArtifactFileRead,
  type RecoveredIntent,
  type RunRequest,
  type WakeReason,
  attemptAll,
} from "@babojubot/contracts";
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
  lockWaiters,
  setIntentRequest,
  setOrganizationStage,
  whileHoldingRun,
  setIntentSettleAttempts,
  setIntentSource,
} from "@babojubot/db/testing";
import { drivenTestFolders, testFolders } from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Workspaces, WorkspaceIdentityError } from "../src/workspace.ts";
import {
  calls,
  idle,
  researchingSteps,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import {
  acquireServer,
  acquireTreeCall,
  eventuallyMs,
  ownedSpy,
  serveTest,
  servedReleaseMs,
  neverAborted,
  pinnedReadMs,
  serverCalls,
  serverStartMs,
  serverStopMs,
  serverTestMs,
  workspaceFolderMs,
  type OwnedServer,
} from "./support.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";

/** 이 파일의 시험 자원(작업 폴더·시험 서버·다시 띄운 서버·gate·붙잡힌 요청·엿보기) 소유자. */
const owner = testFolders();

/**
 * 이 파일의 시험 러너 시한(보고 없이 끊는 시한): 시험 서버 하나(`serverTestMs`, 본문과 본문이 부르는 도움의 서버 작업 `steps`개 포함)와
 * 서버를 끄고 다시 띄우기 `restarts`번(`heldLead`의 `restart`: 끄기, 시작, `restartSteps`)의 보고하는 시한 합.
 */
const intentTestMs = (restarts: number, steps: number) =>
  serverTestMs(steps) +
  restarts * (serverStopMs + serverStartMs + restartSteps * eventuallyMs);

type ServerOwner = ReturnType<typeof testFolders>;
/** 붙잡힌 읽기에 닿을 호출: 소유자의 획득. */
type HeldCall = Parameters<ReturnType<ServerOwner["gate"]>["arrived"]>[2];

// #150 실행 의도 복구. 모든 조직 쓰기 도구 호출은 효과보다 먼저 실행 의도(도구·입력·원본 자료)로 남고, 효과와 최초 결과는 함께 정산된다.
// 서버가 멈추면 다음 실행 시도가 모델을 부르기 전에 남은 의도를 정산하고 그 결과를 깨우기 사유로 받는다. 정산이 막히면 에이전트는
// 사용자가 복구 재시도를 고를 때까지 진행하지 않는다. 실제 모델은 없고, 서버 정지는 같은 프로세스의 정상 종료(`stopServer`)로 만든다.
// 중단 지점은 진행 중 실행 시도의 토큰으로 직접 부른 도구 호출(효과 commit 뒤)과, 같은 입력 표기로 수락만 한 의도(효과 commit 전)로 고정한다.

/**
 * 정산 뒤 다시 읽을 때 없는 것으로 보일 실행 의도 ID와 깨우기 사유 종류. 의도 기록을 지우는 경로가 없고 깨우기 사유가 빠지는 실행
 * 종료는 취소로 모델 전에 끝나, 기록이 맞지 않는 순간을 이 표식으로 만든다. 그 밖의 의도·사유는 그대로 읽는다.
 */
const vanished = vi.hoisted(() => ({
  ids: new Set<string>(),
  /** 정산 뒤 실행 시도의 깨우기 사유를 다시 읽을 때 빠질 사유 종류. */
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

/**
 * 시험이 직접 하는 조직 폴더 파일 읽기(고정할 원본 자료). 안에서 읽는 프로세스 트리를 돌리므로 파일 소유자가 얻고(`acquireTreeCall`) 같은
 * 이름의 상한으로 기다린다.
 */
const ownedRead = (
  workspaces: Workspaces,
  organizationId: string,
  requested: string
) =>
  owner.within(
    acquireTreeCall(
      owner,
      () => workspaces.readArtifact(organizationId, requested),
      `the read of ${requested}`,
      pinnedReadMs
    ),
    pinnedReadMs,
    `the read of ${requested} did not end`
  );

/** 시험이 바꾼 대역 상태(사라진 의도·깨우기, 조직 폴더 대역). 정리의 첫 동기 단계에서 비운다(서버를 끄기 전, 지금까지와 같은 차례). */
const resetDoubles = () => {
  vanished.ids.clear();
  vanished.wakeKinds.clear();
  workspaceDoubles.forRun = undefined;
  workspaceDoubles.readArtifact = undefined;
};
beforeEach(() => {
  owner.atClose(resetDoubles);
});

/**
 * 이 파일의 조회·도구 도움. HTTP 요청은 공용 시험 서버 요청(`serverCalls`)이다: 일반 요청은 소유한 서버 작업 하나(상한 `eventuallyMs`),
 * 붙잡는 도구 호출(`sendTool`)은 실제 요청의 획득을 돌려주고 부른 쪽이 소유자의 `within`으로 기다린다. `base`는 지금 서버 주소다.
 * 요청은 그 서버를 얻은 소유자(`by`)가 얻는다: 서버보다 늦게 얻은 요청의 끝을 그 소유자의 정리가 서버를 끄기 전에 확인한다.
 */
const http = (base: () => string, by: ServerOwner = owner) => {
  const { request, send } = serverCalls(by, base);
  /** 그 실행 시도의 토큰과 키로 조직 도구를 부르는 요청(경로·본문·header). */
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
  const get = async (route: string) => (await request("GET", route)).body;
  return {
    request,
    /** 그 실행 시도의 토큰으로 조직 도구를 부른다. 키를 주면 같은 호출 키 header로 보낸다. */
    tool: (token: string, route: string, body: unknown, key?: string) =>
      request(...toolRequest(token, route, body, key)),
    /** 붙잡는 도구 호출: 실제 요청의 획득을 돌려준다(부른 쪽이 소유자의 `within`으로 기다린다). */
    sendTool: (token: string, route: string, body: unknown, key?: string) =>
      send(...toolRequest(token, route, body, key)),
    events: async (orgId: string) =>
      eventListSchema.parse(await get(`/api/organizations/${orgId}/events`)),
    runs: async (orgId: string, agentId: string) =>
      runSummaryListSchema.parse(
        await get(`/api/organizations/${orgId}/runs?agentId=${agentId}`)
      ),
    run: async (orgId: string, runId: string) =>
      runDetailSchema.parse(
        await get(`/api/organizations/${orgId}/runs/${runId}`)
      ),
    agent: async (orgId: string, agentId: string) =>
      agentDetailSchema.parse(
        await get(`/api/organizations/${orgId}/agents/${agentId}`)
      ),
    /** 이 시험이 보낸 답장(본문이 주어진 것)만. 조직을 준비하며 Lead가 남긴 답장은 뺀다. */
    agentReplies: async (orgId: string, ...bodies: string[]) =>
      conversationPageSchema
        .parse(await get(`/api/organizations/${orgId}/messages`))
        .messages.filter(
          (m) =>
            m.author === "agent" && (!bodies.length || bodies.includes(m.body))
        ),
    tasks: async (orgId: string) =>
      taskListSchema.parse(await get(`/api/organizations/${orgId}/tasks`)),
    say: async (orgId: string, body: string) =>
      expect(
        (
          await request("POST", `/api/organizations/${orgId}/messages`, {
            body,
          })
        ).status
      ).toBe(201),
  };
};

/** 실행 의도가 고정하는 입력 표기(경로 변수와 본문)와 그 digest. 도구 경로가 쓰는 것과 같다. */
const draft = (
  tool: "send_message" | "record_artifact" | "create_task",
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

/** `heldLead`의 `withTask`가 차례로 기다리는 서버 작업 수: `researching`, 작업 만들기 메시지(`say`), `drain`. */
const withTaskSteps = researchingSteps + 2;
/** `heldLead`가 차례로 기다리는 서버 작업 수(서버 띄우기 밖): `withTask`, 멈출 실행 메시지, 멈춤 도착(`gate.arrived`), 작업 조회. */
const heldLeadSteps = withTaskSteps + 3;
/** `heldLead`의 `otherOrganization` 옵션이 더 기다리는 서버 작업 수: 다른 조직의 `withTask`와 그 작업 조회(`tasksOf`). */
const otherOrganizationSteps = withTaskSteps + 1;
/**
 * `heldLead`의 `restart` 하나가 끄기·시작 밖에서 기다리는 서버 작업 수: 대기 깨우기의 `drain`(`drain: false`면 없지만 넉넉하게 센다).
 * `between` 안의 작업은 부른 시험이 센다.
 */
const restartSteps = 1;

/**
 * 연구 진행 중인 조직과, Lead가 실행 시도 안에서 멈춘 상태. 멈춘 실행 시도의 요청(토큰 포함)을 돌려준다.
 * `restart`는 서버를 멈추고 같은 DB·폴더로 다시 띄운 뒤 대기 깨우기를 모두 처리한다.
 */
async function heldLead(
  name: string,
  {
    otherOrganization = false,
    by = owner,
  }: { otherOrganization?: boolean; by?: ServerOwner } = {}
) {
  const root = await by.within(
    by.make("intent-recovery-"),
    workspaceFolderMs,
    "the workspace folder was not made"
  );
  const agents = scriptedAgents();
  const t = await serveTest(by, { runtime: agents.runtime, dataDir: root });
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
  await gate.arrived(eventuallyMs, "the held run did not reach its hold");
  let restarted: OwnedServer | undefined;
  const api = http(() => restarted?.url ?? t.baseUrl, by);
  const task = (await api.tasks(org.id))[0]!;
  const restart = async (
    between?: () => Promise<void>,
    { drain = true }: { drain?: boolean } = {}
  ) => {
    if (restarted) await by.end(restarted);
    else await t.stopServer();
    await between?.();
    const server = await by.within(
      acquireServer(
        by,
        { db: t.db, runtime: agents.runtime, dataDir: root },
        { what: "the restarted server" }
      ),
      serverStartMs,
      "the restarted server did not start"
    );
    restarted = server;
    if (drain) await server.drain();
  };
  return {
    agents,
    org,
    task,
    held,
    gate,
    api,
    restart,
    root,
    /** 지금 서버(다시 띄웠으면 그 서버). */
    current: (): Pick<OwnedServer, "drain" | "tickHeartbeats"> =>
      restarted ?? t,
    other: other && { org: other, task: otherTask! },
    db: t.db as Database,
  };
}

/**
 * `heldOtherOrganization`이 차례로 기다리는 서버 작업 수: 조직 만들기, `drain`, 메시지, 멈춤 도착, 도구 호출, `drain`, 답장 조회.
 */
const heldOtherOrganizationSteps = 7;
/** 같은 서버에 조직을 하나 더 만들어 그 Lead가 같은 키 문자열로 답장한다. */
async function heldOtherOrganization(
  api: ReturnType<typeof http>,
  agents: ReturnType<typeof scriptedAgents>,
  current: () => Pick<OwnedServer, "drain">
) {
  const created = (
    await api.request("POST", "/api/organizations", {
      name: "다른 조직",
      goal: "다른 목표",
      completionCriteria: "다른 기준",
    })
  ).body as { id: string; agents: { id: string; role: string }[] };
  const lead = created.agents.find((a) => a.role === "lead")!;
  await current().drain();
  const gate = owner.gate();
  let held!: RunRequest;
  agents.queue(lead.id, (request) => {
    held = request;
    return { steps: [{ do: "hold", until: gate.wait }] };
  });
  await api.say(created.id, "답장해 줘");
  await gate.arrived(
    eventuallyMs,
    "the other organization's run did not reach its hold"
  );
  const reply = await api.tool(
    held.access.token,
    "/messages",
    { body: "다른 조직 답장" },
    "k-shared"
  );
  expect(reply.status).toBe(201);
  gate.open();
  await current().drain();
  return {
    replies: (await api.agentReplies(created.id))
      .map((m) => m.body)
      .filter((b) => b === "다른 조직 답장"),
  };
}

describe("execution intent recovery across a server restart (#150)", () => {
  it(
    "returns the first result of a write committed before the response was lost, both to the next run before the model and to a retransmission with a new token",
    async () => {
      const { agents, org, held, api, restart, current } =
        await heldLead("응답 유실 조직");
      const token = held.access.token;
      const first = await api.tool(
        token,
        "/messages",
        { body: "보낸 답장" },
        "k-c"
      );
      expect(first.status).toBe(201);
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
      // 모델이 받은 첫 요청에 멈춘 실행 시도의 쓰기가 최초 결과와 함께 있다.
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
      // 다시 대기한 사용자 메시지도 함께 받는다.
      expect(next.wakeReasons.map((r) => r.kind).sort()).toEqual([
        "intent_recovery",
        "owner_message",
      ]);
      expect(
        (await api.agentReplies(org.id, "보낸 답장")).map((m) => m.body)
      ).toEqual(["보낸 답장"]);
      // 옛 토큰은 거부되고, 같은 의도를 새 실행 시도의 토큰으로 다시 보내면 최초 결과만 돌아온다(그 실행 시도는 끝났으므로 다시 멈춰 확인한다).
      expect(
        (await api.tool(token, "/messages", { body: "보낸 답장" }, "k-c"))
          .status
      ).toBe(401);
      expect(nextToken).not.toBe(token);
      const gate = owner.gate();
      let third!: RunRequest;
      agents.queue(org.lead.id, (request) => {
        third = request;
        return { steps: [{ do: "hold", until: gate.wait }] };
      });
      await api.say(org.id, "다시 확인");
      await gate.arrived(
        eventuallyMs,
        "the retransmission run did not reach its hold"
      );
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
      // 돌려받은 호출은 메시지 Event를 새로 남기지 않았다.
      const agentMessages = (events: Awaited<ReturnType<typeof api.events>>) =>
        events.filter(
          (e) => e.type === "message.created" && e.payload.author === "agent"
        ).length;
      expect(agentMessages(await api.events(org.id))).toBe(messagesBefore);
    },
    intentTestMs(1, heldLeadSteps + 11)
  );

  it(
    "performs an accepted write that had no effect yet exactly once before the model runs, even when the recovering run is interrupted again",
    async () => {
      const { agents, org, held, api, restart, db } =
        await heldLead("효과 전 조직");
      const accepted = await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "복구로 보낼 답장" }, "k-b")
      );
      expect(accepted.kind).toBe("accepted");
      // 첫 복구 실행 시도는 정산 뒤 모델 안에서 멈추고, 서버가 다시 멈춘다.
      const gate = owner.gate();
      let second!: RunRequest;
      agents.queue(org.lead.id, (request) => {
        second = request;
        return { steps: [{ do: "hold", until: gate.wait }] };
      });
      await restart(undefined, { drain: false });
      await gate.arrived(
        eventuallyMs,
        "the recovering run did not reach its hold"
      );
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
      // 다시 대기한 복구 깨우기를 다음 실행 시도가 한 번 받고, 효과는 여전히 하나다.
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
    },
    intentTestMs(2, heldLeadSteps + 5)
  );

  it(
    "registers the bytes fixed at acceptance even after the file changes or disappears, and blocks instead of reading a new file when the fixed source is gone",
    async () => {
      const { agents, org, task, held, api, restart, db, root, current } =
        await heldLead("파일 원본 조직");
      const workspaces = new Workspaces(root, db);
      const folder = held.workspace!.cwd;
      await writeFile(path.join(folder, "보고서.md"), "# 수락 때 원문");
      const input = { taskId: task.id, title: "보고서", path: "보고서.md" };
      const source = await ownedRead(workspaces, org.id, "보고서.md");
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("record_artifact", input, "k-file", source)
      );
      // 고정한 원본이 없는 의도(기록 모순으로 원본 자료가 사라짐)도 하나 둔다.
      const lost = await acceptIntent(
        db,
        { id: held.identity.runId },
        draft(
          "record_artifact",
          { ...input, title: "원본 잃음" },
          "k-lost",
          source
        )
      );
      if (lost.kind !== "accepted") throw new Error("not accepted");
      await setIntentSource(db, lost.intent.id, null);
      await writeFile(path.join(folder, "보고서.md"), "# 바뀐 내용");
      const modelRuns = agents.of(org.lead.id).length;
      await restart();
      // 정산이 막혀 모델은 부르지 않았고, 에이전트는 막혔으며 실행 시도는 실패로 끝나 받은 깨우기를 되돌렸다.
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
      expect((await api.agent(org.id, org.lead.id)).recovery).toMatchObject({
        state: "blocked",
        reason: "missing_source",
      });
      const [blockedRun] = await api.runs(org.id, org.lead.id);
      expect(blockedRun).toMatchObject({ status: "failed" });
      const types = (await api.events(org.id)).map((e) => e.type);
      expect(types).toContain("agent.recovery_blocked");
      // 앞의 의도는 수락 때 바이트로 이미 정산됐다(효과는 하나).
      const taskArtifacts = async () =>
        taskDetailSchema.parse(
          (
            await api.request(
              "GET",
              `/api/organizations/${org.id}/tasks/${task.id}`
            )
          ).body
        ).artifacts;
      const artifacts = async () => (await taskArtifacts()).map((a) => a.title);
      expect(await artifacts()).toEqual(["보고서"]);

      // 새 메시지·heartbeat·서버 재시작은 막힘을 풀지 않는다.
      await api.say(org.id, "막힌 동안 보낸 말");
      await current().tickHeartbeats();
      await current().drain();
      await restart();
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
      expect((await api.agent(org.id, org.lead.id)).recovery?.state).toBe(
        "blocked"
      );
      // 사용자가 복구 재시도를 골라도 원본이 없으면 다시 막힌다.
      const retry = async () =>
        api.request(
          "POST",
          `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
          {}
        );
      expect((await retry()).status).toBe(200);
      await current().drain();
      expect((await api.agent(org.id, org.lead.id)).recovery?.state).toBe(
        "blocked"
      );
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
      // 원본 자료를 되찾은 뒤 다시 시도하면 정산이 끝나고 그때서야 모델이 깨우기를 모두 받는다.
      await setIntentSource(db, lost.intent.id, source);
      expect((await retry()).status).toBe(200);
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
        const artifact = artifactSchema.parse(
          (
            await api.request(
              "GET",
              `/api/organizations/${org.id}/artifacts/${summary.id}`
            )
          ).body
        );
        expect(artifact.content).toBe("# 수락 때 원문");
      }
      expect((await api.events(org.id)).map((e) => e.type)).toEqual(
        expect.arrayContaining([
          "agent.recovery_retried",
          "agent.recovery_resolved",
        ])
      );
    },
    intentTestMs(2, heldLeadSteps + 19) + pinnedReadMs
  );

  it(
    "keeps counting settlement attempts across restarts, and only the owner's retry, not reading or archiving the Inbox item, lets it settle again",
    async () => {
      const { agents, org, held, api, restart, db, current } =
        await heldLead("재시도 한도 조직");
      const accepted = await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "한도 뒤 답장" }, "k-limit")
      );
      if (accepted.kind !== "accepted") throw new Error("not accepted");
      // 앞선 재시작들에서 이미 한도만큼 정산을 시작했다가 멈춘 기록.
      await setIntentSettleAttempts(db, accepted.intent.id, 3);
      const modelRuns = agents.of(org.lead.id).length;
      await restart();
      expect((await api.agent(org.id, org.lead.id)).recovery).toMatchObject({
        state: "blocked",
        reason: "retry_exhausted",
      });
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
      expect(await api.agentReplies(org.id, "한도 뒤 답장")).toEqual([]);
      // 막혀 실패한 실행 시도의 Inbox 항목을 읽고 보관해도, 서버를 다시 시작해도 풀리지 않는다.
      const [blockedRun] = await api.runs(org.id, org.lead.id);
      for (const change of [{ read: true }, { archived: true }])
        expect(
          (
            await api.request(
              "PUT",
              `/api/organizations/${org.id}/inbox/run_failure/${blockedRun!.id}`,
              change
            )
          ).status
        ).toBe(200);
      await restart();
      expect((await api.agent(org.id, org.lead.id)).recovery?.state).toBe(
        "blocked"
      );
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
      // 사용자의 복구 재시도는 시도 횟수를 새로 세고 정산한 뒤에야 모델을 부른다.
      expect(
        (
          await api.request(
            "POST",
            `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
            {}
          )
        ).status
      ).toBe(200);
      await current().drain();
      expect((await api.agent(org.id, org.lead.id)).recovery).toBeNull();
      expect(
        (await api.agentReplies(org.id, "한도 뒤 답장")).map((m) => m.body)
      ).toEqual(["한도 뒤 답장"]);
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns + 1);
    },
    intentTestMs(2, heldLeadSteps + 11)
  );

  it(
    "keeps one effect for concurrent retransmissions of one intent and separate effects for separate intents with the same content",
    async () => {
      const { org, held, api } = await heldLead("동시 재전송 조직");
      const token = held.access.token;
      const same = await Promise.all(
        Array.from({ length: 4 }, () =>
          api.tool(token, "/messages", { body: "같은 의도" }, "k-same")
        )
      );
      expect(same.map((r) => r.status)).toEqual([201, 201, 201, 201]);
      expect(new Set(same.map((r) => r.body.id)).size).toBe(1);
      expect(same[0]!.status).toBe(201);
      // 같은 내용이라도 키가 다르거나 키가 없으면 별개의 의도다.
      expect(
        (await api.tool(token, "/messages", { body: "같은 의도" }, "k-other"))
          .status
      ).toBe(201);
      expect(
        (await api.tool(token, "/messages", { body: "같은 의도" })).status
      ).toBe(201);
      // 같은 키의 다른 입력·도구는 충돌이며 효과가 없다.
      expect(
        await api.tool(token, "/messages", { body: "다른 입력" }, "k-same")
      ).toEqual({
        status: 409,
        body: { error: { code: "idempotency_conflict" } },
      });
      expect(
        (await api.tool(token, "/tasks", { title: "다른 도구" }, "k-same")).body
      ).toEqual({ error: { code: "idempotency_conflict" } });
      expect(
        (await api.agentReplies(org.id, "같은 의도")).map((m) => m.body)
      ).toEqual(["같은 의도", "같은 의도", "같은 의도"]);
    },
    intentTestMs(0, heldLeadSteps + 6)
  );

  it(
    "returns a completed result after the stage closed the tool, but settles a pending write of a closed tool as a refusal without effect",
    async () => {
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
      expect(created.status).toBe(201);
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft(
          "create_task",
          { title: "남은 쓰기", assigneeAgentId },
          "k-pending"
        )
      );
      // 결과 제출로 연구 단계를 넘긴다. 작업 만들기는 이제 닫혔다.
      const artifact = await api.tool(
        token,
        "/artifacts",
        { taskId: task.id, title: "근거", format: "text", content: "근거" },
        "k-artifact"
      );
      expect(artifact.body).toMatchObject({ title: "근거" });
      expect(
        (
          await api.tool(
            token,
            "/results",
            { summary: "결과", artifactIds: [artifact.body.id] },
            "k-result"
          )
        ).status
      ).toBe(201);
      expect(
        (
          await api.tool(
            token,
            "/tasks",
            { title: "새 쓰기", assigneeAgentId },
            "k-new"
          )
        ).body
      ).toMatchObject({ error: { code: "stage_closed" } });
      // 끝난 의도의 최초 결과 조회는 새 쓰기가 아니다.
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
      expect(
        recovery!.intents.map((i) => [i.request?.body, i.outcome])
      ).toEqual([
        [
          { title: "끝난 쓰기", assigneeAgentId },
          { status: "completed", result: created.body },
        ],
        [
          { title: "남은 쓰기", assigneeAgentId },
          { status: "refused", reason: "stage" },
        ],
        [expect.anything(), expect.objectContaining({ status: "completed" })],
        [expect.anything(), expect.objectContaining({ status: "completed" })],
      ]);
      expect((await api.tasks(org.id)).map((x) => x.title).sort()).toEqual([
        "근거 정리",
        "끝난 쓰기",
      ]);
    },
    intentTestMs(1, heldLeadSteps + 7)
  );

  it(
    "drops a pending write of a run the owner cancelled and refuses its retransmission",
    async () => {
      const { agents, org, held, api, db, current } =
        await heldLead("취소 조직");
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "취소된 답장" }, "k-cancel")
      );
      expect(
        (
          await api.request(
            "POST",
            `/api/organizations/${org.id}/agents/${org.lead.id}/interrupt`,
            {}
          )
        ).status
      ).toBe(200);
      await current().drain();
      const [cancelled] = await api.runs(org.id, org.lead.id);
      expect(cancelled).toMatchObject({ status: "cancelled" });
      // 취소된 실행 시도의 수행하지 않은 의도는 되살리지 않는다.
      const gate = owner.gate();
      let next!: RunRequest;
      agents.queue(org.lead.id, (request) => {
        next = request;
        return { steps: [{ do: "hold", until: gate.wait }] };
      });
      await api.say(org.id, "다음");
      await gate.arrived(eventuallyMs, "the next run did not reach its hold");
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
    },
    intentTestMs(0, heldLeadSteps + 9)
  );

  it(
    "waits for a paused agent before settling, and keeps keys apart across agents and organizations",
    async () => {
      const { agents, org, held, api, restart, db, current } =
        await heldLead("일시정지 조직");
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "재개 뒤 답장" }, "k-shared")
      );
      // 서버가 멈춘 동안 사용자가 Lead를 일시정지했다(대시보드와 같은 저장 경로).
      await restart(async () => {
        expect(
          (await controlAgent(db, org.id, org.lead.id, "pause")).kind
        ).toBe("ok");
      });
      // 일시정지 동안에는 실행 시도도 정산도 없다. 의도는 수락한 채 남는다.
      expect(await api.agentReplies(org.id, "재개 뒤 답장")).toEqual([]);
      expect(await intentStatusOf(db, org.lead.id, "k-shared")).toBe(
        "accepted"
      );
      let next!: RunRequest;
      agents.queue(org.lead.id, (request) => {
        next = request;
        return idle;
      });
      expect(
        (
          await api.request(
            "POST",
            `/api/organizations/${org.id}/agents/${org.lead.id}/resume`,
            {}
          )
        ).status
      ).toBe(200);
      await current().drain();
      expect(outcomes(recoveries(next.wakeReasons)[0]!.intents)).toEqual([
        ["send_message", "completed"],
      ]);
      expect(
        (await api.agentReplies(org.id, "재개 뒤 답장")).map((m) => m.body)
      ).toEqual(["재개 뒤 답장"]);
      // 같은 키 문자열이라도 다른 에이전트·조직의 의도와 섞이지 않는다.
      const other = await heldOtherOrganization(api, agents, current);
      expect(other.replies).toEqual(["다른 조직 답장"]);
      expect(
        (await api.agentReplies(org.id, "재개 뒤 답장")).map((m) => m.body)
      ).toEqual(["재개 뒤 답장"]);
    },
    intentTestMs(1, heldLeadSteps + heldOtherOrganizationSteps + 5)
  );
});

describe("recovery delivery and stored records at the edges (#150 PR #164 review)", () => {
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

  it(
    "opens a gate the test held in the request assembly before closing the servers, even when the test body never opens it",
    async () => {
      const driven = drivenTestFolders();
      const { org, held, restart, db } = await heldLead("열지 않은 gate 조직", {
        by: driven,
      });
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "열지 않은 답장" }, "k-unopened")
      );
      const assembling = driven.gate();
      const resumed = driven.signal();
      onLeadAssemble(org.lead.id, async (real) => {
        await assembling.wait(neverAborted);
        resumed.fire();
        return real();
      });
      await restart(undefined, { drain: false });
      await assembling.arrived(
        eventuallyMs,
        "the Lead's request assembly was not held"
      );
      // 본문이 실패해 gate를 열지 못한 길과 같다. 서버 끄기는 붙잡힌 요청 조립을 기다리므로, 정리가 서버를 닫기 전에 gate를 열어야
      // 한다(PR #310 외부 리뷰 2회차 STD-1-R2). 소유자 gate는 정리의 첫 단계에서 열린다. 보는 것은 붙잡힌 콜백이 다시 움직이는 신호
      // 하나이고 상한은 거기에만 둔다. 정리의 결과는 이 시험이 끝까지 받는다.
      // 둘 다 본다: 신호가 오지 않아도 정리의 결과를 받고, 두 실패는 함께 알린다.
      const closing = awaitedLater(driven.cleanup());
      await attemptAll(
        [
          () =>
            resumed.arrived(
              eventuallyMs,
              "closing the servers did not let the held request assembly go"
            ),
          () => closing,
        ],
        "the held request assembly was not let go by the cleanup"
      );
    },
    intentTestMs(1, heldLeadSteps + 3) + servedReleaseMs
  );

  it(
    "keeps the recovery delivery when building the model request fails after settlement, blocks at the limit, and delivers it after the owner's retry",
    async () => {
      const { agents, org, held, api, restart, db, current } =
        await heldLead("요청 조립 실패 조직");
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "조립 전 답장" }, "k-assemble")
      );
      let broken = true;
      onLeadAssemble(org.lead.id, (real) =>
        broken ? Promise.reject(new Error("요청 조립 실패")) : real()
      );
      const modelRuns = agents.of(org.lead.id).length;
      await restart();
      // 효과는 정산됐지만 모델은 결과를 받지 못했다. 복구 깨우기는 소모되지 않고, 한도까지 다시 시도한 뒤 에이전트가 막힌다.
      expect(
        (await api.agentReplies(org.id, "조립 전 답장")).map((m) => m.body)
      ).toEqual(["조립 전 답장"]);
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
      expect((await api.agent(org.id, org.lead.id)).recovery).toMatchObject({
        state: "blocked",
        reason: "retry_exhausted",
      });
      broken = false;
      expect(
        (
          await api.request(
            "POST",
            `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
            {}
          )
        ).status
      ).toBe(200);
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
    },
    intentTestMs(1, heldLeadSteps + 7)
  );

  it(
    "keeps the recovery delivery when the owner cancels after settlement but before the model receives the request",
    async () => {
      const { agents, org, held, api, restart, db, current } =
        await heldLead("조립 중 취소 조직");
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "취소 전 답장" }, "k-boundary")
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
      await assembling.arrived(
        eventuallyMs,
        "the Lead's request assembly was not held"
      );
      expect(
        (
          await api.request(
            "POST",
            `/api/organizations/${org.id}/agents/${org.lead.id}/interrupt`,
            {}
          )
        ).status
      ).toBe(200);
      assembling.open();
      await current().drain();
      // 취소된 실행 시도는 모델을 부르지 않았고, 사용자 취소는 막힘이 아니다. 취소한 사용자 메시지는 버리고
      // 복구 깨우기만 다시 대기해 바로 다음 실행 시도가 그 결과를 받는다.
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
    },
    intentTestMs(1, heldLeadSteps + 7)
  );

  it(
    "keeps the owner's recovery retry resolved when the owner cancels while the retried run builds the request, and the next run receives the result",
    async () => {
      const { agents, org, held, api, restart, db, current } =
        await heldLead("재시도 중 취소 조직");
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "재시도 전 답장" }, "k-retry-cancel")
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
      expect((await api.agent(org.id, org.lead.id)).recovery).toMatchObject({
        state: "blocked",
        reason: "retry_exhausted",
      });

      mode = "hold";
      armed = true;
      agents.queue(org.lead.id, idle);
      expect(
        (
          await api.request(
            "POST",
            `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
            {}
          )
        ).status
      ).toBe(200);
      await assembling.arrived(
        eventuallyMs,
        "the Lead's request assembly was not held"
      );
      expect(
        (
          await api.request(
            "POST",
            `/api/organizations/${org.id}/agents/${org.lead.id}/interrupt`,
            {}
          )
        ).status
      ).toBe(200);
      assembling.open();
      await current().drain();

      // 막힘을 푼 뒤 취소가 오면 실행 시도는 취소로 끝나고 복구 깨우기는 다시 대기하며, 막힘은 풀린 채
      // 다음 실행 시도가 정산된 결과를 이어 받는다(dispatcher `#prepare`).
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
      expect(cancelledFinish.payload.requeuedWakeIds?.length).toBeGreaterThan(
        0
      );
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
    },
    intentTestMs(1, heldLeadSteps + 10)
  );

  it(
    "marks the original input as unknown instead of an empty input when a completed record has none",
    async () => {
      const { agents, org, held, api, restart, db } =
        await heldLead("입력 없는 기록 조직");
      const sent = await api.tool(
        held.access.token,
        "/messages",
        { body: "옛 판 답장" },
        "k-legacy"
      );
      expect(sent.status).toBe(201);
      // 이 기능 전 판이 남긴 영수증은 입력을 남기지 않았다(migration 0032 뒤 `request`가 비어 있음).
      await setIntentRequest(db, org.lead.id, "k-legacy", null);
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
    },
    intentTestMs(1, heldLeadSteps + 2)
  );

  it(
    "delivers a completed result with an unknown input, but blocks a pending write whose stored input cannot be read, instead of retrying admission forever",
    async () => {
      const { agents, org, held, api, restart, db, current } =
        await heldLead("손상된 입력 조직");
      const sent = await api.tool(
        held.access.token,
        "/messages",
        { body: "완료된 답장" },
        "k-done"
      );
      expect(sent.status).toBe(201);
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "손상된 답장" }, "k-corrupt")
      );
      await setIntentRequest(db, org.lead.id, "k-done", "{손상");
      await setIntentRequest(db, org.lead.id, "k-corrupt", "{손상");
      const modelRuns = agents.of(org.lead.id).length;
      await restart(undefined, { drain: false });
      await vi.waitFor(
        async () =>
          expect((await api.agent(org.id, org.lead.id)).recovery).toMatchObject(
            {
              state: "blocked",
              reason: "inconsistent_record",
            }
          ),
        { timeout: eventuallyMs, interval: 100 }
      );
      await current().drain();
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
      expect(await api.agentReplies(org.id, "손상된 답장")).toEqual([]);
      // 깨우기 사유를 읽는 곳(실행 시도 상세)도 손상된 입력으로 실패하지 않고 입력을 모름으로 보인다.
      const [blockedRun] = await api.runs(org.id, org.lead.id);
      const detail = await api.run(org.id, blockedRun!.id);
      const recovery = detail.wakeReasons.find(
        (r) => r.kind === "intent_recovery"
      ) as Extract<WakeReason, { kind: "intent_recovery" }>;
      expect(
        recovery.intents.map((i) => [i.request, i.outcome.status])
      ).toEqual([
        [null, "completed"],
        [null, "pending"],
      ]);
    },
    intentTestMs(1, heldLeadSteps + 7)
  );

  it(
    "blocks a recovery whose intent record cannot be read back after settling, instead of counting it settled",
    async () => {
      const { agents, org, held, api, restart, db, current } =
        await heldLead("다시 읽기 실패 조직");
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "다시 읽지 못한 답장" }, "k-vanish")
      );
      const stored = await findIntentByKey(db, org.lead.id, "k-vanish");
      vanished.ids.add(stored!.id);
      const modelRuns = agents.of(org.lead.id).length;
      await restart(undefined, { drain: false });
      await vi.waitFor(
        async () =>
          expect((await api.agent(org.id, org.lead.id)).recovery).toMatchObject(
            {
              state: "blocked",
              reason: "inconsistent_record",
            }
          ),
        { timeout: eventuallyMs, interval: 100 }
      );
      await current().drain();
      // 확인하지 못한 정산을 성공으로 세지 않으므로 모델은 불리지 않는다.
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    },
    intentTestMs(1, heldLeadSteps + 3)
  );

  it(
    "blocks a recovery whose wake reason is gone when read back after settling, instead of handing the model the reason read before",
    async () => {
      const { agents, org, held, api, restart, db, current } =
        await heldLead("사유 다시 읽기 실패 조직");
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft("send_message", { body: "사유를 다시 읽지 못한 답장" }, "k-wake")
      );
      vanished.wakeKinds.add("intent_recovery");
      const modelRuns = agents.of(org.lead.id).length;
      await restart(undefined, { drain: false });
      await vi.waitFor(
        async () =>
          expect((await api.agent(org.id, org.lead.id)).recovery).toMatchObject(
            {
              state: "blocked",
              reason: "inconsistent_record",
            }
          ),
        { timeout: eventuallyMs, interval: 100 }
      );
      await current().drain();
      // 다시 읽지 못한 사유를 앞서 읽은 값으로 대신하지 않으므로 모델은 불리지 않는다.
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
      // 사용자가 복구 재시도를 골라도 사유를 다시 읽지 못하면 막힘을 풀지 않은 채 다시 막힌다("복구됨" 뒤 "막힘"이 아니다).
      expect(
        (
          await api.request(
            "POST",
            `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
            {}
          )
        ).status
      ).toBe(200);
      await current().drain();
      expect((await api.agent(org.id, org.lead.id)).recovery).toMatchObject({
        state: "blocked",
        reason: "inconsistent_record",
      });
      const types = (await api.events(org.id)).map((e) => e.type);
      expect(types).toContain("agent.recovery_retried");
      expect(types).not.toContain("agent.recovery_resolved");
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
    },
    intentTestMs(1, heldLeadSteps + 7)
  );

  it(
    "returns the first result to a concurrent retransmission whose file read starts before the first acceptance and ends after the file is gone",
    async () => {
      const { org, task, held, api } = await heldLead("동시 파일 조직");
      const folder = held.workspace!.cwd;
      await writeFile(path.join(folder, "동시.md"), "# 처음 내용");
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
      // 두 호출은 소유자가 얻는다(스스로 끝나는 획득). 본문은 획득마다 소유자의 `within`으로 기다려 묶는다. 어느 호출의 거절이든
      // 본문이 어느 길로 나가든(단언·`rm` 실패, race의 거절) 정리가 원인과 함께 알린다(#270 PR 5c-1 외부 리뷰 3회차 STD-1-R3). 뒤의
      // `Promise.all`은 둘째 호출이 첫 호출과 같은 답을 받았는지 보는 단언이다.
      const calls = [1, 2].map(() =>
        api.sendTool(held.access.token, "/artifacts", input, "k-race")
      );
      const first = await Promise.race(
        calls.map((call) =>
          owner.within(call, eventuallyMs, "neither concurrent call ended")
        )
      );
      expect(first.status).toBe(201);
      await rm(path.join(folder, "동시.md"));
      firstSettled.open();
      expect(
        await Promise.all(
          calls.map((call) =>
            owner.within(
              call,
              eventuallyMs,
              "the concurrent calls did not both end"
            )
          )
        )
      ).toEqual([first, first]);
      expect(reads).toBe(2);
      const detail = taskDetailSchema.parse(
        (
          await api.request(
            "GET",
            `/api/organizations/${org.id}/tasks/${task.id}`
          )
        ).body
      );
      expect(detail.artifacts.map((a) => a.title)).toEqual(["동시 산출물"]);
    },
    intentTestMs(0, heldLeadSteps + 4)
  );
});

describe("recovery delivery confirmed by the provider's session and counted across restarts (#150 PR #164 review round 2)", () => {
  /** 서버 재시작 뒤 복구 깨우기를 받은 Lead 요청을 프로바이더가 모델을 부르기 전에 실패로 끝낸다(세션 없음). `times`번까지. */
  const failBeforeModel = (
    agents: ReturnType<typeof scriptedAgents>,
    leadId: string,
    times: number
  ) => {
    const real = agents.runtime.execute.bind(agents.runtime);
    const failed: RunRequest[] = [];
    ownedSpy(owner, () =>
      vi
        .spyOn(agents.runtime, "execute")
        .mockImplementation(async (request, options) => {
          if (
            request.identity.agentId === leadId &&
            request.wakeReasons.some((r) => r.kind === "intent_recovery") &&
            failed.length < times
          ) {
            failed.push(request);
            return {
              stopReason: "failed",
              error: "프로바이더가 모델을 부르기 전에 실패했습니다.",
              summary: null,
              usage: null,
              nextSession: null,
            };
          }
          return real(request, options);
        })
    );
    return failed;
  };

  it(
    "requeues the recovery wake when the provider fails before the model and leaves no session, so the next run receives the result",
    async () => {
      const { agents, org, held, api, restart } =
        await heldLead("프로바이더 준비 실패 조직");
      const sent = await api.tool(
        held.access.token,
        "/messages",
        { body: "준비 실패 전 답장" },
        "k-provider"
      );
      expect(sent.status).toBe(201);
      const failed = failBeforeModel(agents, org.lead.id, 1);
      let next!: RunRequest;
      agents.queue(org.lead.id, (request) => {
        next = request;
        return idle;
      });
      await restart();
      expect(failed).toHaveLength(1);
      const [after, failedRun] = await api.runs(org.id, org.lead.id);
      expect([after!.status, failedRun!.status]).toEqual([
        "completed",
        "failed",
      ]);
      expect(next.identity.runId).toBe(after!.id);
      expect(outcomes(recoveries(next.wakeReasons)[0]!.intents)).toEqual([
        ["send_message", "completed"],
      ]);
      expect((await api.agent(org.id, org.lead.id)).recovery).toBeNull();
      expect(
        (await api.agentReplies(org.id, "준비 실패 전 답장")).map((m) => m.body)
      ).toEqual(["준비 실패 전 답장"]);
    },
    intentTestMs(1, heldLeadSteps + 5)
  );

  it(
    "counts recovery delivery attempts in the database even when every intent is already settled, so failures and restarts cannot reset the limit",
    async () => {
      const { agents, org, held, api, restart, current } =
        await heldLead("전달 한도 조직");
      expect(
        (
          await api.tool(
            held.access.token,
            "/messages",
            { body: "한도 전 답장" },
            "k-delivery"
          )
        ).status
      ).toBe(201);
      const failed = failBeforeModel(agents, org.lead.id, 100);
      const modelRuns = agents.of(org.lead.id).length;
      await restart();
      // 모델 전 실패가 이어지면 전달 시도는 한도(3)에서 멈추고 에이전트가 막힌다.
      expect(failed).toHaveLength(3);
      expect((await api.agent(org.id, org.lead.id)).recovery).toMatchObject({
        state: "blocked",
        reason: "retry_exhausted",
      });
      // 서버를 다시 시작해도 센 횟수는 남아 다시 시도하지 않는다.
      await restart();
      expect(failed).toHaveLength(3);
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
      vi.restoreAllMocks();
      let next!: RunRequest;
      agents.queue(org.lead.id, (request) => {
        next = request;
        return idle;
      });
      expect(
        (
          await api.request(
            "POST",
            `/api/organizations/${org.id}/agents/${org.lead.id}/recover`,
            {}
          )
        ).status
      ).toBe(200);
      await current().drain();
      expect(outcomes(recoveries(next.wakeReasons)[0]!.intents)).toEqual([
        ["send_message", "completed"],
      ]);
      expect((await api.agent(org.id, org.lead.id)).recovery).toBeNull();
    },
    intentTestMs(2, heldLeadSteps + 6)
  );

  it(
    "blocks a recovery whose settled intents already used up their attempts before earlier restarts",
    async () => {
      const { agents, org, held, api, restart, db } =
        await heldLead("정산 끝난 한도 조직");
      expect(
        (
          await api.tool(
            held.access.token,
            "/messages",
            { body: "정산 끝난 답장" },
            "k-settled"
          )
        ).status
      ).toBe(201);
      const intent = await findIntentByKey(db, org.lead.id, "k-settled");
      await setIntentSettleAttempts(db, intent!.id, 3);
      const modelRuns = agents.of(org.lead.id).length;
      await restart();
      expect(agents.of(org.lead.id)).toHaveLength(modelRuns);
      expect((await api.agent(org.id, org.lead.id)).recovery).toMatchObject({
        state: "blocked",
        reason: "retry_exhausted",
      });
    },
    intentTestMs(1, heldLeadSteps + 3)
  );

  it(
    "returns the first result to a same-key retransmission whose stage check runs after the first call settled and the stage closed the tool",
    async () => {
      const { org, held, api, db } = await heldLead("단계 경합 조직");
      const assigneeAgentId = org.workers[0]!.id;
      const body = { title: "경합 작업", assigneeAgentId };
      const stored = draft("create_task", body, "k-stage-race");
      const result = {
        id: "00000000-0000-4000-8000-000000000000",
        title: "경합 작업",
      };
      const eventsBefore = (await api.events(org.id)).length;
      const pending: {
        retransmission?: ReturnType<ReturnType<typeof http>["sendTool"]>;
      } = {};
      // 재전송의 기존 의도 조회는 지났고 단계 검사는 실행 시도 행 잠금을 기다리는 동안, 앞선 호출의 정산과 단계 변경이 commit된다.
      await whileHoldingRun(db, held.identity.runId, async (tx) => {
        pending.retransmission = awaitedLater(
          api.sendTool(held.access.token, "/tasks", body, "k-stage-race")
        );
        try {
          // 재전송 요청 하나의 앞부분(기존 의도 조회 뒤 잠금에 닿기)이라 서버 작업 하나의 상한으로 기다린다.
          await vi.waitFor(async () => expect(await lockWaiters(db)).toBe(1), {
            timeout: eventuallyMs,
            interval: 20,
          });
        } catch (waitFailure) {
          // 재전송이 잠금에 닿기 전에 끝났으면(답했거나 실패) 그 결과를 잠금 기다림의 실패와 함께 알린다. 쥔 획득의 결과를 잃지 않는다.
          await attemptAll(
            [
              () => {
                throw waitFailure;
              },
              async () => {
                const answer = await owner.within(
                  pending.retransmission!,
                  eventuallyMs,
                  "the retransmission did not answer"
                );
                throw new Error(
                  `the retransmission answered ${JSON.stringify(answer)}`
                );
              },
            ],
            "the retransmission did not wait on the run's row lock"
          );
        }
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
      });
      expect(
        await owner.within(
          pending.retransmission!,
          eventuallyMs,
          "the retransmission of the settled call did not answer"
        )
      ).toEqual({ status: 201, body: result });
      expect(
        (await api.events(org.id))
          .slice(0, (await api.events(org.id)).length - eventsBefore)
          .map((e) => e.type)
      ).not.toContain("tool.refused");
    },
    intentTestMs(0, heldLeadSteps + 6)
  );
});

describe("file artifact preparation outside the locks and its settlement through the shared write path (#142)", () => {
  /** 조직 폴더에 파일을 쓰고 그 경로를 가리키는 산출물 입력을 만든다. */
  const fileOf = async (
    held: RunRequest,
    taskId: string,
    name: string,
    content: string
  ) => {
    await writeFile(path.join(held.workspace!.cwd, name), content);
    return { taskId, title: name, path: name };
  };
  const artifactsOf = async (
    api: ReturnType<typeof http>,
    orgId: string,
    taskId: string
  ) =>
    taskDetailSchema.parse(
      (await api.request("GET", `/api/organizations/${orgId}/tasks/${taskId}`))
        .body
    ).artifacts;

  /**
   * 조직 폴더 reader 대역(앞서 건 대역을 바꾼다). 읽은 경로를 `reads`에 남긴다. 앞의 `held`개 읽기는 모두 들어오면 `arrived`로 알리고
   * `release`까지 기다린 뒤 `finish`대로 끝낸다(실제 읽기를 넘겨받음). 나머지 읽기는 실제로 읽는다. 각 gate는 만드는 순간 이 파일의 정리에
   * 맡겨져, 본문이 `release`를 부르지 못해도 정리가 서버를 닫기 전에 연다.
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
      // 앞의 `held`개 읽기만 gate가 있다. 그 뒤의 읽기는 실제로 읽는다.
      const gate = gates[reads.length - 1];
      if (!gate) return real();
      await gate.wait(neverAborted);
      return finish(real);
    };
    return {
      reads,
      /** 붙잡힌 읽기가 모두 닿기를 기다린다. 읽기마다 그 읽기에 닿을 호출(소유자의 획득)이 먼저 끝나면 그 끝으로 실패한다. */
      arrived: (failure: string, ...calls: HeldCall[]) =>
        Promise.all(
          gates.map((gate, at) =>
            gate.arrived(eventuallyMs, failure, calls[at] ?? calls[0])
          )
        ),
      release: () => {
        for (const gate of gates) gate.open();
      },
    };
  };
  /** 실제로 읽으며 읽은 경로만 남긴다. */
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
  /** 제어 명령마다 그 명령을 보내는 HTTP 호출을 정한다. */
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
  /** 이 조직에 산출물 효과가 남았는지: 산출물 기록 Event와, payload에 그 도구가 나오는 모든 Event. */
  const artifactEffects = async (api: ReturnType<typeof http>, orgId: string) =>
    (await api.events(orgId)).filter(
      (e) =>
        e.type === "artifact.recorded" ||
        JSON.stringify(e.payload).includes("record_artifact")
    );

  it(
    "refuses a new file artifact for another organization's task or a missing task before reading the file, and checks the task again when settling",
    async () => {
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
        ).toMatchObject(notFound);
        // 준비 전에 거부했으므로 수락한 의도도 없다.
        expect(await findIntentByKey(db, org.lead.id, `k-${taskId}`)).toBe(
          undefined
        );
      }
      expect(reads).toEqual([]);
      // 다른 조직 작업을 가리키는 의도가 이미 수락됐어도(고정 자료 포함) 정산이 작업 소속을 다시 보아 효과 없이 거절한다.
      const workspaces = new Workspaces(root, db);
      const input = await fileOf(
        held,
        other!.task.id,
        "소속.md",
        "# 소속 확인"
      );
      await acceptIntent(
        db,
        { id: held.identity.runId },
        draft(
          "record_artifact",
          input,
          "k-settle-owner",
          await ownedRead(workspaces, org.id, "소속.md")
        )
      );
      expect(
        await api.tool(held.access.token, "/artifacts", input, "k-settle-owner")
      ).toMatchObject(notFound);
      expect(await intentStatusOf(db, org.lead.id, "k-settle-owner")).toBe(
        "refused"
      );
      expect(await artifactsOf(api, other!.org.id, other!.task.id)).toEqual([]);
      expect(
        (await api.events(other!.org.id)).map((e) => e.type)
      ).not.toContain("artifact.recorded");
    },
    intentTestMs(0, heldLeadSteps + otherOrganizationSteps + 6) + pinnedReadMs
  );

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
        if (ending === "a general exception") throw new Error("reader crashed");
        if (ending === "a refusal value")
          return { ok: false, refusal: "file_not_found" };
        throw new WorkspaceIdentityError("조직 폴더 표식이 다릅니다.");
      });
      const loser = awaitedLater(
        api.sendTool(held.access.token, "/artifacts", input, "k-race")
      );
      await reader.arrived("the held file read was not reached", loser);
      const winner = await api.tool(
        held.access.token,
        "/artifacts",
        input,
        "k-race"
      );
      expect(winner.status).toBe(201);
      reader.release();
      expect(
        await owner.within(
          loser,
          eventuallyMs,
          "the losing artifact call did not answer"
        )
      ).toEqual(
        blocked
          ? { status: 500, body: { error: { code: "internal" } } }
          : winner
      );
      // 의도·원본 자료·효과는 승자의 것 하나다.
      expect(await findIntentByKey(db, org.lead.id, "k-race")).toMatchObject({
        status: "completed",
        result: winner.body,
      });
      const artifacts = await artifactsOf(api, org.id, task.id);
      expect(artifacts.map((a) => a.id)).toEqual([winner.body.id]);
      expect(winner.body.content).toBe("# 승자 내용");
      expect(
        (await artifactEffects(api, org.id)).map((e) => e.type).sort()
      ).toEqual(["artifact.recorded", "run.activity"]);
    },
    intentTestMs(0, heldLeadSteps + 5)
  );

  it(
    "keeps the original error without accepting anything when no other call won, never borrows another key's or input's result, and refuses a cancelled run",
    async () => {
      const { org, task, held, api, db } = await heldLead("경쟁 거부 조직");
      const token = held.access.token;
      const input = await fileOf(held, task.id, "거부.md", "# 내용");
      const crash = async (): Promise<ArtifactFileRead> => {
        throw new Error("reader crashed");
      };
      const internal = { status: 500, body: { error: { code: "internal" } } };
      // 같은 키의 다른 호출이 없으면 원래 오류이며 의도도 효과도 남기지 않는다.
      let reader = holdReads(crash);
      const alone = awaitedLater(
        api.sendTool(token, "/artifacts", input, "k-alone")
      );
      await reader.arrived("the held file read was not reached", alone);
      reader.release();
      expect(
        await owner.within(
          alone,
          eventuallyMs,
          "the lone artifact call did not answer"
        )
      ).toEqual(internal);
      expect(await findIntentByKey(db, org.lead.id, "k-alone")).toBe(undefined);
      // 키가 다른 호출의 성공은 쓰지 않는다.
      reader = holdReads(crash);
      const otherKey = awaitedLater(
        api.sendTool(token, "/artifacts", input, "k-mine")
      );
      await reader.arrived("the held file read was not reached", otherKey);
      const theirs = await api.tool(token, "/artifacts", input, "k-theirs");
      expect(theirs.status).toBe(201);
      reader.release();
      expect(
        await owner.within(
          otherKey,
          eventuallyMs,
          "the other key's call did not answer"
        )
      ).toEqual(internal);
      expect(await findIntentByKey(db, org.lead.id, "k-mine")).toBe(undefined);
      // 같은 키라도 입력이 다르면 충돌이다.
      reader = holdReads(crash);
      const otherInput = awaitedLater(
        api.sendTool(
          token,
          "/artifacts",
          { ...input, title: "다른 입력" },
          "k-input"
        )
      );
      await reader.arrived("the held file read was not reached", otherInput);
      expect(
        (await api.tool(token, "/artifacts", input, "k-input")).status
      ).toBe(201);
      reader.release();
      expect(
        await owner.within(
          otherInput,
          eventuallyMs,
          "the other input's call did not answer"
        )
      ).toEqual({
        status: 409,
        body: { error: { code: "idempotency_conflict" } },
      });
      // 같은 키의 성공이 있어도 그사이 사용자가 실행을 중단했으면 거부한다. 입력이 달라도 충돌보다 실행 신원이 먼저다.
      reader = holdReads(crash, 2);
      const cancelled = awaitedLater(
        api.sendTool(token, "/artifacts", input, "k-cancelled")
      );
      const cancelledOther = awaitedLater(
        api.sendTool(
          token,
          "/artifacts",
          { ...input, title: "다른 입력" },
          "k-cancelled"
        )
      );
      await reader.arrived(
        "the two held file reads were not reached",
        cancelled,
        cancelledOther
      );
      expect(
        (await api.tool(token, "/artifacts", input, "k-cancelled")).status
      ).toBe(201);
      expect((await interrupt(api, org.id, org.lead.id)).status).toBe(200);
      reader.release();
      expect(
        await owner.within(
          cancelled,
          eventuallyMs,
          "the cancelled call did not answer"
        )
      ).toEqual(invalidToken);
      expect(
        await owner.within(
          cancelledOther,
          eventuallyMs,
          "the cancelled call with another input did not answer"
        )
      ).toEqual(invalidToken);
      expect(
        (await artifactsOf(api, org.id, task.id)).map((a) => a.title)
      ).toEqual(["거부.md", "거부.md", "거부.md"]);
    },
    intentTestMs(0, heldLeadSteps + 15)
  );

  it.each(["pause", "stop", "interrupt", "run end"] as const)(
    "completes %s while a file read is held and leaves no artifact effect after the read ends",
    async (control) => {
      const { org, task, held, gate, api, db } =
        await heldLead("제어 우선 조직");
      const input = await fileOf(held, task.id, "느린.md", "# 느린 읽기");
      const reader = holdReads();
      const call = awaitedLater(
        api.sendTool(held.access.token, "/artifacts", input, "k-slow")
      );
      await reader.arrived("the held file read was not reached", call);
      // 읽기가 멈춰 있는 동안 제어가 끝난다(DB 잠금을 쥔 채 읽지 않는다).
      switch (control) {
        case "run end": {
          gate.open();
          await vi.waitFor(
            async () =>
              expect(
                (await api.run(org.id, held.identity.runId)).status
              ).not.toBe("running"),
            { timeout: eventuallyMs, interval: 20 }
          );
          break;
        }
        case "interrupt":
        case "pause":
        case "stop": {
          const done = await controlRequest(api, org.id, org.lead.id, control);
          expect(done.status).toBe(200);
          break;
        }
      }
      reader.release();
      expect(
        await owner.within(
          call,
          eventuallyMs,
          "the slow artifact call did not answer"
        )
      ).toEqual(invalidToken);
      expect(await findIntentByKey(db, org.lead.id, "k-slow")).toBe(undefined);
      expect(await artifactsOf(api, org.id, task.id)).toEqual([]);
      expect(await artifactEffects(api, org.id)).toEqual([]);
    },
    intentTestMs(0, heldLeadSteps + 6)
  );

  it(
    "rolls back the artifact, its bytes, the first result and both events when settlement fails in the database, and settles the kept intent once from the fixed bytes after a restart",
    async () => {
      const { agents, org, task, held, api, restart, db } =
        await heldLead("정산 실패 조직");
      const input = await fileOf(held, task.id, "실패.md", "# 수락 때 내용");
      // 넣은 DB 장애는 이 시험의 DB 안에 있어 DB와 함께 지워진다. 본문은 복구를 보기 전에 걷어 낸다.
      const fault = await failArtifactRecord(db);
      expect(
        await api.tool(held.access.token, "/artifacts", input, "k-fail")
      ).toEqual({ status: 500, body: { error: { code: "internal" } } });
      // 500은 넣은 장애가 그 정산의 산출물 기록을 실제로 실패시킨 결과다(한 번).
      expect(await fault.failed()).toBe(1);
      await fault.remove();
      // 수락한 의도와 고정 자료는 남고(복구 대상), 정산 transaction의 것은 모두 없다.
      expect(await findIntentByKey(db, org.lead.id, "k-fail")).toMatchObject({
        status: "accepted",
        result: null,
        source: { ok: true, snapshot: { content: "# 수락 때 내용" } },
      });
      expect(await artifactsOf(api, org.id, task.id)).toEqual([]);
      expect(await artifactEffects(api, org.id)).toEqual([]);
      // 원본이 바뀌고 사라져도 복구는 고정 자료로 한 번만 정산한다.
      await writeFile(path.join(held.workspace!.cwd, "실패.md"), "# 바뀐 내용");
      const reads = countReads();
      agents.queue(org.lead.id, idle);
      await restart(() => rm(path.join(held.workspace!.cwd, "실패.md")));
      agents.queue(org.lead.id, idle);
      await restart();
      expect(reads).toEqual([]);
      const artifacts = await artifactsOf(api, org.id, task.id);
      expect(artifacts).toHaveLength(1);
      expect(
        artifactSchema.parse(
          (
            await api.request(
              "GET",
              `/api/organizations/${org.id}/artifacts/${artifacts[0]!.id}`
            )
          ).body
        ).content
      ).toBe("# 수락 때 내용");
      expect(await intentStatusOf(db, org.lead.id, "k-fail")).toBe("completed");
      expect(
        (await artifactEffects(api, org.id)).map((e) => e.type).sort()
      ).toEqual(["artifact.recorded", "run.activity"]);
    },
    intentTestMs(2, heldLeadSteps + 7)
  );
});
