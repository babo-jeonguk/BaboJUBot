import { relayIdentityHeaders } from "@babojubot/runtime";
import { WorkspaceIdentityError, type Workspaces } from "./workspace.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  explicitProposedChoice,
  idempotencyKeyHeader,
  idempotencyKeySchema,
  isOrgToolRead,
  memoryRecallLimitDefault,
  orgToolErrorMessages,
  orgToolNames,
  orgToolNameSchema,
  orgTools,
  type OrgToolErrorCode,
  type OrgToolName,
  type OrgToolOutput,
  type OrgToolParsedInput,
  type AgentRecoveryBlockReason,
  type ArtifactFileRead,
  type IntentRequest,
  type PublicActivity,
  type ToolRefusalReason,
  invariantBroken,
} from "@babojubot/contracts";
import { availableOrgTools, memoryScopeOf } from "@babojubot/core";
import {
  addWorker,
  appendRunActivity,
  authenticateRun,
  commentTask,
  completeTask,
  createTask,
  dbMemory,
  findArtifact,
  findMessage,
  findResearchNodeDetail,
  findTaskDetail,
  getResearchMap,
  gateToolCall,
  insertAgentMessage,
  insertInitialApprovalRequest,
  listTasks,
  loadRunContext,
  recordArtifact,
  recordGoal,
  recordRunToolCatalog,
  sendAgentToAgentMessage,
  startTask,
  submitResult,
  writeMemory,
  writeResearchMap,
  type ActiveRun,
  taskInOrganization,
  type AddWorkerProblem,
  type Database,
  type MapCommand,
  type MapCommandTool,
  type MapOp,
  acceptIntent,
  decodeIntentRequest,
  findIntent,
  findIntentByKey,
  IntentMismatchError,
  findActiveRun,
  type StoredIntent,
  type ToolCall,
  type ToolValue,
  type ToolWrite,
  artifactSourceOf,
  StoredContractError,
} from "@babojubot/db";
import express from "express";
import { mcpRoutes, requestCallers } from "./mcp.ts";
import { applyAfterCommit } from "./after-commit.ts";
import type { RunDispatcher } from "./dispatcher.ts";
import type { EventHub } from "./event-hub.ts";
import { listHarnessLibrary, loadHarnessLibrary } from "./harness.ts";
import type { ProviderRegistry } from "./providers.ts";
import { digestRunToken } from "./run-token.ts";
import { problemResponses, type ToolProblem } from "./problems.ts";

/** Transport-neutral invocation, retaining the original HTTP representation for existing receipts. */
export type ToolRequest = {
  params: Record<string, unknown>;
  body: unknown;
  query: unknown;
  key: unknown;
};
export type ToolResponse = { status: number; value: unknown };
export type ToolDispatch<Caller> = (
  name: OrgToolName,
  caller: Caller,
  request: ToolRequest
) => Promise<ToolResponse>;

const scopeLabel = {
  organization: "조직 기억",
  agent: "에이전트 기억",
} as const;

const chars = (text: string) => [...text].length;

const quote = (text: string) =>
  `“${chars(text) > 60 ? `${[...text].slice(0, 60).join("")}…` : text}”`;

type ToolReply<T extends OrgToolName> = {
  run: ActiveRun;
  /** 쓰기 도구가 수락한 실행 의도. 읽기 도구에는 없다. */
  intent: StoredIntent | undefined;
  refuse: (status: number, code: OrgToolErrorCode) => void;
  /** 공개 요약을 남기는 사이 실행 시도가 끝났으면 401. */
  read: (summary: string, value: OrgToolOutput<T>) => Promise<void>;
  call: (summary: string) => ToolCall;
  write: (
    result: ToolWrite<ToolValue<T>, ToolProblem>,
    status?: number
  ) => Promise<void>;
};

/** 입력 검사와 Role·단계 검사를 통과한 입력만 받는다. */
type ToolHandlers = {
  [T in OrgToolName]: (
    input: OrgToolParsedInput<T>,
    reply: ToolReply<T>
  ) => Promise<void>;
};

