import { only, present, answered } from "@babojubot/contracts/testing";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import path from "node:path";
import {
  approvalSummaryListSchema,
  conversationMessageListSchema,
  conversationPageSchema,
  eventListSchema,
  eventStreamPath,
  organizationDetailSchema,
  runDetailSchema,
  runSummaryListSchema,
  type RuntimeAdapter,
  approvalSchema,
  conversationMessageSchema,
  resultSubmissionSummaryListSchema,
} from "@babojubot/contracts";
import {
  claimNextRun,
  insertOrganizationCreation,
  type Database,
} from "@babojubot/db";
import {
  acquireTestDatabase,
  databaseRefusal,
  failRunEnd,
  insertLegacyOrganization,
  lockWaiting,
} from "@babojubot/db/testing";
import {
  createScriptedRuntime,
  defaultScriptSelector,
  leadReplyScript,
} from "@babojubot/runtime";
import { holdAfter, writes } from "@babojubot/runtime/testing";
import { realClock } from "@babojubot/process";
import { stageTierMs } from "@babojubot/process/test-support";
import {
  failureOf,
  neverAborted,
  testFolders,
  TestResourceFailure,
} from "@babojubot/process/testing";
import { describe, expect, it, onTestFailed } from "vitest";
import { WatchedWorkFailure } from "./watched-work.ts";
import {
  leadOf,
  calls,
  goal,
  idle,
  quietCreation,
  scriptedAgents,
  serverHelpers,
  unkickedCreation,
} from "./scenarios.ts";
import {
  acquireServer,
  ChildOutputEnded,
  openEventStream,
  serveTest,
  serverCalls,
  testedRound,
  type ServerStart,
  type ServedTest,
  listeningUrl,
} from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 다시 띄운 서버가 함께 쓸 작업 폴더를 만들기까지. */
    RESTART_FOLDER: Record<string, never>;
    /** 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    RESTART_RUN_HELD: Record<string, never>;
    /** 시험이 DB에 직접 하는 문장 하나가 끝나기까지. */
    RESTART_DB: Record<string, never>;
    /** 뒤쪽 실행 시도의 행을 잠그는 트랜잭션이 그 잠금을 쥐기까지. */
    RESTART_ROW_HELD: Record<string, never>;
    /** 행을 잠근 트랜잭션이 붙잡기가 열린 뒤 끝나기까지. */
    RESTART_ROW_RELEASED: Record<string, never>;
    /** 복구 중인 서버가 듣기 시작해 주소를 알리기까지. */
    RESTART_LISTENING: Record<string, never>;
    /** 앞쪽 실행 시도의 복구 저장이 DB에 보이기까지. */
    RESTART_EARLY_SAVED: Record<string, never>;
    /** crash 자식 서버가 주소 줄을 내기까지. */
    RESTART_CRASH_READY: Record<string, never>;
    /** crash 자식 서버가 멈출 쓰기 뒤 붙잡힌 것을 알리기까지. */
    RESTART_CRASH_HELD: Record<string, never>;
    /** SIGKILL한 crash 자식 서버가 끝나기까지. */
    RESTART_CRASH_EXIT: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** 복구는 같은 DB와 작업 폴더로 다시 띄운 서버가 한다. */
async function testData() {
  const database = await acquireTestDatabase(owner);
  const dataDir = await owner.within(
    owner.make("babojubot-recovery-"),
    "RESTART_FOLDER"
  );
  return { db: database.db, url: database.url, dataDir };
}
const started = (options: Omit<ServerStart, "port">) =>
  owner.within(acquireServer(owner, options), "SERVER_START");
/** 시험이 DB에 직접 하는 문장. 문장은 멈춤 신호를 받지 않는다. */
const statement = <T>(work: () => Promise<T>) => owner.step("RESTART_DB", work);
/** 실행 시도가 시험의 붙잡기에 닿기를 기다린다. */
const heldRun = (gate: ReturnType<typeof owner.gate>) =>
  owner.wait(gate.arrived, "RESTART_RUN_HELD");

