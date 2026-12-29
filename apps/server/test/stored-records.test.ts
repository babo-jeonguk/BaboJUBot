import {
  approvalSchema,
  approvalSummaryListSchema,
  organizationDashboardSchema,
  eventListSchema,
  organizationDetailSchema,
  organizationListSchema,
  organizationSchema,
  runDetailSchema,
  runSummaryListSchema,
} from "@babojubot/contracts";
import {
  only,
  present,
  ofKind,
  answered,
  type Reply,
} from "@babojubot/contracts/testing";
import { expectStored, setStoredJson, storedRows } from "@babojubot/db/testing";
import { testFolders } from "@babojubot/process/testing";
import { watchDiagnostics } from "@babojubot/process/test-support";
import { expect, it } from "vitest";
import {
  leadOf,
  idle,
  proposeScript,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import { serveTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험이 저장된 기록을 직접 바꾸거나 읽는 문장 하나가 끝나기까지. */
    STORED_RECORDS_DB: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
const statement = <T>(work: () => Promise<T>) =>
  owner.step("STORED_RECORDS_DB", work);

/** 깨진 기록에만 있는 글. 답과 서버 기록 어디에도 나오면 안 된다. */
const storedText = "stored-only-text";

/** 이제부터 서버가 내는 진단. */
const watchServer = () => watchDiagnostics(owner, "info", "warn", "error");
const brokenRows = (watched: ReturnType<typeof watchServer>) =>
  watched
    .seen()
    .filter((line) => line.event === "db.stored-contract-broken")
    .map((line) => line.fields);

function expectInternal(reply: Reply) {
  expect(reply).toEqual({ status: 500, body: { error: { code: "internal" } } });
}

/** 승인 요청을 하나 올린 조직 둘. */
async function twoOrganizations() {
  const agents = scriptedAgents({ created: proposeScript });
  const t = await serveTest(owner, { runtime: agents.runtime });
  const h = serverHelpers(() => t);
  const request = (path: string) => t.request("GET", path);
  const made = async (name: string) => {
    const created = await h.create(name);
    const { id } = created;
    const base = `/api/organizations/${id}`;
    const approval = only(
      await h.get(`${base}/approvals`, approvalSummaryListSchema),
      "the Lead's approval request"
    );

    return { id, base, approval, lead: leadOf(created) };
  };
  return {
    t,
    h,
    agents,
    request,
    broken: await made("깨진 기록"),
    other: await made("다른 조직"),
  };
}

const brokenProposals = [
  { what: "a value that is no proposal", proposal: { note: storedText } },
  {
    what: "the proposal of the other kind",
    proposal: {
      role: "researcher",
      label: storedText,
      files: [],
    },
  },
];
for (const { what, proposal } of brokenProposals)
  it(`keeps an approval request with ${what} in the list, and fails only its detail and its decision`, async () => {
    const { t, h, request, broken, other } = await twoOrganizations();
    const list = await request(`${broken.base}/approvals`);
    const inbox = await request("/api/inbox");
    await statement(() =>
      setStoredJson(
        t.db,
        { table: "approvals", id: broken.approval.id, column: "proposal" },
        proposal
      )
    );
    const before = await statement(() => storedRows(t.db));
    const watched = watchServer();

    expect(await request(`${broken.base}/approvals`)).toEqual(list);
    expect(await request("/api/inbox")).toEqual(inbox);
    const detail = `${broken.base}/approvals/${broken.approval.id}`;
    expectInternal(await request(detail));
    for (const body of [
      { decision: "approve" },
      { decision: "reject", note: "다시" },
    ])
      expectInternal(await t.request("POST", `${detail}/decision`, body));
    await t.drain();
    expectStored(
      "deciding a broken approval request",
      before,
      await statement(() => storedRows(t.db))
    );

    expect(brokenRows(watched)).toEqual(
      Array.from({ length: 3 }, () => ({
        table: "approvals",
        id: broken.approval.id,
        reading: "approval",
      }))
    );
    expect(watched.text()).not.toContain(storedText);
    answered(
      await t.request(
        "POST",
        `${other.base}/approvals/${other.approval.id}/decision`,
        { decision: "approve" }
      ),
      200,
      approvalSchema
    );
    await t.drain();
    expect(await h.eventsOf(other.id)).toContainEqual(
      expect.objectContaining({ type: "approval.decided" })
    );
  });

it("fails a decided approval request whose chosen workers are broken, and still lists it", async () => {
  const { t, request, broken } = await twoOrganizations();
  const detail = `${broken.base}/approvals/${broken.approval.id}`;
  answered(
    await t.request("POST", `${detail}/decision`, { decision: "approve" }),
    200,
    approvalSchema
  );
  await t.drain();
  const list = await request(`${broken.base}/approvals`);
  await statement(() =>
    setStoredJson(
      t.db,
      { table: "approvals", id: broken.approval.id, column: "decided_workers" },
      [{ agentId: storedText }]
    )
  );
  const watched = watchServer();
  expectInternal(await request(detail));
  expect(await request(`${broken.base}/approvals`)).toEqual(list);
  expect(watched.text()).not.toContain(storedText);
});

it("fails only the requests that show a broken Event, and keeps recording and showing the rest", async () => {
  const { t, h, agents, request, broken, other } = await twoOrganizations();
  const events = await h.eventsOf(broken.id);
  const started = present(
    events.find((e) => e.type === "run.started"),
    "the Event of the started run"
  );

  const { runId } = started.payload;
  const runs = await request(`${broken.base}/runs`);
  // `run.started`의 payload 자리에 다른 Event의 옳은 payload를 둔다.
  await statement(() =>
    setStoredJson(
      t.db,
      { table: "events", id: started.id, column: "payload" },
      { by: "owner", stage: "planning", note: storedText }
    )
  );
  const watched = watchServer();

  expectInternal(await request(`${broken.base}/events`));
  expectInternal(await request(`${broken.base}/runs/${runId}`));
  expectInternal(await request(`${broken.base}/dashboard?timeZone=UTC`));
  expect(watched.text()).not.toContain(storedText);
  expect(brokenRows(watched)).toEqual(
    Array.from({ length: 3 }, () => ({
      table: "events",
      id: started.id,
      reading: "event",
    }))
  );

  expect(await request(`${broken.base}/runs`)).toEqual(runs);
  answered(await request("/api/organizations"), 200, organizationListSchema);
  answered(
    await request(`${other.base}/dashboard?timeZone=UTC`),
    200,
    organizationDashboardSchema
  );
  await h.eventsOf(other.id);

  const live = await t.subscribe({
    kind: "organization",
    organizationId: broken.id,
  });
  agents.queue(broken.lead.id, idle);
  await h.say(broken.id, "계속해 주세요");
  await t.drain();
  const latest = present(
    answered(
      await request(`${broken.base}/runs`),
      200,
      runSummaryListSchema
    )[0],
    "the newest run"
  );
  expect(latest.id).not.toBe(runId);
  answered(
    await request(`${broken.base}/runs/${latest.id}`),
    200,
    runDetailSchema
  );
  expect((await live.received()).events).toContainEqual(
    expect.objectContaining({ type: "run.finished" })
  );

  await statement(() =>
    setStoredJson(
      t.db,
      { table: "events", id: started.id, column: "payload" },
      started.payload
    )
  );
  expect(
    answered(
      await request(`${broken.base}/events`),
      200,
      eventListSchema
    ).slice(0, events.length)
  ).toEqual(events);
});

it("reads Events written before later fields existed exactly as they were stored", async () => {
  const { t, h, request, broken } = await twoOrganizations();
  const policy = `${broken.base}/approval-policy`;
  answered(
    await t.request("PUT", policy, { addWorker: true, publishToGitHub: false }),
    200,
    organizationSchema
  );
  const events = await h.eventsOf(broken.id);
  const created = present(
    events.find((e) => e.type === "organization.created"),
    "the creation Event"
  );
  const changed = present(
    events.find((e) => e.type === "organization.approval_policy_changed"),
    "the policy change Event"
  );
  const old = [
    {
      event: created,
      payload: {
        name: "예전 조직",
        stage: "goal_setting",
        leadAgentId: broken.lead.id,
      },
    },
    {
      event: changed,
      payload: {
        by: "owner",
        previous: { addWorker: false },
        policy: { addWorker: true },
      },
    },
  ];
  for (const { event, payload } of old) {
    await statement(() =>
      setStoredJson(
        t.db,
        { table: "events", id: event.id, column: "payload" },
        payload
      )
    );
  }
  const reply = await request(`${broken.base}/events`);
  expect(reply.status).toBe(200);
  expect(reply.body).toEqual(
    events.map((event) => ({
      ...event,
      payload:
        old.find((o) => o.event.id === event.id)?.payload ?? event.payload,
    }))
  );
});

it("reads and decides approval requests written before providers, heartbeats and proposed criteria existed", async () => {
  const { t, h, request, broken } = await twoOrganizations();
  const detail = `${broken.base}/approvals/${broken.approval.id}`;
  const requested = ofKind(
    answered(await request(detail), 200, approvalSchema),
    "initial_research",
    "the approval request"
  );

  const {
    completionCriteriaProposed: _proposed,
    team,
    ...proposal
  } = requested.proposal;
  const old = {
    ...proposal,
    team: team.map(({ role, label, count, files }) => ({
      role,
      label,
      count,
      files,
    })),
  };
  const at = { table: "approvals", id: broken.approval.id };
  await statement(() =>
    setStoredJson(t.db, { ...at, column: "proposal" }, old)
  );
  expect((await request(detail)).body).toEqual({ ...requested, proposal: old });

  answered(
    await t.request("POST", `${detail}/decision`, { decision: "approve" }),
    200,
    approvalSchema
  );
  await t.drain();
  const workers = (
    await h.get(broken.base, organizationDetailSchema)
  ).agents.filter((a) => a.role === "worker");
  expect(workers).toHaveLength(2);
  // 고른 작업자를 적기 전에 승인한 요청에는 그 칸이 없다.
  await statement(() =>
    t.db.execute(
      `update approvals set decided_workers = null where id = '${broken.approval.id}'`
    )
  );
  expect((await request(detail)).body).toMatchObject({
    status: "approved",
    proposal: old,
    decidedWorkers: null,
  });
});

it("reads usage stored before cache and cost were reported as unreported, not as zero", async () => {
  const { t, request, broken } = await twoOrganizations();
  const runs = answered(
    await request(`${broken.base}/runs`),
    200,
    runSummaryListSchema
  );
  const { id } = only(runs, "the creation run");
  const usage = async () => request(`${broken.base}/runs/${id}`);
  const at = { table: "runs", id, column: "usage" };
  await statement(() =>
    setStoredJson(t.db, at, { inputTokens: 12, outputTokens: 3 })
  );
  expect(answered(await usage(), 200, runDetailSchema).usage).toEqual({
    inputTokens: 12,
    outputTokens: 3,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: null,
  });
  await statement(() => setStoredJson(t.db, at, { inputTokens: storedText }));
  const watched = watchServer();
  expectInternal(await usage());
  expect(watched.text()).not.toContain(storedText);
});
