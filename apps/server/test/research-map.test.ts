import {
  researchMapSchema,
  researchNodeDetailSchema,
  researchNodeSchema,
  type Event,
  type WakeReason,
} from "@babojubot/contracts";
import type { Script, ScriptState } from "@babojubot/runtime";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import {
  calls,
  idle,
  ok,
  reasons,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import { allOwned, serveTest, type TieredServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 연구 지도 시험의 Lead 실행 시도가 시험의 붙잡기에 닿기까지. */
    RESEARCH_MAP_LEAD_HELD: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

function helpers(t: TieredServedTest) {
  const served = serverHelpers(() => t);
  const mapOf = async (orgId: string) =>
    researchMapSchema.parse(
      await served.get(`/api/organizations/${orgId}/research-map`)
    );
  const nodeDetail = async (orgId: string, nodeId: string) =>
    researchNodeDetailSchema.parse(
      await served.get(`/api/organizations/${orgId}/research-nodes/${nodeId}`)
    );
  const mapEvents = async (orgId: string) =>
    (await served.eventsOf(orgId)).filter(
      (e): e is Extract<Event, { type: "research_map.edited" }> =>
        e.type === "research_map.edited"
    );
  const edit = (method: string, orgId: string, path: string, body?: unknown) =>
    t.request(method, `/api/organizations/${orgId}${path}`, body);
  /** 사용자가 만든 기본 지도: P ← H ← E(주 연결), P ← D(폐기). */
  async function seedMap(orgId: string) {
    const create = async (
      kind: string,
      title: string,
      parentNodeId?: string
    ) => {
      const res = await edit("POST", orgId, "/research-nodes", {
        kind,
        title,
        parentNodeId,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return researchNodeSchema.parse(res.body).id;
    };
    const P = await create("problem", "오류율이 높은 원인");
    const H = await create("hypothesis", "잡음이 많은 구간이 원인이다", P);
    const E = await create("experiment", "잡음 구간 제거 후 재평가", H);
    const D = await create("hypothesis", "버린 가설", P);
    expect(
      (await edit("POST", orgId, `/research-nodes/${D}/discard`)).status
    ).toBe(200);
    return { P, H, E, D };
  }
  return { ...served, mapOf, nodeDetail, mapEvents, edit, seedMap };
}

const outcome = (c: ScriptState["calls"][number]) =>
  c.ok
    ? { tool: c.tool, ok: true as const }
    : { tool: c.tool, ok: false as const, status: c.status, code: c.code };
const mapEdits = (runs: { request: { wakeReasons: WakeReason[] } }[]) =>
  reasons(runs).filter(
    (r): r is Extract<WakeReason, { kind: "research_map_edit" }> =>
      r.kind === "research_map_edit"
  );

describe("research map", () => {
  it("a worker's run creates nodes, assigns primary parents, adds secondary links and links its task, recording each edit without waking anyone", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, say, tasksOf, mapOf, nodeDetail, mapEvents } =
      helpers(t);
    const org = await researching(agents, "지도 조직");
    const [w1] = org.workers;
    const id = (i: number) => (state: ScriptState) => ok(state.calls[i]).id;
    const assignedTask = (state: ScriptState) =>
      (
        state.request.wakeReasons.find(
          (r) => r.kind === "task_assigned"
        ) as Extract<WakeReason, { kind: "task_assigned" }>
      ).taskId;
    const step = (
      tool: Extract<Script["steps"][number], { do: "call" }>["tool"],
      input?: (state: ScriptState) => Record<string, unknown>
    ): Script["steps"][number] => ({ do: "call", tool, input });
    agents.queue(w1!.id, {
      steps: [
        { do: "read_context" },
        step("create_research_node", () => ({
          kind: "problem",
          title: "오류율이 높은 원인",
        })),
        step("create_research_node", () => ({
          kind: "hypothesis",
          title: "잡음이 많은 구간이 원인이다",
          body: "평가셋 오류의 절반이 잡음 구간에 몰려 있다.",
        })),
        step("assign_research_node_parent", (s) => ({
          nodeId: id(1)(s),
          parentNodeId: id(0)(s),
        })),
        step("create_research_node", (s) => ({
          kind: "experiment",
          title: "잡음 구간 제거 후 재평가",
          parentNodeId: id(1)(s),
        })),
        // 같은 두 노드 사이 같은 종류의 연결도, 보조 연결의 순환도 따로 남는다.
        ...[
          ["3", "0", "supports"],
          ["3", "0", "supports"],
          ["0", "3", "relates"],
        ].map(([from, to, kind]) =>
          step("add_research_link", (s) => ({
            sourceNodeId: id(Number(from))(s),
            targetNodeId: id(Number(to))(s),
            kind,
          }))
        ),
        step("link_task_research_node", (s) => ({
          taskId: assignedTask(s),
          researchNodeId: id(1)(s),
        })),
        step("get_research_node", (s) => ({ nodeId: id(1)(s) })),
        step("get_research_map"),
      ],
    });
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "가설 세우기", assigneeAgentId: w1!.id },
      })
    );
    await say(org.id, "작업을 맡겨 주세요");
    await t.drain();

    const run = agents.of(w1!.id)[0]!;
    expect(run.state.calls.map(outcome)).toEqual([
      { tool: "create_research_node", ok: true },
      { tool: "create_research_node", ok: true },
      { tool: "assign_research_node_parent", ok: true },
      { tool: "create_research_node", ok: true },
      { tool: "add_research_link", ok: true },
      { tool: "add_research_link", ok: true },
      { tool: "add_research_link", ok: true },
      { tool: "link_task_research_node", ok: true },
      { tool: "get_research_node", ok: true },
      { tool: "get_research_map", ok: true },
    ]);
    const runId = run.request.identity.runId;
    const [P, H, E] = [0, 1, 3].map((i) => ok(run.state.calls[i]).id) as [
      string,
      string,
      string,
    ];
    const [task] = await tasksOf(org.id);
    expect(task!.researchNodeId).toBe(H);

    const map = await mapOf(org.id);
    const byWorker = { author: "agent", agentId: w1!.id, runId };
    expect(map.nodes).toEqual([
      expect.objectContaining({
        id: P,
        kind: "problem",
        status: "proposed",
        parentNodeId: null,
        createdBy: byWorker,
      }),
      expect.objectContaining({
        id: H,
        parentNodeId: P,
        createdBy: byWorker,
      }),
      expect.objectContaining({ id: E, parentNodeId: H }),
    ]);
    expect(
      map.links.map((l) => [l.sourceNodeId, l.targetNodeId, l.kind])
    ).toEqual([
      [E, P, "supports"],
      [E, P, "supports"],
      [P, E, "relates"],
    ]);
    expect(new Set(map.links.map((l) => l.id)).size).toBe(3);

    const detail = await nodeDetail(org.id, H);
    expect(run.state.calls[8]).toMatchObject({ ok: true, output: detail });
    expect(detail.tasks.map((x) => x.id)).toEqual([task!.id]);
    expect(detail.edits.map((e) => [e.operation, e.editor])).toEqual([
      ["create_node", byWorker],
      ["assign_parent", byWorker],
      ["link_task", byWorker],
    ]);

    const events = await mapEvents(org.id);
    expect(events.map((e) => e.payload.operation)).toEqual([
      "create_node",
      "create_node",
      "assign_parent",
      "create_node",
      "add_link",
      "add_link",
      "add_link",
      "link_task",
    ]);
    for (const e of events)
      expect(e.payload).toMatchObject({
        author: "agent",
        agentId: w1!.id,
        runId,
        wokenAgentId: null,
      });
    expect(mapEdits(agents.of(org.lead.id))).toEqual([]);
    expect(
      run.request.context.researchFlow?.nodeKinds.map((k) => k.name)
    ).toEqual(["problem", "hypothesis", "method", "experiment", "result"]);
  });

  it("refuses a second primary parent, primary cycles, undeclared kinds, a second task link, self links and edits of a discarded node, changing nothing", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, seedMap, say, mapOf, mapEvents, tasksOf, edit } =
      helpers(t);
    const org = await researching(agents, "거부 조직");
    const [w1] = org.workers;
    const { P, H, E, D } = await seedMap(org.id);
    await t.drain();
    const before = await mapOf(org.id);
    const editsBefore = (await mapEvents(org.id)).length;

    const taskParams = (state: ScriptState) => ({
      taskId: (
        state.request.wakeReasons.find(
          (r) => r.kind === "task_assigned"
        ) as Extract<WakeReason, { kind: "task_assigned" }>
      ).taskId,
    });
    const tries: {
      tool: Extract<Script["steps"][number], { do: "call" }>["tool"];
      input:
        Record<string, unknown> | ((s: ScriptState) => Record<string, unknown>);
    }[] = [
      // 주 부모 두 개: 지정은 주 부모가 없는 노드에만.
      {
        tool: "assign_research_node_parent",
        input: () => ({ nodeId: H, parentNodeId: E }),
      },
      // 주 연결 순환: 자기 자신·후손(폐기된 노드를 거쳐도)을 주 부모로.
      {
        tool: "change_research_node_parent",
        input: () => ({ nodeId: P, parentNodeId: E }),
      },
      {
        tool: "change_research_node_parent",
        input: () => ({ nodeId: P, parentNodeId: P }),
      },
      // 템플릿에 없는 노드·연결 종류.
      { tool: "create_research_node", input: { kind: "theory", title: "x" } },
      {
        tool: "add_research_link",
        input: { sourceNodeId: E, targetNodeId: P, kind: "causes" },
      },
      // 자기 자신과의 보조 연결.
      {
        tool: "add_research_link",
        input: { sourceNodeId: P, targetNodeId: P, kind: "relates" },
      },
      // 작업의 두 번째 노드 연결은 거부하고, 재연결·해제는 명시해야 한다.
      {
        tool: "link_task_research_node",
        input: (s) => ({ ...taskParams(s), researchNodeId: H }),
      },
      {
        tool: "link_task_research_node",
        input: (s) => ({ ...taskParams(s), researchNodeId: H }),
      },
      {
        tool: "link_task_research_node",
        input: (s) => ({ ...taskParams(s), researchNodeId: E }),
      },
      {
        tool: "relink_task_research_node",
        input: (s) => ({ ...taskParams(s), researchNodeId: E }),
      },
      { tool: "unlink_task_research_node", input: taskParams },
      // 폐기된 노드는 폐기 취소만 받고 새 연결의 대상이 되지 않는다.
      {
        tool: "link_task_research_node",
        input: (s) => ({ ...taskParams(s), researchNodeId: D }),
      },
      {
        tool: "update_research_node",
        input: () => ({ nodeId: D, title: "다시 쓰기" }),
      },
      {
        tool: "create_research_node",
        input: { kind: "method", title: "x", parentNodeId: D },
      },
      {
        tool: "add_research_link",
        input: { sourceNodeId: E, targetNodeId: D, kind: "refutes" },
      },
      {
        tool: "change_research_node_parent",
        input: () => ({ nodeId: E, parentNodeId: D }),
      },
      {
        tool: "create_task",
        input: { title: "x", assigneeAgentId: w1!.id, researchNodeId: D },
      },
    ];
    agents.queue(w1!.id, {
      steps: tries.map((x) => ({
        do: "call",
        tool: x.tool,
        input: (s: ScriptState) =>
          typeof x.input === "function" ? x.input(s) : x.input,
        allowRefusal: true,
      })),
    });
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "검증 작업", assigneeAgentId: w1!.id },
      })
    );
    await say(org.id, "작업");
    await t.drain();

    const run = agents.of(w1!.id)[0]!;
    expect(run.state.calls.map(outcome)).toEqual([
      {
        tool: "assign_research_node_parent",
        ok: false,
        status: 409,
        code: "primary_parent_exists",
      },
      {
        tool: "change_research_node_parent",
        ok: false,
        status: 409,
        code: "primary_cycle",
      },
      {
        tool: "change_research_node_parent",
        ok: false,
        status: 409,
        code: "primary_cycle",
      },
      {
        tool: "create_research_node",
        ok: false,
        status: 422,
        code: "unknown_kind",
      },
      {
        tool: "add_research_link",
        ok: false,
        status: 422,
        code: "unknown_kind",
      },
      {
        tool: "add_research_link",
        ok: false,
        status: 422,
        code: "invalid_input",
      },
      { tool: "link_task_research_node", ok: true },
      { tool: "link_task_research_node", ok: true },
      {
        tool: "link_task_research_node",
        ok: false,
        status: 409,
        code: "task_already_linked",
      },
      { tool: "relink_task_research_node", ok: true },
      { tool: "unlink_task_research_node", ok: true },
      {
        tool: "link_task_research_node",
        ok: false,
        status: 409,
        code: "node_discarded",
      },
      {
        tool: "update_research_node",
        ok: false,
        status: 409,
        code: "node_discarded",
      },
      {
        tool: "create_research_node",
        ok: false,
        status: 409,
        code: "node_discarded",
      },
      {
        tool: "add_research_link",
        ok: false,
        status: 409,
        code: "node_discarded",
      },
      {
        tool: "change_research_node_parent",
        ok: false,
        status: 409,
        code: "node_discarded",
      },
      {
        tool: "create_task",
        ok: false,
        status: 409,
        code: "node_discarded",
      },
    ]);
    // 같은 노드 재연결은 편집이 아니다.
    expect(await mapOf(org.id)).toEqual(before);
    const added = (await mapEvents(org.id)).slice(editsBefore);
    expect(added.map((e) => e.payload.operation)).toEqual([
      "link_task",
      "relink_task",
      "unlink_task",
    ]);
    expect((await tasksOf(org.id)).map((x) => x.researchNodeId)).toEqual([
      null,
    ]);

    const refusals = [
      await edit("PATCH", org.id, `/research-nodes/${D}`, { status: "done" }),
      await edit("POST", org.id, `/research-nodes/${P}/parent`, {
        parentNodeId: E,
      }),
      await edit("POST", org.id, "/research-nodes", {
        kind: "theory",
        title: "x",
      }),
      await edit("POST", org.id, "/research-links", {
        sourceNodeId: H,
        targetNodeId: H,
        kind: "relates",
      }),
      await edit("POST", org.id, "/research-nodes", {
        kind: "problem",
        title: "x",
        organizationId: org.id,
      }),
    ];
    // 원인은 code로 가린다. 입력 검증의 세부(issues)는 검증 도구가 만드는 값이라 보지 않는다.
    expect(refusals).toMatchObject([
      { status: 409, body: { error: { code: "node_discarded" } } },
      { status: 409, body: { error: { code: "primary_cycle" } } },
      { status: 422, body: { error: { code: "unknown_kind" } } },
      { status: 422, body: { error: { code: "invalid_input" } } },
      { status: 422, body: { error: { code: "invalid_input" } } },
    ]);
    expect(await mapOf(org.id)).toEqual(before);
  });

  it("records the owner as editor of each map edit and wakes the Lead once per edit, discarding without losing children, links or tasks and restoring the previous status", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, say, tasksOf, mapOf, nodeDetail, mapEvents, edit } =
      helpers(t);
    const org = await researching(agents, "사용자 편집 조직");
    // 작업자 실행 시도가 노드를 만들고 작업을 그 노드에 연결한다(기본 시나리오).
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "문제 정리", assigneeAgentId: org.workers[0]!.id },
      })
    );
    await say(org.id, "작업");
    await t.drain();
    const [task] = await tasksOf(org.id);
    const root = task!.researchNodeId!;
    expect((await mapOf(org.id)).nodes.map((n) => n.id)).toEqual([root]);
    const leadRunsBefore = agents.of(org.lead.id).length;
    const eventsBefore = (await mapEvents(org.id)).length;

    // Lead가 실행 중인 동안 받은 편집은 다음 실행 시도로 간다.
    const gate = owner.gate();
    agents.queue(org.lead.id, {
      steps: [{ do: "read_context" }, { do: "hold", until: gate.wait }],
    });
    const created = await edit("POST", org.id, "/research-nodes", {
      kind: "hypothesis",
      title: "사용자가 세운 가설",
      parentNodeId: root,
    });
    expect(created.status).toBe(201);
    const child = researchNodeSchema.parse(created.body);
    expect(child).toMatchObject({
      parentNodeId: root,
      status: "proposed",
      createdBy: { author: "owner" },
    });
    await owner.wait(gate.arrived, "RESEARCH_MAP_LEAD_HELD");
    const responses = [
      await edit("PATCH", org.id, `/research-nodes/${root}`, {
        title: "고친 문제 제목",
        status: "in_progress",
      }),
      await edit("POST", org.id, "/research-nodes", {
        kind: "problem",
        title: "두 번째 문제",
      }),
    ];
    const second = researchNodeSchema.parse(responses[1]!.body);
    responses.push(
      await edit("POST", org.id, `/research-nodes/${child.id}/parent`, {
        parentNodeId: second.id,
      }),
      await edit("POST", org.id, `/research-nodes/${child.id}/parent`, {
        parentNodeId: root,
      }),
      await edit("POST", org.id, "/research-links", {
        sourceNodeId: second.id,
        targetNodeId: root,
        kind: "relates",
      }),
      // 하위 노드·보조 연결·연결 작업이 있는 노드를 폐기한다.
      await edit("POST", org.id, `/research-nodes/${root}/discard`)
    );
    expect(responses.map((r) => r.status)).toEqual([
      200, 201, 200, 200, 201, 200,
    ]);
    const discarded = await nodeDetail(org.id, root);
    expect(discarded).toMatchObject({
      status: "discarded",
      statusBeforeDiscard: "in_progress",
      title: "고친 문제 제목",
      tasks: [expect.objectContaining({ id: task!.id })],
      artifacts: [expect.objectContaining({ taskId: task!.id })],
    });
    const kept = await mapOf(org.id);
    expect(kept.nodes.find((n) => n.id === child.id)!.parentNodeId).toBe(root);
    expect(kept.links).toEqual([
      expect.objectContaining({
        sourceNodeId: second.id,
        targetNodeId: root,
      }),
    ]);
    const again = await edit("POST", org.id, `/research-nodes/${root}/discard`);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      status: "discarded",
      statusBeforeDiscard: "in_progress",
      updatedAt: discarded.updatedAt,
    });

    const restored = await edit(
      "POST",
      org.id,
      `/research-nodes/${root}/restore`
    );
    expect(restored.body).toMatchObject({
      status: "in_progress",
      statusBeforeDiscard: null,
    });
    const unchanged = [
      await edit("PATCH", org.id, `/research-nodes/${root}`, {
        title: "고친 문제 제목",
      }),
      await edit("POST", org.id, `/research-nodes/${root}/restore`),
      await edit("POST", org.id, `/research-nodes/${child.id}/parent`, {
        parentNodeId: root,
      }),
    ];
    expect(unchanged.map((r) => r.status)).toEqual([200, 200, 200]);
    gate.open();
    await t.drain();

    const events = (await mapEvents(org.id)).slice(eventsBefore);
    expect(events.map((e) => e.payload.operation)).toEqual([
      "create_node",
      "update_node",
      "create_node",
      "change_parent",
      "change_parent",
      "add_link",
      "discard_node",
      "restore_node",
    ]);
    for (const e of events)
      expect(e.payload).toMatchObject({
        author: "owner",
        agentId: null,
        runId: null,
        wokenAgentId: org.lead.id,
      });
    // 실행 중이던 실행 시도는 첫 편집만 받고, 그 사이 편집은 다음 실행 시도 하나로 묶인다.
    const [held, next, ...rest] = agents.of(org.lead.id).slice(leadRunsBefore);
    expect(rest).toEqual([]);
    expect(mapEdits([held!]).map((r) => r.editId)).toEqual([
      events[0]!.payload.editId,
    ]);
    expect(mapEdits([next!])).toEqual(
      events.slice(1).map((e) =>
        expect.objectContaining({
          editId: e.payload.editId,
          operation: e.payload.operation,
          summary: expect.any(String),
        })
      )
    );
    expect(mapEdits([next!]).map((r) => r.summary)).toContain(
      `노드 “사용자가 세운 가설” 주 부모: “고친 문제 제목” → “두 번째 문제”`
    );

    const history = (await nodeDetail(org.id, root)).edits;
    expect(history.map((e) => [e.operation, e.editor.author])).toEqual([
      ["create_node", "agent"],
      ["link_task", "agent"],
      ["update_node", "owner"],
      // 이 노드로 들어오는 보조 연결의 추가도 이 노드의 기록에 보인다.
      ["add_link", "owner"],
      ["discard_node", "owner"],
      ["restore_node", "owner"],
    ]);
  });

  it("records a node link made at task creation as the creating agent's map edit", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, seedMap, say, tasksOf, mapEvents, nodeDetail } =
      helpers(t);
    const org = await researching(agents, "생성 연결 조직");
    const { H } = await seedMap(org.id);
    await t.drain();
    const editsBefore = (await mapEvents(org.id)).length;
    agents.queue(org.workers[0]!.id, idle);
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: {
          title: "가설 검증",
          assigneeAgentId: org.workers[0]!.id,
          researchNodeId: H,
        },
      })
    );
    await say(org.id, "작업");
    await t.drain();

    const [task] = await tasksOf(org.id);
    expect(task!.researchNodeId).toBe(H);
    const leadRun = agents.of(org.lead.id).at(-1)!.request.identity.runId;
    expect(
      (await mapEvents(org.id)).slice(editsBefore).map((e) => e.payload)
    ).toEqual([
      expect.objectContaining({
        operation: "link_task",
        author: "agent",
        agentId: org.lead.id,
        runId: leadRun,
        nodeId: H,
        taskId: task!.id,
        wokenAgentId: null,
      }),
    ]);
    expect((await nodeDetail(org.id, H)).edits.at(-1)).toMatchObject({
      operation: "link_task",
      taskId: task!.id,
    });
  });

  it("refuses map edits before the initial research approval and keeps the map empty", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { create, say, eventsOf, edit, mapOf } = helpers(t);
    const created = await create("승인 전");
    const orgId = created.id;
    const lead = created.agents[0]!.id;
    agents.queue(
      lead,
      calls(
        {
          tool: "create_research_node",
          input: { kind: "problem", title: "x" },
        },
        { tool: "get_research_map" }
      )
    );
    await say(orgId, "지도에 써 봐");
    await t.drain();
    const run = agents.of(lead)[0]!;
    expect(run.state.calls.map(outcome)).toEqual([
      {
        tool: "create_research_node",
        ok: false,
        status: 409,
        code: "stage_closed",
      },
      { tool: "get_research_map", ok: true },
    ]);
    expect(ok(run.state.calls[1])).toEqual({ nodes: [], links: [] });
    expect(
      (await eventsOf(orgId))
        .filter((e) => e.type === "tool.refused")
        .map((e) => e.payload)
    ).toEqual([
      {
        runId: run.request.identity.runId,
        agentId: lead,
        tool: "create_research_node",
        stage: "planning",
        reason: "stage",
      },
    ]);
    const refused = await edit("POST", orgId, "/research-nodes", {
      kind: "problem",
      title: "x",
    });
    expect(refused).toEqual({
      status: 409,
      body: { error: { code: "stage_closed" } },
    });
    expect(await mapOf(orgId)).toEqual({ nodes: [], links: [] });
    expect(await edit("GET", crypto.randomUUID(), "/research-map")).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });
  });

  it("refuses reading or linking another organization's nodes and tasks, changing nothing there", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, seedMap, say, tasksOf, eventsOf, mapOf, edit } =
      helpers(t);
    const a = await researching(agents, "조직 A");
    const b = await researching(agents, "조직 B");
    const bMap = await seedMap(b.id);
    agents.queue(
      b.lead.id,
      calls({
        tool: "create_task",
        input: { title: "B 작업", assigneeAgentId: b.workers[0]!.id },
      })
    );
    await say(b.id, "작업");
    await t.drain();
    const [bTask] = await tasksOf(b.id);
    const aMap = await seedMap(a.id);
    await t.drain();
    const bEvents = (await eventsOf(b.id)).length;
    const bState = await mapOf(b.id);
    const bLeadRuns = agents.of(b.lead.id).length;

    const foreign = bMap.H;
    agents.queue(
      a.lead.id,
      calls(
        { tool: "get_research_node", input: { nodeId: foreign } },
        {
          tool: "update_research_node",
          input: { nodeId: foreign, title: "x" },
        },
        {
          tool: "discard_research_node",
          input: { nodeId: foreign },
        },
        {
          tool: "create_research_node",
          input: { kind: "method", title: "x", parentNodeId: foreign },
        },
        {
          tool: "change_research_node_parent",
          input: { nodeId: aMap.E, parentNodeId: foreign },
        },
        {
          tool: "add_research_link",
          input: {
            sourceNodeId: aMap.E,
            targetNodeId: foreign,
            kind: "supports",
          },
        },
        {
          tool: "link_task_research_node",
          input: { taskId: bTask!.id, researchNodeId: aMap.H },
        },
        {
          tool: "create_task",
          input: {
            title: "x",
            assigneeAgentId: a.workers[0]!.id,
            researchNodeId: foreign,
          },
        },
        { tool: "get_research_map" }
      )
    );
    await say(a.id, "다른 조직 지도를 건드려 봐");
    await t.drain();
    const toolCalls = agents.of(a.lead.id).at(-1)!.state.calls;
    expect(toolCalls.slice(0, 8).map(outcome)).toEqual([
      { tool: "get_research_node", ok: false, status: 404, code: "not_found" },
      {
        tool: "update_research_node",
        ok: false,
        status: 404,
        code: "not_found",
      },
      {
        tool: "discard_research_node",
        ok: false,
        status: 404,
        code: "not_found",
      },
      {
        tool: "create_research_node",
        ok: false,
        status: 404,
        code: "not_found",
      },
      {
        tool: "change_research_node_parent",
        ok: false,
        status: 404,
        code: "not_found",
      },
      {
        tool: "add_research_link",
        ok: false,
        status: 404,
        code: "not_found",
      },
      {
        tool: "link_task_research_node",
        ok: false,
        status: 404,
        code: "not_found",
      },
      { tool: "create_task", ok: false, status: 404, code: "not_found" },
    ]);
    expect(
      researchMapSchema
        .parse(ok(toolCalls[8]))
        .nodes.map((n) => n.id)
        .sort()
    ).toEqual(Object.values(aMap).sort());

    const refused = [
      await edit("GET", a.id, `/research-nodes/${foreign}`),
      await edit("PATCH", a.id, `/research-nodes/${foreign}`, { title: "x" }),
      await edit("POST", a.id, `/research-nodes/${foreign}/discard`),
      await edit("POST", a.id, `/research-nodes/${aMap.E}/parent`, {
        parentNodeId: foreign,
      }),
      await edit("POST", a.id, "/research-links", {
        sourceNodeId: aMap.E,
        targetNodeId: foreign,
        kind: "supports",
      }),
      await edit("POST", a.id, "/research-nodes", {
        kind: "method",
        title: "x",
        parentNodeId: foreign,
      }),
    ];
    expect(refused).toEqual(
      Array.from({ length: 6 }, () => ({
        status: 404,
        body: { error: { code: "not_found" } },
      }))
    );

    expect((await eventsOf(b.id)).length).toBe(bEvents);
    expect(await mapOf(b.id)).toEqual(bState);
    expect(await tasksOf(b.id)).toEqual([bTask]);
    expect(agents.of(b.lead.id).length).toBe(bLeadRuns);
  });

  it("serializes concurrent primary parent changes so that crossing changes never store a cycle", async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, edit, mapOf } = helpers(t);
    const org = await researching(agents, "동시 편집 조직");
    for (let round = 0; round < 3; round++) {
      const make = async (title: string) =>
        researchNodeSchema.parse(
          (
            await edit("POST", org.id, "/research-nodes", {
              kind: "problem",
              title,
            })
          ).body
        ).id;
      const [x, y] = [await make(`X${round}`), await make(`Y${round}`)];
      const results = await allOwned([
        edit("POST", org.id, `/research-nodes/${x}/parent`, {
          parentNodeId: y,
        }),
        edit("POST", org.id, `/research-nodes/${y}/parent`, {
          parentNodeId: x,
        }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)).toEqual({
        status: 409,
        body: { error: { code: "primary_cycle" } },
      });
      const nodes = (await mapOf(org.id)).nodes.filter(
        (n) => n.id === x || n.id === y
      );
      expect(nodes.filter((n) => n.parentNodeId !== null)).toHaveLength(1);
    }
    await t.drain();
  });
});