/** `base`는 지금 서버 주소를 준다(다시 띄우면 바뀐다). */
const api = (base: () => string) => {
  const { request } = serverCalls(owner, base);
  const call = (method: string, route: string, body?: unknown) =>
    request(method, route, body);
  const runs = async (orgId: string) =>
    answered(
      await call("GET", `/api/organizations/${orgId}/runs`),
      200,
      runSummaryListSchema
    );
  return {
    call,
    /** 생성으로 깨어난 Lead의 실행 시도를 기다리지 않는다. */
    async createOrganization(name: string) {
      const org = answered(
        await call("POST", "/api/organizations", { name, ...goal }),
        201,
        organizationDetailSchema
      );
      return { id: org.id, lead: leadOf(org) };
    },
    organization: async (orgId: string) =>
      answered(
        await call("GET", `/api/organizations/${orgId}`),
        200,
        organizationDetailSchema
      ),
    async say(orgId: string, body: string) {
      answered(
        await call("POST", `/api/organizations/${orgId}/messages`, { body }),
        201,
        conversationMessageSchema
      );
    },
    runs,
    newestRun: async (orgId: string) =>
      present((await runs(orgId)).at(0), "the newest run"),
    /** 재시작이 끊은 실행 시도(`old`)와 그 뒤의 실행 시도(`next`). 목록은 나중 것이 앞이다. */
    async runsAcrossRestart(orgId: string) {
      const [next, old] = await runs(orgId);
      return {
        next: present(next, "the run after the restart"),
        old: present(old, "the run the restart ended"),
      };
    },
    run: async (orgId: string, runId: string) =>
      answered(
        await call("GET", `/api/organizations/${orgId}/runs/${runId}`),
        200,
        runDetailSchema
      ),
    conversation: async (orgId: string) => [
      ...answered(
        await call("GET", `/api/organizations/${orgId}/messages`),
        200,
        conversationPageSchema
      ).messages,
      ...answered(
        await call("GET", `/api/organizations/${orgId}/queued-messages`),
        200,
        conversationMessageListSchema
      ),
    ],
    events: async (orgId: string) =>
      answered(
        await call("GET", `/api/organizations/${orgId}/events`),
        200,
        eventListSchema
      ),
  };
};
type Api = ReturnType<typeof api>;