function addWorkerHttpStatus(
  result: ToolWrite<ToolValue<"add_worker">, AddWorkerProblem>
): number {
  switch (result.kind) {
    case "ok":
      return result.value.status === "pending_approval" ? 202 : 201;
    case "refused":
    case "run_finished":
    case "invalid":
      return 201;
  }
}

type Prepared =
  | { kind: "ready"; source: ArtifactFileRead | null }
  | { kind: "refused"; response: ToolResponse };

/** 수락하기 전에 원본 자료를 고정하는 도구. 여기 없는 도구에는 원본 자료가 없다. */
type SourcePreparation = {
  readonly [T in OrgToolName]?: {
    needsSource: (input: OrgToolParsedInput<T>) => boolean;
    /** DB 잠금 밖에서 돈다. 읽기의 거부는 고정할 수 있는 결과라 원본 자료가 되고, 정산이 효과 없는 확정 거절로 남긴다. */
    prepare: (
      run: ActiveRun,
      input: OrgToolParsedInput<T>
    ) => Promise<Prepared>;
  };
};

/** 조직·에이전트·실행 시도는 토큰에서만 정한다. 실행 중이 아닌 실행 시도의 토큰은 읽기까지 모두 거부한다. */
export function orgToolsRouter({
  db,
  hub,
  dispatcher,
  now,
  harnessDir,
  providers,
  workspaces,
}: {
  db: Database;
  hub: EventHub;
  dispatcher: RunDispatcher;
  now: () => Date;
  harnessDir: string;
  providers: ProviderRegistry;
  workspaces: Workspaces;
}): { router: express.Router; settle: IntentSettler } {
  const router = express.Router();
  const runs = requestCallers<ActiveRun>();
  const refuseRequest = (
    res: express.Response,
    status: number,
    code: OrgToolErrorCode
  ) => res.status(status).json({ error: { code } });
  const toolActivity = (
    tool: OrgToolName,
    summary: string
  ): PublicActivity => ({
    source: "control_plane",
    activity: { type: "org_tool", tool, summary },
  });
  /** 요약을 남기는 사이 실행 시도가 끝났으면 false. */
  const recordRead = async (
    run: ActiveRun,
    tool: OrgToolName,
    summary: string
  ) => {
    const event = await appendRunActivity(
      db,
      run.id,
      toolActivity(tool, summary)
    );
    if (event) await applyAfterCommit({ hub, dispatcher }, { events: [event] });
    return event !== undefined;
  };

  router.use(async (req, res, next) => {
    const header = req.headers.authorization ?? "";
    const token = /^Bearer (\S+)$/.exec(header)?.[1];
    const run = token && (await authenticateRun(db, digestRunToken(token)));
    if (!run) return refuseRequest(res, 401, "invalid_token");
    // 격리 실행의 중계는 요청에 그 실행 시도의 신원을 덮어써 넣으므로 다른 실행 시도·조직의 토큰은 그 중계로 쓰지 못한다.
    const relayOrganization = req.headers[relayIdentityHeaders.organization];
    if (
      relayOrganization !== undefined &&
      (relayOrganization !== run.organizationId ||
        req.headers[relayIdentityHeaders.run] !== run.id)
    )
      return refuseRequest(res, 401, "invalid_token");
    runs.admit(req, run);
    next();
  });

  const failure = (status: number, code: OrgToolErrorCode): ToolResponse => ({
    status,
    value: {
      error: {
        code,
        ...(orgToolErrorMessages[code]
          ? { message: orgToolErrorMessages[code] }
          : {}),
      },
    },
  });
  const refuseByRule = (reason: ToolRefusalReason) =>
    reason === "role"
      ? failure(403, "forbidden")
      : failure(409, "stage_closed");
  /** 없으면 `null`, 계약 밖이면 `false`. 같은 키에 다른 입력이 오는지는 경로 변수와 본문의 JSON 표기 digest로 가린다. */
  const keyOf = (req: ToolRequest): string | null | false => {
    if (req.key === undefined) return null;
    const key = idempotencyKeySchema.safeParse(req.key);
    return key.success ? key.data : false;
  };
  const digestOf = (request: string) =>
    createHash("sha256").update(request).digest("hex");
  /** 본문이 객체가 아니거나 경로 변수와 같은 이름의 칸이 있으면 계약 밖이다(`undefined`). 입력이 경로 변수뿐인 읽기 도구는 query를 읽지 않는다. */
  const inputOf = (tool: OrgToolName, req: ToolRequest) => {
    const { params, bodyFields } = orgTools[tool];
    const names: readonly string[] = params;
    const rest: unknown = !isOrgToolRead(tool)
      ? (req.body ?? {})
      : bodyFields.length
        ? req.query
        : {};
    if (typeof rest !== "object" || rest === null || Array.isArray(rest))
      return undefined;
    if (Object.keys(rest).some((key) => names.includes(key))) return undefined;
    return { ...rest, ...req.params };
  };
  /** 저장 때 단계가 바뀌어 거부됐어도 그 거부의 Event를 같은 commit 뒤 할 일로 알린다. */
  const respondWrite = async (
    result: ToolWrite<unknown, ToolProblem>,
    status = 201
  ): Promise<ToolResponse> => {
    switch (result.kind) {
      case "ok":
        await applyAfterCommit(
          { hub, dispatcher, ensureWorkspace: (id) => workspaces.ensure(id) },
          result.after
        );
        return { status, value: result.value };
      case "run_finished":
        return failure(401, "invalid_token");
      case "refused":
        await applyAfterCommit(
          { hub, dispatcher, ensureWorkspace: (id) => workspaces.ensure(id) },
          result.after
        );
        return refuseByRule(result.reason);
      case "invalid": {
        const [code, httpStatus] = problemResponses[result.problem];
        return failure(httpStatus, code);
      }
    }
  };
  const source = { newId: randomUUID, now };

  const mapWrite = async <Op extends MapOp>(
    { run, call, write }: ToolReply<MapCommandTool<Op>>,
    command: MapCommand<Op>,
    summary: string,
    status = 200
  ) =>
    write(
      await writeResearchMap(db, run, command, { source, ...call(summary) }),
      status
    );

  const handlers: ToolHandlers = {
    async get_run_context(_input, { run, refuse, read }) {
      const context = await loadRunContext(db, run.id);
      if (!context) return refuse(401, "invalid_token");
      await read(
        `실행 맥락 조회: 깨우기 ${context.wakeReasons.length}개, 대화 ${context.context.conversation.length}개`,
        context
      );
    },
    async get_message({ messageId }, { run, refuse, read }) {
      const message = await findMessage(db, run.organizationId, messageId);
      if (!message) return refuse(404, "not_found");
      await read("메시지 하나 조회", message);
    },
    async send_message(input, { run, call, write }) {
      await write(
        await insertAgentMessage(db, run, input, {
          source,
          ...call(`Lead 대화에 답장 (${chars(input.body)}자)`),
        })
      );
    },
    async get_harness_library(_input, { read }) {
      const library = listHarnessLibrary(await loadHarnessLibrary(harnessDir));
      await read(
        `하네스 라이브러리 조회: Role ${library.roles.length}개, 템플릿 ${library.templates.length}개`,
        library
      );
    },
    async list_providers(_input, { read }) {
      const catalog = await providers.catalog(db);
      await read(
        `프로바이더 목록 조회: 연결 ${catalog.providers.length}개`,
        catalog
      );
    },
    async record_goal(input, { run, call, write }) {
      await write(
        await recordGoal(db, run, input, call("연구 목표와 완료 기준 기록"))
      );
    },
    async request_initial_approval(input, { run, call, write }) {
      const heads = input.team.reduce((n, m) => n + m.count, 0);
      await write(
        await insertInitialApprovalRequest(db, run, input, {
          library: await loadHarnessLibrary(harnessDir),
          connections: await providers.modelsFor(
            input.team.flatMap((m) => explicitProposedChoice(m) ?? [])
          ),
          source: { newId: randomUUID, now },
          ...call(
            `초기 연구 승인 요청: 작업자 ${heads}명, 템플릿 ${input.template}${input.completionCriteria ? ", 완료 기준 제안" : ""}`
          ),
        })
      );
    },
    async create_task(input, { run, call, write }) {
      await write(
        await createTask(db, run, input, {
          source,
          ...call(
            `작업 생성: ${quote(input.title)}${input.parentTaskId ? " (하위 작업)" : ""}${input.researchNodeId ? " (연구 노드 연결)" : ""}`
          ),
        })
      );
    },
    async list_tasks(_input, { run, read }) {
      const list = await listTasks(db, run.organizationId);
      await read(`작업 목록 조회: ${list.length}개`, list);
    },
    async get_task({ taskId }, { run, refuse, read }) {
      const task = await findTaskDetail(db, run.organizationId, taskId);
      if (!task) return refuse(404, "not_found");
      await read(`작업 조회: ${quote(task.title)}`, task);
    },
    async start_task({ taskId }, { run, call, write }) {
      await write(
        await startTask(db, run, taskId, { source, ...call("작업 착수") }),
        200
      );
    },
    async complete_task({ taskId, summary }, { run, call, write }) {
      await write(
        await completeTask(db, run, taskId, summary, {
          source,
          ...call(`작업 완료와 자기 보고 (${chars(summary)}자)`),
        }),
        200
      );
    },
    async comment_task({ taskId, body }, { run, call, write }) {
      await write(
        await commentTask(db, run, taskId, body, {
          source,
          ...call(`작업 댓글 (${chars(body)}자)`),
        })
      );
    },
    // 파일 경로 산출물은 실행 의도를 수락하기 전에 읽어 고정한 내용으로 기록한다(`prepare`). 그 뒤 경로의 파일이 바뀌거나 사라져도 다시 읽지 않는다.
    async record_artifact(input, { run, call, write, intent }) {
      await write(
        await recordArtifact(db, run, input, {
          source,
          file: intent ? artifactSourceOf(intent) : null,
          ...call(
            `산출물 기록: ${quote(input.title)} (${input.content === undefined ? "파일" : `${input.format}, ${chars(input.content)}자`})`
          ),
        })
      );
    },
    async get_artifact({ artifactId }, { run, refuse, read }) {
      const artifact = await findArtifact(db, run.organizationId, artifactId);
      if (!artifact) return refuse(404, "not_found");
      await read(`산출물 조회: ${quote(artifact.title)}`, artifact);
    },
    async message_agent(input, { run, call, write }) {
      await write(
        await sendAgentToAgentMessage(db, run, input, {
          source,
          ...call(`같은 조직 에이전트에게 메시지 (${chars(input.body)}자)`),
        })
      );
    },
    // Lead가 적은 프로바이더·모델은 잠금 밖에서 받아 온 모델 목록으로 저장 규칙 안에서 확인하므로, 같은 호출 키의 재시도는 목록이 바뀌었어도 저장된 결과를 받는다.
    async add_worker(input, { run, call, write }) {
      const choice = explicitProposedChoice(input);
      const result = await addWorker(db, run, input, {
        library: await loadHarnessLibrary(harnessDir),
        connections: await providers.modelsFor(choice ? [choice] : []),
        source,
        ...call(`작업자 추가: ${input.role}`),
      });
      await write(result, addWorkerHttpStatus(result));
    },
    async get_research_map(_input, { run, read }) {
      const map = await getResearchMap(db, run.organizationId);
      await read(
        `연구 지도 조회: 노드 ${map.nodes.length}개, 보조 연결 ${map.links.length}개`,
        map
      );
    },
    async get_research_node({ nodeId }, { run, refuse, read }) {
      const node = await findResearchNodeDetail(db, run.organizationId, nodeId);
      if (!node) return refuse(404, "not_found");
      await read(`연구 노드 조회: ${quote(node.title)}`, node);
    },
    create_research_node: (input, reply) =>
      mapWrite(
        reply,
        { op: "create_node", input },
        `연구 노드 생성: ${input.kind} ${quote(input.title)}${input.parentNodeId ? " (주 부모 지정)" : ""}`,
        201
      ),
    update_research_node: ({ nodeId, ...input }, reply) =>
      mapWrite(
        reply,
        { op: "update_node", nodeId, input },
        `연구 노드 수정: ${Object.keys(input).join(", ")}`
      ),
    assign_research_node_parent: ({ nodeId, parentNodeId }, reply) =>
      mapWrite(
        reply,
        { op: "assign_parent", nodeId, parentNodeId },
        "연구 노드 주 부모 지정"
      ),
    change_research_node_parent: ({ nodeId, parentNodeId }, reply) =>
      mapWrite(
        reply,
        { op: "change_parent", nodeId, parentNodeId },
        parentNodeId ? "연구 노드 주 부모 변경" : "연구 노드 주 부모 없앰"
      ),
    add_research_link: (input, reply) =>
      mapWrite(
        reply,
        { op: "add_link", input },
        `보조 연결 추가: ${input.kind}`,
        201
      ),
    discard_research_node: ({ nodeId }, reply) =>
      mapWrite(reply, { op: "discard_node", nodeId }, "연구 노드 폐기"),
    restore_research_node: ({ nodeId }, reply) =>
      mapWrite(reply, { op: "restore_node", nodeId }, "연구 노드 폐기 취소"),
    link_task_research_node: ({ taskId, researchNodeId }, reply) =>
      mapWrite(
        reply,
        { op: "link_task", taskId, researchNodeId },
        "작업을 연구 노드에 연결"
      ),
    relink_task_research_node: ({ taskId, researchNodeId }, reply) =>
      mapWrite(
        reply,
        { op: "relink_task", taskId, researchNodeId },
        "작업을 다른 연구 노드로 재연결"
      ),
    unlink_task_research_node: ({ taskId }, reply) =>
      mapWrite(
        reply,
        { op: "unlink_task", taskId },
        "작업의 연구 노드 연결 해제"
      ),
    async submit_result(input, { run, call, write }) {
      await write(
        await submitResult(db, run, input, {
          source,
          ...call(
            `결과 제출: 요약 ${chars(input.summary)}자, 근거 산출물 ${input.artifactIds.length}개`
          ),
        })
      );
    },
    // 기억 범위의 조직·에이전트와 출처는 토큰의 실행 시도에서만 정한다. 입력은 조직 기억인지 자기 에이전트 기억인지뿐이다.
    async write_memory(input, { run, call, write }) {
      await write(
        await writeMemory(db, run, input, {
          source,
          ...call(
            `${scopeLabel[input.scope]} 쓰기 (${chars(input.content)}자)`
          ),
        })
      );
    },
    async recall_memory({ scope, query, limit }, { run, read }) {
      const found = await dbMemory(db, source).recall(
        memoryScopeOf(run, scope),
        { text: query, limit }
      );
      await read(
        `${scopeLabel[scope]} 회수: ${found.length}개${query ? `, 검색어 ${chars(query)}자` : ""}${limit === memoryRecallLimitDefault ? "" : `, 최대 ${limit}개`}`,
        found
      );
    },
  };

  const sourcePreparation: SourcePreparation = {
    record_artifact: {
      needsSource: (input) => input.path !== undefined,
      async prepare(run, { taskId, path }) {
        if (!(await taskInOrganization(db, run.organizationId, taskId)))
          return {
            kind: "refused",
            response: await respondWrite({
              kind: "invalid",
              problem: "not_found",
            }),
          };
        return {
          kind: "ready",
          source:
            path === undefined
              ? null
              : await workspaces.readArtifact(run.organizationId, path),
        };
      },
    },
  };

  const handle = async <T extends OrgToolName>(
    name: T,
    run: ActiveRun,
    input: OrgToolParsedInput<T>,
    intent?: StoredIntent
  ): Promise<ToolResponse> => {
    let response: ToolResponse | undefined;
    await handlers[name](input, {
      run,
      intent,
      refuse: (status, code) => {
        response = failure(status, code);
      },
      read: async (summary, value) => {
        response = (await recordRead(run, name, summary))
          ? { status: 200, value }
          : failure(401, "invalid_token");
      },
      call: (summary) => ({
        activity: toolActivity(name, summary),
        ...(intent ? { operation: { intentId: intent.id } } : {}),
      }),
      write: async (result, status) => {
        response = await respondWrite(result, status);
      },
    });
    if (!response) invariantBroken("tool returned no response");
    return response;
  };

  /** 계약 밖이면 `undefined`. */
  const intentInput = <T extends OrgToolName>(
    name: T,
    request: IntentRequest
  ): OrgToolParsedInput<T> | undefined => {
    const { params, body } = request;
    const input = orgTools[name].input.safeParse(
      inputOf(name, { params, body, query: body, key: undefined })
    );
    return input.success ? input.data : undefined;
  };

  const dispatch = async <T extends OrgToolName>(
    name: T,
    run: ActiveRun,
    req: ToolRequest
  ): Promise<ToolResponse> => {
    if (!isOrgToolRead(name)) return dispatchWrite(name, run, req);
    const gate = await gateToolCall(db, run, name);
    if (!gate) return failure(401, "invalid_token");
    if (!gate.ok) {
      await applyAfterCommit({ hub, dispatcher }, gate.after);
      return refuseByRule(gate.reason);
    }
    const input = orgTools[name].input.safeParse(inputOf(name, req));
    if (!input.success) return failure(422, "invalid_input");
    return handle(name, run, input.data);
  };

  /**
   * 순서는 이 함수만 정하며 전송(HTTP·MCP)은 조립하지 않는다. 원본 자료는 DB 잠금 없이 준비해, 준비가 오래 걸려도 사용자 제어가 기다리지 않게 한다.
   * 키 없이 온 쓰기도 의도로 남기지만, 키가 없으니 같은 호출의 재전송은 가리지 못한다.
   */
  const dispatchWrite = async <T extends OrgToolName>(
    name: T,
    run: ActiveRun,
    req: ToolRequest
  ): Promise<ToolResponse> => {
    const key = keyOf(req);
    if (key === false) return failure(422, "invalid_input");
    const fixed = { params: req.params, body: req.body ?? null };
    const request = JSON.stringify(fixed);
    const digest = digestOf(request);
    const settleIntent = async (intent: StoredIntent) => {
      // 충돌 응답보다 실행 신원이 먼저다. 취소·종료된 실행 시도는 같은 키에 무엇이 있는지도 받지 않는다.
      if (intent.tool !== name || intent.digest !== digest)
        return (await findActiveRun(db, run.id))
          ? failure(409, "idempotency_conflict")
          : failure(401, "invalid_token");
      // 입력을 고정하지 않은 예전 기록도 digest가 같으므로 이번 입력과 같다. 저장된 표기를 읽을 수 없어도 마찬가지다.
      const input = intentInput(
        name,
        decodeIntentRequest(intent.request) ?? fixed
      );
      if (input === undefined) return failure(422, "invalid_input");
      return handle(name, run, input, intent);
    };
    const existing =
      key === null ? undefined : await findIntentByKey(db, run.agentId, key);
    if (existing) return settleIntent(existing);
    const gate = await gateToolCall(db, run, name, key);
    if (!gate) return failure(401, "invalid_token");
    if (!gate.ok) {
      await applyAfterCommit({ hub, dispatcher }, gate.after);
      return refuseByRule(gate.reason);
    }
    const received = orgTools[name].input.safeParse(inputOf(name, req));
    if (!received.success) return failure(422, "invalid_input");
    let prepared: Prepared;
    try {
      prepared = (await sourcePreparation[name]?.prepare(
        run,
        received.data
      )) ?? {
        kind: "ready",
        source: null,
      };
    } catch (error) {
      if (key === null || error instanceof WorkspaceIdentityError) throw error;
      const winner = await findIntentByKey(db, run.agentId, key);
      if (!winner) throw error;
      return settleIntent(winner);
    }
    if (prepared.kind === "refused") return prepared.response;
    const accepted = await acceptIntent(db, run, {
      key,
      tool: name,
      request,
      digest,
      source: prepared.source,
    });
    switch (accepted.kind) {
      case "run_finished":
        return failure(401, "invalid_token");
      case "accepted":
      case "existing":
        return settleIntent(accepted.intent);
    }
  };

  /** 저장된 의도로 정산할 수 없으면 그 까닭을 돌려준다. */
  const settleAs = async <T extends OrgToolName>(
    name: T,
    run: ActiveRun,
    intent: StoredIntent,
    request: IntentRequest
  ): Promise<AgentRecoveryBlockReason | undefined> => {
    const input = intentInput(name, request);
    if (input === undefined) return "inconsistent_record";
    if (intent.source === null && sourcePreparation[name]?.needsSource(input))
      return "missing_source";
    try {
      await handle(name, run, input, intent);
      return undefined;
    } catch (error) {
      if (
        error instanceof IntentMismatchError ||
        (error instanceof StoredContractError &&
          error.site.table === "tool_operations")
      )
        return "inconsistent_record";
      throw error;
    }
  };

  /**
   * 정산 뒤 다시 읽은 의도 기록이 없거나 아직 수락 상태인데 실행 시도가 진행 중이면 `inconsistent_record`이며 정산의 효과가 이미 남았을 수 있다.
   * 일시적 오류는 던지고 호출자가 다시 시도한다.
   */
  const settle: IntentSettler = async (intent, run) => {
    const tool = orgToolNameSchema.safeParse(intent.tool);
    if (
      !tool.success ||
      isOrgToolRead(tool.data) ||
      intent.organizationId !== run.organizationId ||
      intent.agentId !== run.agentId
    )
      return { kind: "blocked", reason: "inconsistent_record" };
    const fixed = decodeIntentRequest(intent.request);
    if (fixed === null)
      return { kind: "blocked", reason: "inconsistent_record" };
    const blocked = await settleAs(tool.data, run, intent, fixed);
    if (blocked) return { kind: "blocked", reason: blocked };
    const after = await findIntent(db, intent.id);
    if (after === undefined)
      return { kind: "blocked", reason: "inconsistent_record" };
    switch (after.status) {
      case "completed":
      case "refused":
      case "abandoned":
        return { kind: "settled" };
      case "accepted":
        break;
    }
    return (await findActiveRun(db, run.id))
      ? { kind: "blocked", reason: "inconsistent_record" }
      : { kind: "run_finished" };
  };

  mcpRoutes(router, runs.of, dispatch, async (run) => {
    const org = await loadRunContext(db, run.id);
    const tools = org
      ? availableOrgTools({
          role: run.agentRole,
          stage: org.context.organization.stage,
        })
      : [];
    await recordRunToolCatalog(db, run.id, tools);
    return tools;
  });

  for (const name of orgToolNames) {
    const { method, path } = orgTools[name];
    const serve: express.RequestHandler = async (req, res) => {
      const result = await dispatch(name, runs.of(req), {
        params: req.params,
        body: req.body,
        query: req.query,
        key: req.headers[idempotencyKeyHeader],
      });
      res.status(result.status).json(result.value);
    };
    switch (method) {
      case "GET":
        router.get(path, serve);
        break;
      case "POST":
        router.post(path, serve);
        break;
      case "PATCH":
        router.patch(path, serve);
        break;
    }
  }

  router.use((_req, res) => refuseRequest(res, 404, "not_found"));
  return { router, settle };
}

export type IntentSettlement =
  | { kind: "settled" }
  | { kind: "run_finished" }
  | { kind: "blocked"; reason: AgentRecoveryBlockReason };
export type IntentSettler = (
  intent: StoredIntent,
  run: ActiveRun
) => Promise<IntentSettlement>;
