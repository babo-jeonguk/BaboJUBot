import { randomUUID } from "node:crypto";
import {
  conversationMessageSchema,
  eventListSchema,
  organizationDetailSchema,
  organizationSchema,
  providerSettingsSchema,
  runSummaryListSchema,
} from "@babojubot/contracts";
import { toolListReplySchema, toolRefusalReplySchema } from "./mcp-replies.ts";
import { only, present, answered } from "@babojubot/contracts/testing";
import { expect, it, vi } from "vitest";
import {
  answerOf,
  acquireServer,
  fakeClock,
  neverAborted,
  serveTest,
} from "./support.ts";
import { listCompactionCandidates } from "@babojubot/db";
import { setStoredJson } from "@babojubot/db/testing";
import { testFolders } from "@babojubot/process/testing";
import { relayIdentityHeaders } from "@babojubot/runtime";
import { leadOf, idle, scriptedAgents, serverHelpers } from "./scenarios.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 대역의 압축 처리가 시작되기까지. */
    COMPACTION_STARTED: Record<string, never>;
    /** 다른 조직의 압축 처리가 시작되기까지. */
    COMPACTION_SECOND_ADMITTED: Record<string, never>;
    /** 저장된 세션을 읽거나 바꾸는 문장 하나가 끝나기까지. */
    COMPACTION_SESSIONS_READ: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