describe("server restart recovery", () => {
  it("ends a run the server stopped during as a server restart and hands its wakes to a new run after the restart", async () => {
    const data = await testData();
    const gate = owner.gate();
    const server = await started({
      db: data.db,
      dataDir: data.dataDir,
      runtime: quietCreation(
        createScriptedRuntime({
          select: () => ({
            ...leadReplyScript,
            steps: [{ do: "hold", until: gate.wait }, ...leadReplyScript.steps],
          }),
        })
      ),
    });
    let base = server.url;
    const http = api(() => base);
    const org = await http.createOrganization("재시작 조직");
    await server.drain();
    await http.say(org.id, "재시작 뒤에도 처리해 줘");
    await heldRun(gate);
    const interrupted = await http.newestRun(org.id);

    await owner.end(server);
    const restarted = await started({ db: data.db, dataDir: data.dataDir });
    base = restarted.url;
    await restarted.drain();

    const { next, old } = await http.runsAcrossRestart(org.id);
    expect(old).toMatchObject({
      id: interrupted.id,
      status: "server_restart",
      wakeCount: 1,
    });
    expect(next).toMatchObject({ status: "completed", wakeCount: 1 });
    const [before, after] = await Promise.all([
      http.run(org.id, old.id),
      http.run(org.id, next.id),
    ]);
    expect(after.wakeReasons).toEqual(before.wakeReasons);
    expect(
      (await http.conversation(org.id)).map((m) => [
        m.author,
        m.deliveredToRunId,
      ])
    ).toEqual([
      ["owner", next.id],
      ["agent", null],
    ]);
  });

  it("recovers after the server process is killed mid-run without repeating the reply it already sent", async () => {
    const { http, org, old } = await crashAndRestart("send_message", {
      committed: async (live, orgId) =>
        (await live.conversation(orgId)).length === 1,
    });
    expect(old.error).toBe(
      "서버가 멈춰 이 실행 시도를 끝내지 못했습니다. 받은 깨우기는 다음 실행 시도가 다시 받습니다."
    );
    // 새 실행 시도는 같은 깨우기를 받아 같은 답장을 보내지만, 같은 호출 키라 이미 남긴 답장을 돌려받는다.
    const conversation = await http.conversation(org.id);
    expect(conversation).toMatchObject([
      { author: "agent", sentByRunId: old.id },
    ]);
    const replies = (await http.events(org.id)).filter(
      (e) =>
        e.type === "run.activity" &&
        e.payload.activity.source === "control_plane" &&
        e.payload.activity.activity.type === "org_tool" &&
        e.payload.activity.activity.tool === "send_message"
    );
    expect(replies.map((e) => e.payload)).toEqual([
      expect.objectContaining({ runId: old.id }),
    ]);
    expect(
      (await http.events(org.id)).filter((e) => e.type === "message.created")
    ).toHaveLength(1);
  });

  // 새 조직은 생성으로 깨어난 Lead가 곧바로 요청하고, 목표 없이 만든 예전 조직은 목표 메시지로 목표를 기록하고 요청한다.
  it.each([
    ["request_initial_approval", "awaiting_approval", false],
    ["send_message", "awaiting_approval", false],
    ["record_goal", "planning", true],
    ["request_initial_approval", "awaiting_approval", true],
  ] as const)(
    "continues the initial research approval flow after the server is killed right after %s (legacy organization: %s)",
    async (stopAfter, stageAtCrash, legacy) => {
      const ownerAuthor = legacy ? ["owner"] : [];
      const { http, org, old, next } = await crashAndRestart(stopAfter, {
        legacy,
        say: legacy ? goalMessage : undefined,
        committed: async (live, orgId) => {
          const stageMatches =
            (await live.organization(orgId)).stage === stageAtCrash;
          switch (stopAfter) {
            case "send_message":
              return (
                stageMatches &&
                (await live.conversation(orgId)).length ===
                  ownerAuthor.length + 1
              );
            case "request_initial_approval":
            case "record_goal":
              return stageMatches;
          }
        },
      });
      const detail = await http.organization(org.id);
      expect(detail).toMatchObject({
        stage: "awaiting_approval",
        goal: "음성 인식 오류율을 절반으로 줄인다",
      });
      const approvals = answered(
        await http.call("GET", `/api/organizations/${org.id}/approvals`),
        200,
        approvalSummaryListSchema
      );
      expect(approvals.map((a) => [a.kind, a.status])).toEqual([
        ["initial_research", "pending"],
      ]);
      const conversation = await http.conversation(org.id);
      expect(conversation.map((m) => m.author)).toEqual([
        ...ownerAuthor,
        "agent",
      ]);
      const reply = present(conversation.at(-1), "the reply");
      expect(reply.body).toContain("초기 연구 승인을 요청했습니다");
      const sentBy = () => {
        switch (stopAfter) {
          case "send_message":
            return old.id;
          case "request_initial_approval":
          case "record_goal":
            return next.id;
        }
      };
      expect(reply.sentByRunId).toBe(sentBy());
      const types = (await http.events(org.id)).map((e) => e.type);
      expect(types.filter((t) => t === "approval.requested")).toHaveLength(1);
      expect(
        types.filter((t) => t === "organization.goal_recorded")
      ).toHaveLength(legacy ? 1 : 0);
      expect(types).not.toContain("tool.refused");
    }
  );

  it("continues the recorded goal's approval request when a different goal message joins the redelivered wake of a legacy organization", async () => {
    const { http, org } = await crashAndRestart("record_goal", {
      legacy: true,
      say: goalMessage,
      committed: async (live, orgId) =>
        (await live.organization(orgId)).stage === "planning",
      alsoSay:
        "목표: 음성 인식 지연시간을 줄인다\n완료 기준: 지연시간 100ms 이하",
    });
    expect(await http.organization(org.id)).toMatchObject({
      stage: "awaiting_approval",
      goal: "음성 인식 오류율을 절반으로 줄인다",
    });
    const approvals = answered(
      await http.call("GET", `/api/organizations/${org.id}/approvals`),
      200,
      approvalSummaryListSchema
    );
    expect(approvals.map((a) => [a.kind, a.status])).toEqual([
      ["initial_research", "pending"],
    ]);
    // 기록하지 못한 다른 목표는 답장에서 반영하지 않았다고 밝힌다.
    const conversation = await http.conversation(org.id);
    expect(conversation.map((m) => m.author)).toEqual([
      "owner",
      "owner",
      "agent",
    ]);
    expect(conversation[2]?.body).toContain("초기 연구 승인을 요청했습니다");
    expect(conversation[2]?.body).toContain(
      "“음성 인식 지연시간을 줄인다”는 기록한 목표와 달라 반영하지 않았습니다."
    );
    const types = (await http.events(org.id)).map((e) => e.type);
    expect(
      types.filter((t) => t === "organization.goal_recorded")
    ).toHaveLength(1);
    expect(types).not.toContain("tool.refused");
  });
});

const goalMessage =
  "목표: 음성 인식 오류율을 절반으로 줄인다\n완료 기준: 공개 평가셋 WER 10% 이하";

describe("accepted steer across a restart", () => {
  it("hands a message the stopped run had accepted by steering to the run after the first restart, once, and keeps both runs' records", async () => {
    const data = await testData();
    const gate = owner.gate();
    const server = await started({
      db: data.db,
      dataDir: data.dataDir,
      runtime: quietCreation(
        createScriptedRuntime({
          select: () => ({
            ...leadReplyScript,
            steps: [{ do: "hold", until: gate.wait }, ...leadReplyScript.steps],
          }),
        })
      ),
    });
    let base = server.url;
    const http = api(() => base);
    const org = await http.createOrganization("끼워 넣기 재시작 조직");
    await server.drain();
    await http.say(org.id, "긴 일을 시작해 주세요");
    await heldRun(gate);
    const running = await http.newestRun(org.id);
    const steered = await http.call(
      "POST",
      `/api/organizations/${org.id}/messages`,
      { body: "받은 뒤 멈춤", delivery: "steer" }
    );
    expect(answered(steered, 201, conversationMessageSchema)).toMatchObject({
      delivery: "steer",
      deliveredToRunId: running.id,
    });

    await owner.end(server);
    let received: string[][] = [];
    const restarted = await started({
      db: data.db,
      dataDir: data.dataDir,
      runtime: quietCreation(
        createScriptedRuntime({
          select: (request) => {
            received.push(
              request.wakeReasons.flatMap((r) =>
                r.kind === "owner_message" ? [r.body] : []
              )
            );
            return leadReplyScript;
          },
        })
      ),
    });
    base = restarted.url;
    await restarted.drain();
    expect(received).toEqual([["긴 일을 시작해 주세요", "받은 뒤 멈춤"]]);
    const { next, old } = await http.runsAcrossRestart(org.id);
    expect(old).toMatchObject({ id: running.id, status: "server_restart" });
    expect(next).toMatchObject({ status: "completed" });
    const bodiesOf = async (runId: string) =>
      (await http.run(org.id, runId)).wakeReasons.flatMap((r) =>
        r.kind === "owner_message" ? [r.body] : []
      );
    expect(await bodiesOf(old.id)).toEqual([
      "긴 일을 시작해 주세요",
      "받은 뒤 멈춤",
    ]);
    expect(await bodiesOf(next.id)).toEqual([
      "긴 일을 시작해 주세요",
      "받은 뒤 멈춤",
    ]);
    const placed = (await http.conversation(org.id)).find(
      (m) => m.body === "받은 뒤 멈춤"
    );
    expect(placed).toMatchObject({
      deliveredToRunId: next.id,
      delivery: "next_run",
    });
    const events = await http.events(org.id);
    expect(
      events.filter((e) => e.type === "message.steered").map((e) => e.payload)
    ).toEqual([expect.objectContaining({ outcome: "accepted" })]);
    const finished = events.find(
      (e) => e.type === "run.finished" && e.payload.runId === old.id
    );
    expect(
      finished?.type === "run.finished" && finished.payload.requeuedWakeIds
    ).toHaveLength(2);
    await owner.end(restarted);
    received = [];
    const again = await started({ db: data.db, dataDir: data.dataDir });
    base = again.url;
    await again.drain();
    expect(await http.runs(org.id)).toHaveLength(3);
  });
});

/**
 * 자식 서버에서 조직을 만들고 `stopAfter` 쓰기 뒤 붙잡혔다는 자식의 알림을 받아 그 쓰기가 저장된 것을 한 번(`committed`) 확인한 뒤
 * SIGKILL하고, 같은 DB로 다시 띄워 재처리를 기다린다. `say`는 새 조직이면 생성으로 깨어난 Lead가, `legacy`면 목표 없이 만든 예전 조직의
 * Lead가 받는다. `alsoSay`는 SIGKILL 전에 보내 다시 대기한 깨우기와 한 실행 시도로 합친다.
 */