function reservationNow(
  scenario: "stopped" | "expired" | "ordinary-run"
): Date {
  switch (scenario) {
    case "expired":
      return new Date("2026-01-01T01:00:00Z");
    case "stopped":
    case "ordinary-run":
      return new Date("2026-01-01T00:54:00Z");
  }
}
it("persists compaction settings with provider defaults and rejects invalid ranges", async () => {
  const t = await serveTest(owner);
  const before = answered(
    await t.request("GET", "/api/providers"),
    200,
    providerSettingsSchema
  );
  expect(before.compaction).toEqual({
    thresholdTokens: 400000,
    ratio: 0.9,
  });
  const defaults = {
    leadDefault: before.leadDefault,
    workerDefault: before.workerDefault,
  };
  answered(
    await t.request("PUT", "/api/providers/defaults", {
      ...defaults,
      compaction: { thresholdTokens: 50000, ratio: 0.5 },
    }),
    200,
    providerSettingsSchema
  );
  const compactionNow = async () =>
    answered(
      await t.request("GET", "/api/providers"),
      200,
      providerSettingsSchema
    ).compaction;
  expect(await compactionNow()).toEqual({
    thresholdTokens: 50000,
    ratio: 0.5,
  });
  for (const compaction of [
    { thresholdTokens: 49999, ratio: 0.9 },
    { thresholdTokens: 1000001, ratio: 0.9 },
    { thresholdTokens: 400000, ratio: 0.96 },
    { thresholdTokens: "", ratio: 0.9 },
    { thresholdTokens: 400000, ratio: null },
  ]) {
    const refused = await t.request("PUT", "/api/providers/defaults", {
      ...defaults,
      compaction,
    });
    expect(refused).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
  }
  expect(await compactionNow()).toEqual({
    thresholdTokens: 50000,
    ratio: 0.5,
  });
});
it("compacts a due paused session without creating a run or activity and denies all maintenance tool calls", async () => {
  const { createScriptedRuntime } = await import("@babojubot/runtime");
  let now = new Date("2026-01-01T00:00:00Z"),
    calls = 0;
  const maintenanceReplies: Awaited<ReturnType<typeof answerOf>>[] = [];
  const placedIn: string[] = [];
  const inner = createScriptedRuntime();
  const t = await serveTest(owner, {
    now: () => now,
    runtime: {
      ...inner,
      capabilities: { ...inner.capabilities, precompact: true },
      async execute(input, control) {
        const response = await fetch(
          new URL("/api/tools/mcp", input.access.toolsBaseUrl),
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${input.access.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
              params: {},
            }),
            signal: control.signal,
          }
        );
        await response.text();
        return {
          stopReason: "completed",
          error: null,
          summary: null,
          usage: null,
          nextSession: { id: "saved-session" },
          sessionMaintenance: {
            tokens: 400000,
            lastRequestAt: now.toISOString(),
            ttlMs: 3600000,
          },
        };
      },
      async precompact(input, signal) {
        calls++;
        placedIn.push(input.execution);
        const invoke = async (method: string, params: unknown) =>
          fetch(new URL("/api/tools/mcp", input.access.toolsBaseUrl), {
            method: "POST",
            headers: {
              authorization: `Bearer ${input.access.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            signal,
          });
        maintenanceReplies.push(
          await answerOf(await invoke("tools/list", {})),
          await answerOf(
            await invoke("tools/call", {
              name: "get_run_context",
              arguments: {},
            })
          )
        );
        return { ok: true, nextSession: input.session };
      },
    },
  });
  const org = answered(
    await t.request("POST", "/api/organizations", {
      name: "압축 검사",
      goal: "검증",
      completionCriteria: "확인",
    }),
    201,
    organizationDetailSchema
  );
  await t.drain();
  answered(
    await t.request("POST", `/api/organizations/${org.id}/pause`, {}),
    200,
    organizationSchema
  );
  const runs = await t.request("GET", `/api/organizations/${org.id}/runs`);
  answered(runs, 200, runSummaryListSchema);
  const events = await t.request("GET", `/api/organizations/${org.id}/events`);
  answered(events, 200, eventListSchema);
  now = new Date("2026-01-01T00:53:59Z");
  await t.tickCompactions();
  expect(calls).toBe(0);
  now = new Date("2026-01-01T00:54:00Z");
  await t.tickCompactions();
  expect(calls).toBe(1);
  expect(placedIn).toEqual(["host"]);
  expect(maintenanceReplies).toHaveLength(2);
  const [toolList, call] = maintenanceReplies;
  const denied = present(call, "the answer to the tool call");
  expect(
    answered(
      present(toolList, "the answer to the tool list"),
      200,
      toolListReplySchema
    ).result.tools.map((tool) => tool.name)
  ).toContain("get_run_context");
  answered(denied, 200, toolRefusalReplySchema);
  expect(denied.body).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ error: { code: "forbidden" } }),
        },
      ],
      structuredContent: { error: { code: "forbidden" } },
    },
  });
  expect(
    (await t.request("GET", `/api/organizations/${org.id}/runs`)).body
  ).toEqual(runs.body);
  expect(
    (await t.request("GET", `/api/organizations/${org.id}/events`)).body
  ).toEqual(events.body);
  await t.tickCompactions();
  expect(calls).toBe(1);
});
it("keeps a normal wake pending while compaction owns the session and uses the compacted session afterward", async () => {
  const { createScriptedRuntime } = await import("@babojubot/runtime");
  const inner = createScriptedRuntime();
  let now = new Date("2026-01-01T00:00:00Z"),
    runs = 0,
    resumed: unknown;
  const began = owner.signal();
  const done = owner.gate();
  const t = await serveTest(owner, {
    now: () => now,
    runtime: {
      ...inner,
      capabilities: { ...inner.capabilities, precompact: true },
      async execute(input) {
        runs++;
        if (runs === 2) resumed = input.previousSession;
        return {
          stopReason: "completed",
          error: null,
          summary: null,
          usage: null,
          nextSession: { id: "saved" },
          ...(runs === 1
            ? {
                sessionMaintenance: {
                  tokens: 400000,
                  lastRequestAt: now.toISOString(),
                  ttlMs: 3600000,
                },
              }
            : {}),
        };
      },
      async precompact() {
        began.fire();
        await done.wait(neverAborted);
        return { ok: true, nextSession: { id: "saved", compacted: true } };
      },
    },
  });
  const org = answered(
    await t.request("POST", "/api/organizations", {
      name: "경쟁",
      goal: "검증",
      completionCriteria: "확인",
    }),
    201,
    organizationDetailSchema
  );
  await t.drain();
  now = new Date("2026-01-01T00:54:00Z");
  const tick = t.startCompactionTick();
  // 붙잡은 압축을 푼 뒤에 다음 실행 시도를 본다.
  await owner.wait(began.arrived, "COMPACTION_STARTED", { unless: tick });
  const lead = await t.watchAgent(leadOf(org).id);
  answered(
    await t.request("POST", `/api/organizations/${org.id}/messages`, {
      body: "계속",
    }),
    201,
    conversationMessageSchema
  );
  // 메시지의 촉진을 처리한 뒤에 본다. 압축 중이면 실행 시도를 시작하지 않고 처리가 끝난다.
  await lead.handled();
  expect(runs).toBe(1);
  done.open();
  await owner.within(tick, "SERVER_COMPACTION_TICK");
  await t.drain();
  expect(runs).toBe(2);
  expect(resumed).toEqual({ id: "saved", compacted: true });
});
it.each([
  ["had not finished", { ok: false, nextSession: null }, { id: "saved" }],
  [
    "had already finished",
    { ok: true, nextSession: { id: "saved", compacted: true } },
    { id: "saved", compacted: true },
  ],
] as const)(
  "ends a compaction at the time limit and the waiting wake resumes the reported session: %s",
  async (_label, reported, expected) => {
    const { createScriptedRuntime } = await import("@babojubot/runtime");
    const inner = createScriptedRuntime();
    let now = new Date("2026-01-01T00:00:00Z"),
      runs = 0,
      resumed: unknown,
      compacting: AbortSignal | undefined;
    const began = owner.signal();
    // 본문은 이 gate를 열지 않는다: 압축은 제품의 시한 멈춤(abort)으로 끝난다.
    const unheld = owner.gate();
    const t = await serveTest(owner, {
      now: () => now,
      runtime: {
        ...inner,
        capabilities: { ...inner.capabilities, precompact: true },
        async execute(input) {
          runs++;
          if (runs === 2) resumed = input.previousSession;
          return {
            stopReason: "completed",
            error: null,
            summary: null,
            usage: null,
            nextSession: { id: "saved" },
            ...(runs === 1
              ? {
                  sessionMaintenance: {
                    tokens: 400000,
                    lastRequestAt: now.toISOString(),
                    ttlMs: 3600000,
                  },
                }
              : {}),
          };
        },
        async precompact(_input, signal) {
          compacting = signal;
          began.fire();
          await Promise.race([
            new Promise((resolve) =>
              signal.addEventListener("abort", resolve, { once: true })
            ),
            unheld.wait(neverAborted),
          ]);
          return reported;
        },
      },
    });
    const org = answered(
      await t.request("POST", "/api/organizations", {
        name: "멈춘 압축",
        goal: "검증",
        completionCriteria: "확인",
      }),
      201,
      organizationDetailSchema
    );
    await t.drain();
    now = new Date("2026-01-01T00:54:00Z");
    // 압축 시한 확인(250ms 간격의 setInterval)을 시험이 돌린다. 제품에서 setInterval은 주기 확인만 쓰고, 그 밖의 타이머는 실제 시간 그대로다.
    fakeClock(owner, { toFake: ["setInterval", "clearInterval"] });
    const tick = t.startCompactionTick();
    await owner.wait(began.arrived, "COMPACTION_STARTED", { unless: tick });
    const lead = await t.watchAgent(leadOf(org).id);
    answered(
      await t.request("POST", `/api/organizations/${org.id}/messages`, {
        body: "계속",
      }),
      201,
      conversationMessageSchema
    );
    await lead.handled();
    expect(runs).toBe(1);
    now = new Date("2026-01-01T01:08:59Z");
    // 시한 전 시각을 본 확인은 압축을 멈추지 않는다. 시한 판단은 확인 안에서 바로 하므로 확인을 돌린 직후에 본다.
    vi.advanceTimersByTime(250);
    expect(compacting?.aborted).toBe(false);
    expect(runs).toBe(1);
    now = new Date("2026-01-01T01:09:00Z");
    vi.advanceTimersByTime(250);
    expect(compacting?.aborted).toBe(true);
    vi.useRealTimers();
    await owner.within(tick, "SERVER_COMPACTION_TICK");
    await t.drain();
    expect(runs).toBe(2);
    expect(resumed).toEqual(expected);
  }
);
it.each(["expired", "stopped", "ordinary-run"] as const)(
  "does not compact a %s reservation",
  async (scenario) => {
    const { createScriptedRuntime } = await import("@babojubot/runtime");
    const inner = createScriptedRuntime();
    let now = new Date("2026-01-01T00:00:00Z"),
      calls = 0,
      runs = 0;
    const t = await serveTest(owner, {
      now: () => now,
      runtime: {
        ...inner,
        capabilities: { ...inner.capabilities, precompact: true },
        async execute() {
          runs++;
          return {
            stopReason: "completed",
            error: null,
            summary: null,
            usage: null,
            nextSession: { id: "saved" },
            ...(runs === 1
              ? {
                  sessionMaintenance: {
                    tokens: 400000,
                    lastRequestAt: now.toISOString(),
                    ttlMs: 3600000,
                  },
                }
              : {}),
          };
        },
        async precompact(input) {
          calls++;
          return { ok: true, nextSession: input.session };
        },
      },
    });
    const org = answered(
      await t.request("POST", "/api/organizations", {
        name: "예약",
        goal: "검증",
        completionCriteria: "확인",
      }),
      201,
      organizationDetailSchema
    );
    await t.drain();
    if (scenario === "stopped")
      answered(
        await t.request("POST", `/api/organizations/${org.id}/stop`, {}),
        200,
        organizationSchema
      );
    if (scenario === "ordinary-run") {
      answered(
        await t.request("POST", `/api/organizations/${org.id}/messages`, {
          body: "계속",
        }),
        201,
        conversationMessageSchema
      );
      await t.drain();
    }
    now = reservationNow(scenario);
    await t.tickCompactions();
    expect(calls).toBe(0);
  }
);
it("does not compact a session of a completed organization", async () => {
  const agents = scriptedAgents();
  let now = new Date("2026-01-01T00:00:00Z");
  const targets: string[] = [];
  const t = await serveTest(owner, {
    now: () => now,
    runtime: {
      ...agents.runtime,
      capabilities: { ...agents.runtime.capabilities, precompact: true },
      async execute(input, control) {
        return {
          ...(await agents.runtime.execute(input, control)),
          nextSession: { id: "saved" },
          sessionMaintenance: {
            tokens: 400000,
            lastRequestAt: now.toISOString(),
            ttlMs: 3600000,
          },
        };
      },
      async precompact(input) {
        targets.push(input.organizationId);
        return { ok: true, nextSession: input.session };
      },
    },
  });
  const { researching, complete } = serverHelpers(() => t);
  const org = await researching(agents, "완료할 조직");
  const open = await researching(agents, "열린 조직");
  await complete(agents, org);
  await t.drain();
  now = new Date("2026-01-01T00:54:00Z");
  await t.tickCompactions();
  expect(targets).toEqual([open.id]);
});
it("takes a maintenance token only at /mcp, over its own organization's relay, while its lease runs", async () => {
  const { createScriptedRuntime } = await import("@babojubot/runtime");
  const inner = createScriptedRuntime({ select: () => idle });
  let now = new Date("2026-01-01T00:00:00Z"),
    token = "",
    savesSession = false;
  const began = owner.signal();
  const done = owner.gate();
  const t = await serveTest(owner, {
    now: () => now,
    runtime: {
      ...inner,
      capabilities: { ...inner.capabilities, precompact: true },
      async execute(input, control) {
        return {
          ...(await inner.execute(input, control)),
          ...(savesSession && {
            nextSession: { id: "saved" },
            sessionMaintenance: {
              tokens: 400000,
              lastRequestAt: now.toISOString(),
              ttlMs: 3600000,
            },
          }),
        };
      },
      async precompact(input) {
        token = input.access.token;
        began.fire();
        await done.wait(neverAborted);
        return { ok: true, nextSession: input.session };
      },
    },
  });
  const createOrganization = async (name: string) => {
    const created = answered(
      await t.request("POST", "/api/organizations", {
        name,
        goal: "검증",
        completionCriteria: "확인",
      }),
      201,
      organizationDetailSchema
    );
    await t.drain();
    const run = only(
      answered(
        await t.request("GET", `/api/organizations/${created.id}/runs`),
        200,
        runSummaryListSchema
      ),
      "the run of the new organization"
    );
    return { id: created.id, runId: run.id };
  };
  // 저장된 세션이 없는 조직은 압축하지 않는다.
  const other = await createOrganization("다른 조직");
  savesSession = true;
  const org = await createOrganization("정비 토큰");
  now = new Date("2026-01-01T00:54:00Z");
  const tick = t.startCompactionTick();
  await owner.wait(began.arrived, "COMPACTION_STARTED", { unless: tick });

  const listOver = (relay: Record<string, string>) =>
    t.request(
      "POST",
      "/api/tools/mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { authorization: `Bearer ${token}`, ...relay }
    );
  const forbidden = { status: 403, body: { error: { code: "forbidden" } } };
  const invalid = { status: 401, body: { error: { code: "invalid_token" } } };
  const own = { [relayIdentityHeaders.organization]: org.id };
  answered(await listOver(own), 200, toolListReplySchema);
  expect(await t.tool(token, "GET", "/run-context")).toEqual(forbidden);
  for (const [what, relay] of [
    ["another organization", { [relayIdentityHeaders.organization]: other.id }],
    [
      "an unknown organization",
      { [relayIdentityHeaders.organization]: randomUUID() },
    ],
    [
      "a run of the organization",
      { ...own, [relayIdentityHeaders.run]: org.runId },
    ],
    [
      "another organization's run",
      { ...own, [relayIdentityHeaders.run]: other.runId },
    ],
    ["an unknown run", { ...own, [relayIdentityHeaders.run]: randomUUID() }],
  ] as const)
    expect([what, await listOver(relay)]).toEqual([what, invalid]);

  // 조직이 닫히면 압축이 끝나기 전에도 임대는 끝난 것이다.
  answered(
    await t.request("POST", `/api/organizations/${org.id}/stop`),
    200,
    organizationSchema
  );
  expect(await listOver(own)).toEqual(forbidden);
  done.open();
  await owner.within(tick, "SERVER_COMPACTION_TICK");
  expect(await listOver(own)).toEqual(invalid);
});
it("uses spare provider capacity for another organization while one compaction is still running", async () => {
  const { createScriptedRuntime } = await import("@babojubot/runtime");
  const inner = createScriptedRuntime();
  let now = new Date("2026-01-01T00:00:00Z");
  // 압축 호출의 대상 조직을 부른 차례대로 적는다.
  const targets: string[] = [];
  const held = owner.gate();
  const second = owner.signal();
  const t = await serveTest(owner, {
    now: () => now,
    runtime: {
      ...inner,
      capabilities: { ...inner.capabilities, precompact: true },
      async execute(input) {
        return {
          stopReason: "completed",
          error: null,
          summary: null,
          usage: null,
          nextSession: { id: input.identity.organizationId },
          sessionMaintenance: {
            tokens: 400000,
            lastRequestAt: now.toISOString(),
            ttlMs: 3600000,
          },
        };
      },
      async precompact(input) {
        targets.push(input.organizationId);
        if (targets.length === 1) await held.wait(neverAborted);
        else if (targets.length === 2) second.fire();
        return { ok: true, nextSession: input.session };
      },
    },
  });
  const organizations: string[] = [];
  for (const name of ["첫 조직", "다른 조직"])
    organizations.push(
      answered(
        await t.request("POST", "/api/organizations", {
          name,
          goal: "검증",
          completionCriteria: "확인",
        }),
        201,
        organizationDetailSchema
      ).id
    );
  await t.drain();
  now = new Date("2026-01-01T00:54:00Z");
  const tick = t.startCompactionTick();
  await owner.wait(second.arrived, "COMPACTION_SECOND_ADMITTED", {
    unless: tick,
  });
  // 첫 호출이 붙잡힌 동안 다른 조직의 호출이 들어왔다.
  expect([...targets].sort()).toEqual([...organizations].sort());
  held.open();
  await owner.within(tick, "SERVER_COMPACTION_TICK");
  // 끝난 뒤에도 조직마다 한 번, 모두 두 번이다.
  expect([...targets].sort()).toEqual([...organizations].sort());
});
it("skips only the session whose stored reservation is broken and compacts the others", async () => {
  const { createScriptedRuntime } = await import("@babojubot/runtime");
  const inner = createScriptedRuntime();
  let now = new Date("2026-01-01T00:00:00Z");
  const targets: string[] = [];
  const t = await serveTest(owner, {
    now: () => now,
    runtime: {
      ...inner,
      capabilities: { ...inner.capabilities, precompact: true },
      async execute(input) {
        return {
          stopReason: "completed",
          error: null,
          summary: null,
          usage: null,
          nextSession: { id: input.identity.organizationId },
          sessionMaintenance: {
            tokens: 400000,
            lastRequestAt: now.toISOString(),
            ttlMs: 3600000,
          },
        };
      },
      async precompact(input) {
        targets.push(input.organizationId);
        return { ok: true, nextSession: input.session };
      },
    },
  });
  const h = serverHelpers(() => t);
  const broken = await h.create("깨진 예약");
  const other = await h.create("다른 조직");
  const candidates = await owner.step("COMPACTION_SESSIONS_READ", () =>
    listCompactionCandidates(t.db)
  );
  const session = present(
    candidates.find((c) => c.organizationId === broken.id),
    "the reserved compaction"
  );
  await owner.step("COMPACTION_SESSIONS_READ", () =>
    setStoredJson(
      t.db,
      { table: "agent_sessions", id: session.id, column: "maintenance" },
      { tokens: "많음" }
    )
  );
  now = new Date("2026-01-01T00:54:00Z");
  await t.tickCompactions();
  expect(targets).toEqual([other.id]);
});
it("reuses the preceding MCP catalog even when that run changes the organization stage", async () => {
  const { createScriptedRuntime } = await import("@babojubot/runtime");
  const inner = createScriptedRuntime({
    select: () => ({
      steps: [
        {
          do: "call",
          tool: "request_initial_approval",
          input: () => ({
            plan: "계획",
            environment: "환경",
            team: [{ role: "researcher", count: 1 }],
            template: "basic-research",
          }),
        },
      ],
    }),
  });
  let now = new Date("2026-01-01T00:00:00Z"),
    normal: unknown,
    maintenance: unknown;
  const listed = async (
    access: { token: string; toolsBaseUrl: string },
    signal: AbortSignal
  ) => {
    const res = await fetch(new URL("/api/tools/mcp", access.toolsBaseUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${access.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
      signal,
    });
    return answered(await answerOf(res), 200, toolListReplySchema).result.tools;
  };
  const t = await serveTest(owner, {
    now: () => now,
    runtime: {
      ...inner,
      capabilities: { ...inner.capabilities, precompact: true },
      async execute(input, control) {
        normal = await listed(input.access, control.signal);
        const result = await inner.execute(input, control);
        return {
          ...result,
          nextSession: { id: "saved" },
          sessionMaintenance: {
            tokens: 400000,
            lastRequestAt: now.toISOString(),
            ttlMs: 3600000,
          },
        };
      },
      async precompact(input, signal) {
        maintenance = await listed(input.access, signal);
        return { ok: true, nextSession: input.session };
      },
    },
  });
  const org = answered(
    await t.request("POST", "/api/organizations", {
      name: "목록 보존",
      goal: "검증",
      completionCriteria: "확인",
    }),
    201,
    organizationDetailSchema
  );
  await t.drain();
  expect(
    answered(
      await t.request("GET", `/api/organizations/${org.id}`),
      200,
      organizationDetailSchema
    ).stage
  ).toBe("awaiting_approval");
  now = new Date("2026-01-01T00:54:00Z");
  await t.tickCompactions();
  expect(maintenance).toEqual(normal);
});
it.each([
  ["within TTL", 54, 1],
  ["expired TTL", 61, 0],
] as const)(
  "recovers a saved reservation after restart: %s",
  async (_label, minutes, expected) => {
    const { createScriptedRuntime } = await import("@babojubot/runtime");
    let now = new Date("2026-01-01T00:00:00Z"),
      calls = 0;
    const inner = createScriptedRuntime();
    const runtime = {
      ...inner,
      capabilities: { ...inner.capabilities, precompact: true },
      async execute() {
        return {
          stopReason: "completed" as const,
          error: null,
          summary: null,
          usage: null,
          nextSession: { id: "saved" },
          sessionMaintenance: {
            tokens: 400000,
            lastRequestAt: now.toISOString(),
            ttlMs: 3600000,
          },
        };
      },
      async precompact(input: {
        session: import("@babojubot/contracts").SessionState;
      }) {
        calls++;
        return { ok: true, nextSession: input.session };
      },
    };
    const t = await serveTest(owner, { now: () => now, runtime });
    answered(
      await t.request("POST", "/api/organizations", {
        name: "재시작",
        goal: "검증",
        completionCriteria: "확인",
      }),
      201,
      organizationDetailSchema
    );
    await t.drain();
    await t.stopServer();
    now = new Date(Date.UTC(2026, 0, 1, 0, minutes));
    const restarted = await owner.within(
      acquireServer(owner, {
        db: t.db,
        dataDir: t.dataDir,
        now: () => now,
        runtime,
      }),
      "SERVER_START"
    );
    await restarted.tickCompactions();
    expect(calls).toBe(expected);
    await restarted.tickCompactions();
    expect(calls).toBe(expected);
  }
);