async function crashAndRestart(
  stopAfter: string,
  {
    legacy = false,
    say,
    committed,
    alsoSay,
  }: {
    legacy?: boolean;
    say?: string;
    committed: (http: Api, orgId: string) => Promise<boolean>;
    alsoSay?: string;
  }
) {
  const data = await testData();
  // 자식 서버는 이 시험의 작업 폴더를 제품 폴더로 쓴다(다시 띄운 서버가 같은 폴더의 기록을 복구한다).
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        path.join(import.meta.dirname, "fixtures/crash-server.ts"),
        data.url,
        stopAfter,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, BABOJUBOT_HOME: data.dataDir },
      }
    )
  );
  let stderr = "";
  let pendingLine = "";
  let readyUrl: string | undefined;
  let lineFailure: Error | undefined;
  let held = false;
  const startLine = owner.signal();
  const heldLine = owner.signal();
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  // 자식은 완전한 줄 둘을 쓴다: 주소(`{"url"}`), 그리고 멈출 쓰기 뒤 붙잡힌 때(`{"held"}`). 다른 줄은 그 자리에서 실패로 둔다.
  const take = (line: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      return new Error(
        `crash server wrote an unreadable line: ${JSON.stringify(line)}`,
        { cause: error }
      );
    }
    if (typeof parsed !== "object" || parsed === null)
      return new Error(
        `crash server wrote a line that is not an object: ${JSON.stringify(line)}`
      );
    if (readyUrl === undefined) {
      if (
        !("url" in parsed) ||
        typeof parsed.url !== "string" ||
        !/^https?:\/\//.test(parsed.url)
      )
        return new Error(
          `crash server's first line is not its address: ${JSON.stringify(line)}`
        );
      readyUrl = parsed.url;
      startLine.fire();
      return undefined;
    }
    if (!("held" in parsed) || parsed.held !== stopAfter)
      return new Error(
        `crash server wrote a line other than its hold after ${stopAfter}: ${JSON.stringify(line)}`
      );
    held = true;
    heldLine.fire();
    return undefined;
  };
  child.stdout.on("data", (text: string) => {
    if (lineFailure) return;
    pendingLine += text;
    for (
      let newline = pendingLine.indexOf("\n");
      newline !== -1 && !lineFailure;
      newline = pendingLine.indexOf("\n")
    ) {
      lineFailure = take(pendingLine.slice(0, newline));
      pendingLine = pendingLine.slice(newline + 1);
    }
    if (lineFailure) {
      startLine.fire();
      heldLine.fire();
    }
  });
  // 기다리던 줄 전에 출력이 끝나면 그 줄은 오지 않는다: 이미 온 온전한 줄만 받은 것으로 본다.
  child.stdout.once("end", () => {
    if (lineFailure || held) return;
    lineFailure = new ChildOutputEnded({
      code: "OUTPUT_ENDED",
      waiting:
        readyUrl === undefined
          ? "the crash server's address line"
          : `the crash server's hold after ${stopAfter}`,
      partial: pendingLine,
    });
    startLine.fire();
    heldLine.fire();
  });
  child.stderr.on("data", (text: string) => {
    stderr = (stderr + text).slice(-4000);
  });
  onTestFailed(() => {
    console.error(
      `crash server ${child.pid} when the test failed (exit code ${child.exitCode}, signal ${child.signalCode}): stderr=${JSON.stringify(stderr)}`
    );
  });
  // 띄우지 못한 실패(번호 없는 error)도 끝이다. 그 실패는 소유자의 놓기도 회차의 실패로 낸다.
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    spawnFailure?: Error;
  }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.on("error", (spawnFailure) => {
      if (child.pid === undefined)
        resolve({ code: null, signal: null, spawnFailure });
    });
  });
  const untilExit = () => owner.observe(exited, "the crash server's exit");
  // 자식은 시험이 준 외부 DB를 스스로 열고 마이그레이션한 뒤 듣는다: 제품 시작이라 그 티어 값까지 본다.
  await owner.wait(startLine.arrived, "RESTART_CRASH_READY", {
    cap: stageTierMs.boot,
    unless: untilExit(),
  });
  if (lineFailure) throw lineFailure;
  const crashUrl = present(readyUrl, "the crash server's address");
  const before = api(() => crashUrl);
  const org = legacy
    ? await statement(() => insertLegacyOrganization(data.db, "crash 조직"))
    : await before.createOrganization("crash 조직");
  if (say) await before.say(org.id, say);
  await owner.wait(heldLine.arrived, "RESTART_CRASH_HELD", {
    unless: untilExit(),
  });
  if (lineFailure) throw lineFailure;
  // 붙잡기는 쓰기 단계를 마친 다음 단계라 그 쓰기는 이미 저장됐다. 허용된 거절처럼 저장이 없는 길이면 여기서 실패한다.
  expect(await committed(before, org.id)).toBe(true);
  if (alsoSay) await before.say(org.id, alsoSay);
  child.kill("SIGKILL");
  expect(await owner.wait(untilExit(), "RESTART_CRASH_EXIT")).toEqual({
    code: null,
    signal: "SIGKILL",
  });
  const orgId = org.id;
  const server = await started({ db: data.db, dataDir: data.dataDir });
  await server.drain();
  const http = api(() => server.url);
  const { next, old } = await http.runsAcrossRestart(orgId);
  expect(old).toMatchObject({ status: "server_restart", wakeCount: 1 });
  // 새 실행 시도는 다시 대기한 깨우기와 함께, 멈춘 실행 시도가 수락한 실행 의도의 결과를 실은 복구 깨우기를 받는다.
  expect(next).toMatchObject({
    status: "completed",
    wakeCount: alsoSay ? 3 : 2,
  });
  const recovery = (await http.run(orgId, next.id)).wakeReasons.find(
    (r) => r.kind === "intent_recovery"
  );
  expect(recovery).toMatchObject({ interruptedRunId: old.id });
  expect(
    recovery?.kind === "intent_recovery" &&
      recovery.intents.map((i) => [i.tool, i.outcome.status])
  ).toContainEqual([stopAfter, "completed"]);
  return { http, org: { id: orgId }, next, old };
}

describe("demo Lead flows across a restart right after a stage-changing write", () => {
  /**
   * Lead의 다음 실행 시도를 `stopAfter` 쓰기 뒤에 멈추고 `trigger`로 깨운 뒤, 서버를 정상 종료하고 같은 DB로 다시 띄워
   * 재처리를 끝낸다. 다시 띄운 서버의 API를 돌려준다.
   */
  async function restartAfter(
    t: ServedTest,
    agents: ReturnType<typeof scriptedAgents>,
    leadId: string,
    stopAfter: Parameters<typeof writes>[0],
    trigger: () => Promise<void>
  ) {
    const gate = owner.gate();
    agents.queue(leadId, (request) =>
      holdAfter(defaultScriptSelector(request), writes(stopAfter), gate.wait)
    );
    await trigger();
    await heldRun(gate);
    await t.stopServer();
    const restarted = await started({
      db: t.db,
      dataDir: t.dataDir,
      runtime: agents.runtime,
    });
    await restarted.drain();
    return api(() => restarted.url);
  }
  const replies = async (http: Api, orgId: string) =>
    (await http.conversation(orgId))
      .filter((m) => m.author === "agent")
      .map((m) => m.body);

  it("resubmits a rejected initial research request once", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const before = api(() => t.baseUrl);
    const org = await before.createOrganization("재요청 조직");
    await t.drain();
    const first = only(
      answered(
        await before.call("GET", `/api/organizations/${org.id}/approvals`),
        200,
        approvalSummaryListSchema
      ),
      "the initial approval request"
    );

    const http = await restartAfter(
      t,
      agents,
      org.lead.id,
      "request_initial_approval",
      async () => {
        answered(
          await before.call(
            "POST",
            `/api/organizations/${org.id}/approvals/${first.id}/decision`,
            { decision: "reject", note: "데이터셋을 정해 주세요" }
          ),
          200,
          approvalSchema
        );
      }
    );
    const { next, old } = await http.runsAcrossRestart(org.id);
    expect([old.status, next.status]).toEqual(["server_restart", "completed"]);
    expect((await http.organization(org.id)).stage).toBe("awaiting_approval");
    const approvals = answered(
      await http.call("GET", `/api/organizations/${org.id}/approvals`),
      200,
      approvalSummaryListSchema
    );
    expect(approvals.map((a) => a.status).sort()).toEqual([
      "pending",
      "rejected",
    ]);
    const answers = await replies(http, org.id);
    expect(answers).toHaveLength(2);
    expect(answers[1]).toContain("사유를 반영해 계획을 다시 제출했습니다");
    expect((await http.events(org.id)).map((e) => e.type)).not.toContain(
      "tool.refused"
    );
  });

  it("finishes a result submission once", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const before = api(() => t.baseUrl);
    const org = await serverHelpers(() => t).researching(agents, "제출 조직");
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: {
          title: "오류 유형 분류",
          assigneeAgentId: org.workers[0].id,
        },
      })
    );
    await before.say(org.id, "작업을 맡겨 주세요");
    await t.drain();

    const http = await restartAfter(
      t,
      agents,
      org.lead.id,
      "submit_result",
      () => before.say(org.id, "결과 제출 부탁해요")
    );
    const { next, old } = await http.runsAcrossRestart(org.id);
    expect([old.status, next.status]).toEqual(["server_restart", "completed"]);
    expect((await http.organization(org.id)).stage).toBe("result_review");
    const submissions = answered(
      await http.call("GET", `/api/organizations/${org.id}/results`),
      200,
      resultSubmissionSummaryListSchema
    );
    expect(submissions).toHaveLength(1);
    expect((await replies(http, org.id)).at(-1)).toContain(
      "근거 산출물 1개와 함께 제출했습니다"
    );
    expect((await http.events(org.id)).map((e) => e.type)).not.toContain(
      "tool.refused"
    );
  });
});

// 이 서버가 모르는 실행이 도는 동안에는 그 에이전트의 깨우기를 처리할 수 없다.
it("fails a drain with the agents whose wakes this server cannot handle", async () => {
  const round = testedRound(owner, realClock, "process");
  const t = await serveTest(round.owner);
  const http = api(() => t.baseUrl);
  const left = await statement(() => leftRunning(t.db, 0));
  await http.say(left.organizationId, "실행 중에 보낸 메시지");
  const undrained = failureOf(WatchedWorkFailure, {
    detail: { code: "WAKES_LEFT", agentIds: [left.leadId] },
  });
  await expect(t.drain()).rejects.toEqual(undrained);
  await expect(round.cleanup("failed")()).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "SERVER_DRAIN" },
      cause: undrained,
    })
  );
});

describe("server start recovery barrier", () => {
  it("starts no run and publishes nothing until every interrupted run is saved, then publishes the ends before any run starts", async () => {
    const data = await testData();
    const early = await statement(() => leftRunning(data.db, 0));
    const late = await statement(() => leftRunning(data.db, 1));
    const runtime = countingRuntime();
    // 뒤쪽 실행 시도의 행을 붙잡아 그 복구 저장을 늦춘다. 붙잡기(gate)는 정리가 기다리기 전에 열려 트랜잭션이 끝난다.
    const held = owner.gate();
    let base = "";
    const http = api(() => base);
    const holding = owner.acquire(
      () => holdRow(data.db, late.runId, held),
      "ends by itself",
      "the row hold"
    );
    await owner.wait(held.arrived, "RESTART_ROW_HELD", { unless: holding });
    // 서버는 복구가 끝나기 전에 듣기 시작하므로, 시험이 넣은 서버가 듣기 시작한 것을 보고 그 주소를 읽는다(소유자의 신호).
    const listening = owner.signal();
    const listener = createServer();
    listener.once("listening", listening.fire);
    const starting = acquireServer(owner, {
      db: data.db,
      dataDir: data.dataDir,
      runtime: runtime.adapter,
      server: listener,
    });
    // 듣기는 제품 시작 안이라 그 티어 값까지 본다.
    await owner.wait(listening.arrived, "RESTART_LISTENING", {
      cap: stageTierMs.boot,
      unless: starting,
    });
    base = listeningUrl(listener);
    // 복구는 하나씩 차례로 저장하므로, 뒤쪽이 붙잡은 행을 기다리면 앞쪽은 이미 저장됐다(발행은 장벽 뒤라 알리는 Event가 없다).
    await lockWaiting(owner, "RESTART_EARLY_SAVED", data.db, { count: 1 });
    expect(await statement(() => runStatus(data.db, early.runId))).toBe(
      "server_restart"
    );
    const stream = await listen(base);
    // 다른 시작 경로: 앞쪽이 복구된 조직에 사용자가 메시지를 보낸다. 저장은 되지만 실행 시도는 아직 시작하지 않는다.
    await http.say(early.organizationId, "복구 중에 보낸 메시지");
    // 시간을 기다리지 않는다. 복구가 끝나기 전의 촉진은 응답 전에 그 자리에서 버려지고(`kick`), 메시지의 Event는 응답 전에
    // 나간다. 그래서 응답과 이 연결의 순서 표시 뒤에 보면 이 요청이 남긴 것은 모두 보인다. 붙잡아 둔 뒤쪽 복구는
    // `held`가 열기 전에는 끝나지 않으므로, 그 알림도 이때까지 나갈 수 없다.
    const beforeRecovery = await stream.received();
    expect(runtime.executions()).toEqual([]);
    expect(beforeRecovery.events.map((event) => event.type)).toEqual([
      "message.created",
    ]);
    expect(await statement(() => runStatus(data.db, late.runId))).toBe(
      "running"
    );
    held.open();
    // 잠금을 쥔 트랜잭션이 끝나야(commit) 뒤쪽 복구 저장이 이어진다.
    await owner.within(holding, "RESTART_ROW_RELEASED");
    const running = await owner.within(starting, "SERVER_START");
    await running.drain();
    const afterRecovery = await stream.received();
    await owner.end(stream);

    expect(runtime.executions().sort()).toEqual(
      [early.leadId, late.leadId].sort()
    );
    const types = afterRecovery.events.map((e) => e.type);
    const finished = types.flatMap((type, at) =>
      type === "run.finished" ? [at] : []
    );
    expect(finished).toHaveLength(4);
    // 복구된 두 실행의 끝이 복구 뒤 첫 Event들이다(그 앞에는 대화 메시지만 있다).
    for (const type of types.slice(0, finished[1]))
      expect(["message.created", "run.finished"]).toContain(type);
    expect(
      (await http.runs(early.organizationId)).map((r) => [
        r.status,
        r.wakeCount,
      ])
    ).toEqual([
      ["completed", 2],
      ["server_restart", 1],
    ]);
  });

  it("starts no run when a later recovery save fails, and the next start ends only the rest", async () => {
    const data = await testData();
    const early = await statement(() => leftRunning(data.db, 0));
    const late = await statement(() => leftRunning(data.db, 1));
    const runtime = countingRuntime();
    const runEnd = await statement(() => failRunEnd(data.db, late.runId));
    // 거절을 기대한다(뒤쪽 복구 저장이 실패한다). 실패한 시작의 끝은 제품이 알린 끄기로 확인한다.
    const refused = await owner.rejection(
      acquireServer(
        owner,
        { db: data.db, dataDir: data.dataDir, runtime: runtime.adapter },
        { what: "the server whose start should fail", startMayFail: true }
      ),
      "SERVER_START"
    );
    expect(await databaseRefusal(Promise.reject(refused))).toEqual({
      code: "P0001",
      constraint: undefined,
      table: undefined,
      column: undefined,
    });
    expect(await statement(() => runStatus(data.db, early.runId))).toBe(
      "server_restart"
    );
    expect(await statement(() => runStatus(data.db, late.runId))).toBe(
      "running"
    );
    expect(runtime.executions()).toEqual([]);
    expect(await statement(() => runEnd.failed())).toBe(1);

    await statement(() => runEnd.remove());
    const server = await started({
      db: data.db,
      dataDir: data.dataDir,
      runtime: runtime.adapter,
    });
    await server.drain();
    const http = api(() => server.url);
    expect(await statement(() => runStatus(data.db, late.runId))).toBe(
      "server_restart"
    );
    expect(runtime.executions().sort()).toEqual(
      [early.leadId, late.leadId].sort()
    );
    expect(
      (await http.events(early.organizationId)).filter(
        (e) => e.type === "run.finished" && e.payload.runId === early.runId
      )
    ).toHaveLength(1);
  });

  async function runStatus(db: Database, runId: string) {
    const { rows } = await db.execute<{ status: string }>(
      `select status from runs where id = '${runId}'`
    );
    return rows[0]?.status;
  }
});

const source = { newId: randomUUID, now: () => new Date() };

/** `at`번째 조직을 만들고 그 Lead의 생성 깨우기를 실행 중인 실행 시도로 남긴다. 서버가 멈춰 남긴 실행 시도와 같다. */
async function leftRunning(db: Database, at: number) {
  const creation = unkickedCreation(at);
  await insertOrganizationCreation(db, creation);
  const lead = leadOf(creation);
  const claimed = await claimNextRun(db, lead.id, {
    tokenDigest: randomUUID(),
    source,
  });
  return {
    organizationId: lead.organizationId,
    leadId: lead.id,
    runId: present(claimed, "the claimed creation run").run.id,
  };
}

function countingRuntime() {
  const inner = createScriptedRuntime({ select: () => idle });
  const executions: string[] = [];
  return {
    executions: () => [...executions],
    adapter: {
      ...inner,
      execute: (request, control) => {
        executions.push(request.identity.agentId);
        return inner.execute(request, control);
      },
    } satisfies RuntimeAdapter,
  };
}

function holdRow(
  db: Database,
  runId: string,
  gate: { wait: (signal: AbortSignal) => Promise<void> }
) {
  return db.transaction(async (tx) => {
    await tx.execute(`select id from runs where id = '${runId}' for update`);
    await gate.wait(neverAborted);
  });
}

/** 서버가 듣기 시작한 뒤에 부르므로 다시 시도하지 않는 `openEventStream`을 쓴다. */
function listen(base: string) {
  return openEventStream(owner, base.replace(/^http/, "ws") + eventStreamPath);
}
