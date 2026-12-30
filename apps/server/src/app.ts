import {
  cleanupList,
  prepareRunSupervisor,
  collectRunFolders,
  recoverProviderProcesses,
  cleanupAntigravityWorkspaces,
  type DockerEnvironment,
} from "@babojubot/runtime";
import { CompactionScheduler } from "./compaction.ts";
import { Workspaces } from "./workspace.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import {
  addResearchLinkInputSchema,
  addTaskCommentInputSchema,
  agentCommands,
  artifactContentMaxLength,
  changeResearchNodeParentInputSchema,
  createResearchNodeInputSchema,
  emptyCommandInputSchema,
  instructionMaxBytes,
  updateResearchNodeInputSchema,
  createOrganizationInputSchema,
  decideApprovalInputSchema,
  decideResultInputSchema,
  editInstructionCopyInputSchema,
  eventStreamPath,
  inboxItemKindSchema,
  markConversationReadInputSchema,
  organizationCommands,
  orgToolsBasePath,
  sendOwnerMessageInputSchema,
  editQueuedMessageInputSchema,
  conversationPageQuerySchema,
  timeZoneSchema,
  updateAgentProfileInputSchema,
  updateApprovalPolicyInputSchema,
  updateNetworkPolicyInputSchema,
  egressRefusalMessages,
  failureCode,
  updateHeartbeatInputSchema,
  updateProviderDefaultsInputSchema,
  updateProviderLimitInputSchema,
  updateIsolationInputSchema,
  providerChoiceSchema,
  updateInboxItemInputSchema,
  type ChannelAnswer,
  type ChannelReplyResult,
  type ChannelResponse,
  type Health,
  type NotificationChannel,
  type ProviderConnection,
  type RuntimeAdapter,
  type StreamFrame,
  type StreamScope,
  attemptAll,
  attemptEach,
  invariantBroken,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  controlAgent,
  controlOrganization,
  editInstructionCopy,
  editQueuedMessage,
  editResearchMap,
  findAgentDetail,
  findAgentInstructions,
  findApproval,
  findArtifact,
  findFlowTemplate,
  findInstructionRevision,
  findOrganization,
  findResearchNodeDetail,
  findResultSubmission,
  findRunDetail,
  findTaskDetail,
  getOrganizationDashboard,
  getOverview,
  getResearchMap,
  listApprovals,
  findConversation,
  findDefaultConversation,
  listConversationPage,
  listQueuedMessages,
  listConversations,
  markConversationRead,
  listFakeChannelMessages,
  listInbox,
  listInstructionRevisions,
  listOutbox,
  listOrganizationEvents,
  listOrganizations,
  listArtifacts,
  listResultSubmissions,
  listRunningRuns,
  listRuns,
  listTasks,
  insertOrganizationCreation,
  recoverInterruptedSteers,
  insertOwnerTaskComment,
  recordFakeChannelMessage,
  sendQueuedMessageNow,
  updateAgentProfile,
  updateAgentProvider,
  updateApprovalPolicy,
  readNetworkPolicy,
  updateNetworkPolicy,
  loadResearchDestinations,
  appendRunActivity,
  updateProviderDefaults,
  updateProviderLimit,
  updateIsolation,
  readProviderDefaults,
  saveProviderReadiness,
  updateHeartbeat,
  updateInboxItem,
  withdrawQueuedMessage,
  type Database,
  type MapCommand,
  type Stored,
} from "@babojubot/db";
import { findLead, planOrganizationCreation } from "@babojubot/core";
import { createFakeChannel, createFakeProvider } from "@babojubot/runtime";
import express, { type ErrorRequestHandler } from "express";
import {
  listeningAddress,
  type Clock,
  type LateWork,
} from "@babojubot/process";
import type { z } from "zod";
import { WebSocketServer, type WebSocket } from "ws";
import {
  applyAfterCommit,
  completeStored,
  type Outcome,
} from "./after-commit.ts";
import { channelInlet } from "./channel-replies.ts";
import { channelRoutes } from "./channel-routes.ts";
import { RunDispatcher } from "./dispatcher.ts";
import { EventHub } from "./event-hub.ts";
import {
  defaultHarnessDir,
  leadRoleOf,
  loadHarnessLibrary,
} from "./harness.ts";
import { HeartbeatScheduler } from "./heartbeat.ts";
import { IsolationGate, relayResearch } from "./isolation.ts";
import { NotificationRelay } from "./notifications.ts";
import { registerOwnerRoutes } from "./owner-routes.ts";
import {
  ownerRefusalResponses,
  responseOfRefusal,
  type OwnerRefusal,
} from "./problems.ts";
import { createProviderRegistry } from "./providers.ts";
import { ServerStartRefused } from "./server-start-refused.ts";
import {
  authority,
  socketAddress,
  fromTrustedSource,
  refuseUntrustedSource,
  type PublicOrigin,
} from "./request-source.ts";
import { ReadinessMonitor } from "./readiness.ts";
import { RefusalLog } from "./refusal-log.ts";
import {
  type ServerWork,
  track,
  trackHandlers,
  workLabel,
} from "./server-work.ts";
import { createRunRequestAssembler } from "./run-request.ts";
import { orgToolsRouter } from "./tools.ts";
import { createUserActions } from "./user-actions.ts";
import { serveWebFiles } from "./web-files.ts";

/** JSON은 한 글자를 최대 6바이트(`\uXXXX`)로 적으므로 가장 큰 계약 본문의 6배에 여유를 둔다. 크기 검사는 Zod 계약이 맡는다. */
export const jsonBodyLimitBytes =
  Math.max(artifactContentMaxLength, instructionMaxBytes) * 6 + 64 * 1024;

export type ServerOptions = {
  db: Database;
  /** 서버가 스스로 벌이는 일의 장부. 부른 쪽도 이것으로 남은 일을 보고 기다린다. */
  work: ServerWork;
  /** 서버가 결과를 먼저 정하고 끝을 기다리지 않는 일의 장부. 닫기가 마지막에 그 끝을 본다. */
  lateWork: LateWork;
  /** 이 서버의 시한과 정기 확인을 재는 시계. */
  clock: Clock;
  /** 아직 듣지 않는 서버. 시작이 받으면 시작이 듣게 하고, 시작이 실패하든 서버를 끄든 닫는다. */
  server: http.Server;
  port: number;
  host?: string;
  /** 이 컴퓨터의 이름과 들은 주소 말고 서버를 부를 수 있는 출처. */
  publicOrigins?: readonly PublicOrigin[];
  webDistDir?: string;
  providers?: ProviderConnection[];
  /** `providers`와 함께 쓰지 않는다. */
  runtime?: RuntimeAdapter;
  now?: () => Date;
  harnessDir?: string;
  dataDir?: string;
  /** 지금은 하나만 허용하며 둘 이상이면 시작 오류다. */
  notificationChannels?: NotificationChannel[];
  /** 없으면 격리를 켜도 실제 연결은 준비안됨이다. */
  isolation?: { docker: DockerEnvironment; protectedPorts: number[] };
};

/** 시작은 연 것을 끈 뒤에만 거절하므로, 이 형이 아닌 거절은 끄기를 마친 것이다. */
export class FailedStartCleanup extends Error {
  override readonly name = "FailedStartCleanup";
  readonly stopFailure: unknown;
  constructor(startFailure: unknown, stopFailure: unknown) {
    super(
      `the server did not start (${failureCode(startFailure)}) and stopping what it opened failed (${failureCode(stopFailure)})`,
      { cause: startFailure }
    );
    this.stopFailure = stopFailure;
  }
}

export type RunningServer = {
  url: string;
  /** 정리 시한을 넘긴 진입점이 어디서 멈췄는지 알리는 데 쓴다. */
  progress: () => string;
  /** DB는 닫지 않는다. */
  close: () => Promise<void>;
};

const serverErrors: ErrorRequestHandler = (error, _req, res, _next) => {
  const failure: unknown = error;
  const type =
    typeof failure === "object" && failure !== null && "type" in failure
      ? failure.type
      : undefined;
  if (type === "entity.parse.failed") {
    res.status(400).json({ error: { code: "invalid_json" } });
    return;
  }
  if (type === "entity.too.large") {
    res.status(413).json({ error: { code: "body_too_large" } });
    return;
  }
  diagnostic("error", "server.request-failed", "a request failed", {
    cause: error,
  });
  res.status(500).json({ error: { code: "internal" } });
};

/** 시작이 받은 서버. 닫힌 뒤에도 앞 시작의 처리기가 붙어 있어 다시 쓰지 못한다. */
const accepted = new WeakSet<http.Server>();

export async function startServer({
  db,
  work,
  lateWork,
  clock,
  server,
  port,
  host = "127.0.0.1",
  publicOrigins = [],
  webDistDir,
  providers,
  runtime,
  now = () => new Date(),
  harnessDir = defaultHarnessDir,
  dataDir = path.resolve(process.env.BABOJUBOT_HOME ?? ".babojubot"),
  notificationChannels = [
    createFakeChannel({
      record: (n) => recordFakeChannelMessage(db, n),
      list: () => listFakeChannelMessages(db),
      respond: fakeChannelResponse,
    }),
  ],
  isolation,
}: ServerOptions): Promise<RunningServer> {
  const [channel, ...otherChannels] = notificationChannels;
  if (!channel || otherChannels.length > 0)
    throw new ServerStartRefused({
      code: "NOTIFICATION_CHANNEL_COUNT",
      count: notificationChannels.length,
    });
  if (providers && runtime)
    throw new ServerStartRefused({ code: "PROVIDERS_AND_RUNTIME" });
  if (server.listening || accepted.has(server))
    throw new ServerStartRefused({ code: "HTTP_SERVER_IN_USE" });
  const connections: ProviderConnection[] = providers ?? [
    createFakeProvider({ adapter: runtime }),
  ];
  const hub = new EventHub();
  // 조직 도구만 담은 앱. 라우터는 dispatcher·압축을 만든 뒤에 건다. 전용 listener는 처음 필요할 때 연다.
  const toolsApp = express();
  trackHandlers(toolsApp, work);
  const stopRelayWatch: (() => void)[] = [];
  const connectionOf = (id: string) =>
    connections.find((connection) => connection.id === id);
  let listening: { url: string; port: number } | undefined;
  const heard = () =>
    listening ?? invariantBroken("the server does not listen yet");
  const protectedPorts = () => [
    heard().port,
    ...(isolation?.protectedPorts ?? []),
  ];
  const gate = new IsolationGate({
    docker: isolation?.docker,
    protectedPorts,
    readIsolated: async () => (await readProviderDefaults(db)).isolated,
    hostUrl: () => heard().url,
    lateWork,
    clock,
  });
  const readiness = new ReadinessMonitor({
    save: (provider, check, checkedAt) =>
      saveProviderReadiness(db, provider, check, checkedAt),
    connections,
    hub,
    now,
    lateWork,
    clock,
    before: (connection, signal) => gate.readiness(connection, signal),
  });
  const registry = createProviderRegistry(connections, {
    clock,
    checking: (id) => readiness.checking(id),
  });
  const workspaces = new Workspaces(dataDir, db, clock);
  const dispatcher = new RunDispatcher({
    db,
    hub,
    providers: registry.adapters,
    now,
    work,
    clock,
    assemble: createRunRequestAssembler({
      db,
      place: (provider, waiting) => gate.place(connectionOf(provider), waiting),
      workspaces,
    }),
    onLoginRequired: (provider) => void readiness.check(provider),
    // 도구 경로는 dispatcher를 받아 뒤에 만든다. 정산은 실행 시도가 시작된 뒤에만 부르므로 그때는 있다.
    settleIntent: (intent, run) => settleIntent(intent, run),
  });
  const compactions = new CompactionScheduler({
    db,
    hub,
    providers: registry.adapters,
    dispatcher,
    now,
    work,
    clock,
    place: (provider) => gate.place(connectionOf(provider)),
  });
  const heartbeats = new HeartbeatScheduler({
    db,
    hub,
    dispatcher,
    now,
    work,
  });
  const notifications = new NotificationRelay({
    db,
    hub,
    channel,
    now,
    work,
  });
  const source = { newId: randomUUID, now };
  const afterCommit = {
    hub,
    dispatcher,
    ensureWorkspace: (id: string) => workspaces.ensure(id),
  };
  /** 저장한 뒤 commit 뒤 할 일을 한다. 사용자 메시지·승인 결정·결과 검토는 웹과 채널이 함께 쓰는 {@link createUserActions}가 같은 일을 맡는다. */
  const complete = async <T, R extends string>(result: Promise<Stored<T, R>>) =>
    completeStored(afterCommit, await result);
  const actions = createUserActions({
    db,
    source,
    providers: registry,
    dispatcher,
    afterCommit,
  });

  const app = express();
  trackHandlers(app, work);
  app.use(refuseUntrustedSource(publicOrigins));
  app.use(express.json({ limit: jsonBodyLimitBytes }));
  const compactionTools = compactions.router();
  const { router: organizationTools, settle: settleIntent } = orgToolsRouter({
    db,
    hub,
    dispatcher,
    now,
    harnessDir,
    providers: registry,
    workspaces,
  });
  app.use(orgToolsBasePath, compactionTools);
  app.use(orgToolsBasePath, organizationTools);
  // 인증 중계는 요청 본문을 그대로 상류로 흘려보내므로 JSON 해석 앞에 둔다.
  for (const connection of connections) {
    const { credentialRelay } = connection;
    if (!credentialRelay) continue;
    toolsApp.use(
      `/api/relay/${encodeURIComponent(connection.id)}`,
      (req, res) => credentialRelay.handle(req, res)
    );
    // 중계가 실패하면 준비 상태를 다시 확인해 준비안됨으로 보이고 새 실행을 막는다.
    stopRelayWatch.push(
      credentialRelay.onFailure(() => void readiness.check(connection.id))
    );
  }
  // 인증 중계는 이 확인 앞에 있다: 프로바이더 CLI가 거기로 어떤 `Host`를 보내는지 확인하지 못했다.
  toolsApp.use(refuseUntrustedSource([]));
  toolsApp.use(express.json({ limit: jsonBodyLimitBytes }));
  toolsApp.use(orgToolsBasePath, compactionTools);
  toolsApp.use(orgToolsBasePath, organizationTools);
  toolsApp.use((_req, res) => notFound(res));
  toolsApp.use(serverErrors);
  // 격리 실행의 중계에 정책·조직 도구를 붙이기(아래 `relay?.attach`) 전에는 실행 시도 컨테이너가 시작하지 않는다.
  const relay = isolation?.docker.settings.relay;
  const refusals = new RefusalLog({
    write: async (runId, text) => {
      const event = await appendRunActivity(db, runId, {
        source: "runtime",
        activity: { type: "progress", text },
      });
      if (!event) return false;
      await applyAfterCommit({ hub, dispatcher }, { events: [event] });
      return true;
    },
    running: (runId) => dispatcher.running(runId),
  });
  // 상태 변화 Event마다 그 조직의 열린 중계를 다시 보아 더는 허용되지 않는 연결을 끊는다. 실행 시도 활동 Event는 정책을 바꾸지 않아 건너뛴다.
  const stopRevalidating = relay
    ? hub.subscribe({ kind: "all" }, (event) => {
        if (event.type.startsWith("run.")) {
          if (event.type === "run.finished")
            refusals.finished(event.payload.runId);
          return;
        }
        void track(
          work,
          { kind: "isolation_relay", step: "policy revalidation" },
          () =>
            relay.revalidate(event.organizationId).catch((error: unknown) =>
              diagnostic(
                "error",
                "isolation.policy-revalidation-failed",
                "a relay policy could not be checked again",
                {
                  fields: { organizationId: event.organizationId },
                  cause: error,
                }
              )
            )
        );
      })
    : () => {};
  relay?.attach({
    research: relayResearch(work, (organizationId) =>
      loadResearchDestinations(db, organizationId)
    ),
    tools: toolsApp,
    protectedPorts,
    refused: (identity, { reason, ...destination }) => {
      const target = `${destination.host.slice(0, 253)}:${destination.port}`;
      diagnostic(
        "warn",
        "isolation.destination-refused",
        "the relay refused a destination",
        { fields: { target, reason, runId: identity.runId } }
      );
      const runId = identity.runId;
      if (!runId) return;
      const key = `${target} ${reason}`;
      void track(
        work,
        { kind: "isolation_relay", step: "refusal record" },
        () =>
          refusals
            .record(
              runId,
              key,
              `외부 연결 거부: ${target}. ${egressRefusalMessages[reason]}`
            )
            .catch((error: unknown) =>
              diagnostic(
                "error",
                "isolation.refusal-record-failed",
                "a relay refusal could not be recorded",
                { fields: { runId }, cause: error }
              )
            )
      );
    },
  });

  const owner = registerOwnerRoutes(app);
  owner.on("GET /api/health", (_req, res) => {
    const health: Health = { ok: true };
    res.json(health);
  });

  owner.on("GET /api/organizations", async (_req, res) => {
    res.json(await listOrganizations(db));
  });

  owner.on("POST /api/organizations", async (req, res) => {
    const input = parseInput(res, createOrganizationInputSchema, req.body);
    if (!input) return;
    const lead = input.lead ?? (await readProviderDefaults(db)).leadDefault;
    if (input.lead) {
      const problem = await registry.checkChoice(input.lead);
      if (problem) return refuseOwner(res, problem);
    }
    const library = await loadHarnessLibrary(harnessDir);
    const creation = planOrganizationCreation(
      { ...input, lead },
      leadRoleOf(library),
      { newId: randomUUID, now: () => new Date() }
    );
    respond(res, await complete(insertOrganizationCreation(db, creation)), 201);
  });

  owner.on("GET /api/providers", async (_req, res) => {
    res.json(await registry.settings(db));
  });

  owner.on("POST /api/providers/readiness", (_req, res) => {
    gate.invalidate();
    readiness.checkAll();
    res.status(202).json({});
  });

  owner.on("POST /api/providers/:providerId/readiness", async (req, res) => {
    if (!registry.has(req.params.providerId)) return notFound(res);
    gate.invalidate();
    await readiness.check(req.params.providerId);
    res.json(await registry.settings(db));
  });

  /** 확인하는 일은 목록이 정한다: 요청은 무엇을 확인할지 고르지 못한다. */
  owner.on("POST /api/providers/cleanup/recheck", async (_req, res) => {
    const { unconfirmed } = await cleanupList.recheck();
    res.json({ settings: await registry.settings(db), unconfirmed });
  });

  owner.on("PUT /api/providers/defaults", async (req, res) => {
    const input = parseInput(res, updateProviderDefaultsInputSchema, req.body);
    if (!input) return;
    for (const choice of [input.leadDefault, input.workerDefault]) {
      const problem = await registry.checkChoice(choice);
      if (problem) return refuseOwner(res, problem);
    }
    await complete(updateProviderDefaults(db, input));
    res.json(await registry.settings(db));
  });

  /** 진행 중인 실행 시도는 그대로이고 다음 실행 시도부터 따른다. 실행 환경이 바뀌므로 준비 확인을 다시 시작한다. */
  owner.on("PUT /api/providers/isolation", async (req, res) => {
    const input = parseInput(res, updateIsolationInputSchema, req.body);
    if (!input) return;
    await complete(updateIsolation(db, input.isolated));
    gate.invalidate();
    readiness.checkAll();
    res.json(await registry.settings(db));
  });

  owner.on("PUT /api/providers/:providerId/limit", async (req, res) => {
    if (!registry.has(req.params.providerId)) return notFound(res);
    const input = parseInput(res, updateProviderLimitInputSchema, req.body);
    if (!input) return;
    await complete(
      updateProviderLimit(db, req.params.providerId, input.maxConcurrentRuns)
    );
    res.json(await registry.settings(db));
  });

  owner.on("GET /api/overview", async (_req, res) => {
    res.json(await getOverview(db, now()));
  });

  owner.on("GET /api/inbox", async (_req, res) => {
    res.json(await listInbox(db));
  });

  owner.on(
    "PUT /api/organizations/:id/inbox/:kind/:sourceId",
    async (req, res) => {
      const kind = inboxItemKindSchema.safeParse(req.params.kind);
      if (!kind.success) return refuseOwner(res, "not_found");
      const input = parseInput(res, updateInboxItemInputSchema, req.body);
      if (!input) return;
      respond(
        res,
        await complete(
          updateInboxItem(
            db,
            req.params.id,
            kind.data,
            req.params.sourceId,
            input
          )
        )
      );
    }
  );

  owner.on("GET /api/notifications", async (_req, res) => {
    res.json(await listOutbox(db));
  });

  const channelApi = channelRoutes();
  app.use(
    `/api/channels/${encodeURIComponent(channel.name)}`,
    channelApi.router
  );

  owner.on("GET /api/organizations/:id", async (req, res) => {
    const org = await findOrganization(db, req.params.id);
    if (!org) return notFound(res);
    res.json(org);
  });

  owner.on("GET /api/organizations/:id/network-policy", async (req, res) => {
    const policy = await readNetworkPolicy(db, req.params.id);
    if (!policy) return notFound(res);
    res.json(policy);
  });
  owner.on("PUT /api/organizations/:id/network-policy", async (req, res) => {
    const input = parseInput(res, updateNetworkPolicyInputSchema, req.body);
    if (!input) return;
    respond(res, await complete(updateNetworkPolicy(db, req.params.id, input)));
  });

  owner.on("PUT /api/organizations/:id/approval-policy", async (req, res) => {
    const input = parseInput(res, updateApprovalPolicyInputSchema, req.body);
    if (!input) return;
    respond(
      res,
      await complete(updateApprovalPolicy(db, req.params.id, input))
    );
  });

  const emptyCommand = (req: express.Request, res: express.Response) =>
    parseInput(res, emptyCommandInputSchema, req.body ?? {}) !== undefined;

  for (const command of organizationCommands)
    owner.on(`POST /api/organizations/:id/${command}`, async (req, res) => {
      if (!emptyCommand(req, res)) return;
      respond(
        res,
        await complete(controlOrganization(db, req.params.id, command))
      );
    });

  for (const command of agentCommands)
    owner.on(
      `POST /api/organizations/:id/agents/:agentId/${command}`,
      async (req, res) => {
        if (!emptyCommand(req, res)) return;
        respond(
          res,
          await complete(
            controlAgent(db, req.params.id, req.params.agentId, command)
          )
        );
      }
    );

  owner.on(
    "PUT /api/organizations/:id/agents/:agentId/heartbeat",
    async (req, res) => {
      const input = parseInput(res, updateHeartbeatInputSchema, req.body);
      if (!input) return;
      respond(
        res,
        await complete(
          updateHeartbeat(db, req.params.id, req.params.agentId, input, {
            now,
          })
        )
      );
    }
  );

  owner.on(
    "PUT /api/organizations/:id/agents/:agentId/provider",
    async (req, res) => {
      const input = parseInput(res, providerChoiceSchema, req.body);
      if (!input) return;
      const problem = await registry.checkChoice(input);
      if (problem) return refuseOwner(res, problem);
      respond(
        res,
        await complete(
          updateAgentProvider(db, req.params.id, req.params.agentId, input)
        )
      );
    }
  );

  owner.on("PATCH /api/organizations/:id/agents/:agentId", async (req, res) => {
    const input = parseInput(res, updateAgentProfileInputSchema, req.body);
    if (!input) return;
    respond(
      res,
      await complete(
        updateAgentProfile(db, req.params.id, req.params.agentId, input)
      )
    );
  });

  owner.on("GET /api/organizations/:id/dashboard", async (req, res) => {
    const timeZone = timeZoneSchema.safeParse(
      queryString(req.query.timeZone) ?? "UTC"
    );
    const result = timeZone.success
      ? await getOrganizationDashboard(db, req.params.id, {
          now: now(),
          timeZone: timeZone.data,
        })
      : ({ kind: "invalid_time_zone" } as const);
    if (result.kind === "not_found") return notFound(res);
    if (result.kind === "invalid_time_zone") {
      res.status(422).json({ error: { code: "invalid_time_zone" } });
      return;
    }
    res.json(result.dashboard);
  });

  owner.on("GET /api/organizations/:id/events", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(
      await listOrganizationEvents(db, req.params.id, {
        agentId: queryString(req.query.agentId),
      })
    );
  });

  const findChat = async (organizationId: string, conversationId?: string) => {
    const org = await findOrganization(db, organizationId);
    if (!org || !findLead(org.agents)) return undefined;
    const conversation =
      conversationId === undefined
        ? await findDefaultConversation(db, org.id)
        : await findConversation(db, org.id, conversationId);
    return conversation && { org, conversation };
  };
  const listChatMessages = async (
    req: express.Request<{ id: string }>,
    res: express.Response,
    conversationId?: string
  ) => {
    const chat = await findChat(req.params.id, conversationId);
    if (!chat) return notFound(res);
    const query = conversationPageQuerySchema.safeParse(req.query);
    const page =
      query.success &&
      (await listConversationPage(
        db,
        chat.org.id,
        chat.conversation.id,
        query.data
      ));
    if (!page || page === "invalid_cursor") {
      res.status(422).json({
        error: {
          code: "invalid_input",
          issues: query.success ? [] : query.error.issues,
        },
      });
      return;
    }
    res.json(page);
  };
  const listChatQueue = async (
    req: express.Request<{ id: string }>,
    res: express.Response,
    conversationId?: string
  ) => {
    const chat = await findChat(req.params.id, conversationId);
    if (!chat) return notFound(res);
    res.json(await listQueuedMessages(db, chat.org.id, chat.conversation.id));
  };
  const sendChatMessage = async (
    req: express.Request<{ id: string }>,
    res: express.Response,
    conversationId?: string
  ) => {
    const chat = await findChat(req.params.id, conversationId);
    if (!chat) return refuseOwner(res, "not_found");
    const input = parseInput(res, sendOwnerMessageInputSchema, req.body);
    if (!input) return;
    respond(
      res,
      await actions.sendOwnerMessage(chat.org, chat.conversation, input),
      201,
      (sent) => sent.message
    );
  };

  owner.on("GET /api/organizations/:id/conversations", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await listConversations(db, req.params.id));
  });

  owner.on("POST /api/organizations/:id/conversations", async (req, res) => {
    const org = await findOrganization(db, req.params.id);
    if (!org || !findLead(org.agents)) return refuseOwner(res, "not_found");
    const input = parseInput(res, sendOwnerMessageInputSchema, req.body);
    if (!input) return;
    respond(res, await actions.sendOwnerMessage(org, "new", input), 201);
  });

  owner.on(
    "GET /api/organizations/:id/conversations/:conversationId/messages",
    (req, res) => listChatMessages(req, res, req.params.conversationId)
  );

  owner.on(
    "GET /api/organizations/:id/conversations/:conversationId/queued-messages",
    (req, res) => listChatQueue(req, res, req.params.conversationId)
  );

  owner.on(
    "POST /api/organizations/:id/conversations/:conversationId/messages",
    (req, res) => sendChatMessage(req, res, req.params.conversationId)
  );

  owner.on(
    "PUT /api/organizations/:id/conversations/:conversationId/read",
    async (req, res) => {
      const input = parseInput(res, markConversationReadInputSchema, req.body);
      if (!input) return;
      const marked = await markConversationRead(
        db,
        req.params.id,
        req.params.conversationId,
        input.upToMessageId
      );
      if (marked === "not_found") return refuseOwner(res, "not_found");
      res.json(await listConversations(db, req.params.id));
    }
  );

  // 기본 대화. 대화 경로가 생기기 전의 조회·보내기와 같다.
  owner.on("GET /api/organizations/:id/messages", (req, res) =>
    listChatMessages(req, res)
  );

  owner.on("GET /api/organizations/:id/queued-messages", (req, res) =>
    listChatQueue(req, res)
  );

  owner.on("POST /api/organizations/:id/messages", (req, res) =>
    sendChatMessage(req, res)
  );

  for (const command of ["edit", "withdraw", "send-now"] as const)
    owner.on(
      `POST /api/organizations/:id/messages/:messageId/${command}`,
      async (req, res) => {
        const { id, messageId } = req.params;
        let result;
        switch (command) {
          case "edit": {
            const input = parseInput(
              res,
              editQueuedMessageInputSchema,
              req.body
            );
            if (!input) return;
            result = editQueuedMessage(db, id, messageId, input.body);
            break;
          }
          case "withdraw": {
            if (!emptyCommand(req, res)) return;
            result = withdrawQueuedMessage(db, id, messageId, { now });
            break;
          }
          case "send-now": {
            if (!emptyCommand(req, res)) return;
            result = sendQueuedMessageNow(db, id, messageId);
            break;
          }
        }
        respond(res, await complete(result));
      }
    );

  // `?status=running`은 최근 목록과 달리 진행 중 실행 시도를 모두 돌려준다(대시보드의 실행 중·취소 정리 중 개수).
  owner.on("GET /api/organizations/:id/runs", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(
      req.query.status === "running"
        ? await listRunningRuns(db, req.params.id)
        : await listRuns(db, req.params.id, {
            agentId: queryString(req.query.agentId),
          })
    );
  });

  owner.on("GET /api/organizations/:id/runs/:runId", async (req, res) => {
    const run = await findRunDetail(db, req.params.id, req.params.runId);
    if (!run) return notFound(res);
    res.json(run);
  });

  owner.on("GET /api/organizations/:id/agents/:agentId", async (req, res) => {
    const agent = await findAgentDetail(db, req.params.id, req.params.agentId);
    if (!agent) return notFound(res);
    res.json(agent);
  });

  owner.on(
    "GET /api/organizations/:id/agents/:agentId/instructions",
    async (req, res) => {
      const found = await findAgentInstructions(
        db,
        req.params.id,
        req.params.agentId
      );
      if (!found) return notFound(res);
      res.json(found);
    }
  );

  const copyRef = ({
    params,
  }: express.Request<{ id: string; agentId: string; copyId: string }>) => ({
    organizationId: params.id,
    agentId: params.agentId,
    copyId: params.copyId,
  });

  owner.on(
    "PUT /api/organizations/:id/agents/:agentId/instructions/:copyId",
    async (req, res) => {
      const input = parseInput(res, editInstructionCopyInputSchema, req.body);
      if (!input) return;
      respond(
        res,
        await complete(editInstructionCopy(db, copyRef(req), input, source))
      );
    }
  );

  owner.on(
    "GET /api/organizations/:id/agents/:agentId/instructions/:copyId/revisions",
    async (req, res) => {
      const list = await listInstructionRevisions(db, copyRef(req));
      if (!list) return notFound(res);
      res.json(list);
    }
  );

  owner.on(
    "GET /api/organizations/:id/agents/:agentId/instructions/:copyId/revisions/:number",
    async (req, res) => {
      const number = /^[1-9]\d*$/.test(req.params.number)
        ? Number(req.params.number)
        : 0;
      const revision = await findInstructionRevision(db, copyRef(req), number);
      if (!revision) return notFound(res);
      res.json(revision);
    }
  );

  owner.on("GET /api/organizations/:id/flow-template", async (req, res) => {
    const template = await findFlowTemplate(db, req.params.id);
    if (!template) return notFound(res);
    res.json(template);
  });

  owner.on("GET /api/organizations/:id/tasks", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await listTasks(db, req.params.id));
  });

  owner.on("GET /api/organizations/:id/tasks/:taskId", async (req, res) => {
    const task = await findTaskDetail(db, req.params.id, req.params.taskId);
    if (!task) return notFound(res);
    res.json(task);
  });

  owner.on(
    "POST /api/organizations/:id/tasks/:taskId/comments",
    async (req, res) => {
      const input = parseInput(res, addTaskCommentInputSchema, req.body);
      if (!input) return;
      respond(
        res,
        await complete(
          insertOwnerTaskComment(
            db,
            req.params.id,
            req.params.taskId,
            input.body,
            source
          )
        ),
        201
      );
    }
  );

  owner.on("GET /api/organizations/:id/artifacts", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await listArtifacts(db, req.params.id));
  });

  owner.on(
    "GET /api/organizations/:id/artifacts/:artifactId",
    async (req, res) => {
      const artifact = await findArtifact(
        db,
        req.params.id,
        req.params.artifactId
      );
      if (!artifact) return notFound(res);
      res.json(artifact);
    }
  );

  owner.on("GET /api/organizations/:id/research-map", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await getResearchMap(db, req.params.id));
  });

  owner.on(
    "GET /api/organizations/:id/research-nodes/:nodeId",
    async (req, res) => {
      const node = await findResearchNodeDetail(
        db,
        req.params.id,
        req.params.nodeId
      );
      if (!node) return notFound(res);
      res.json(node);
    }
  );

  const mapEdit =
    <S extends z.ZodType, P extends { id: string }>(
      schema: S,
      command: (input: z.infer<S>, params: P) => MapCommand,
      status = 200
    ): express.RequestHandler<P> =>
    async (req, res) => {
      const input = parseInput(res, schema, req.body ?? {});
      if (input === undefined) return;
      respond(
        res,
        await complete(
          editResearchMap(db, req.params.id, command(input, req.params), source)
        ),
        status
      );
    };

  owner.on(
    "POST /api/organizations/:id/research-nodes",
    mapEdit(
      createResearchNodeInputSchema,
      (input) => ({ op: "create_node", input }),
      201
    )
  );
  owner.on(
    "PATCH /api/organizations/:id/research-nodes/:nodeId",
    mapEdit(updateResearchNodeInputSchema, (input, { nodeId }) => ({
      op: "update_node",
      nodeId,
      input,
    }))
  );
  owner.on(
    "POST /api/organizations/:id/research-nodes/:nodeId/parent",
    mapEdit(changeResearchNodeParentInputSchema, (input, { nodeId }) => ({
      op: "change_parent",
      nodeId,
      parentNodeId: input.parentNodeId,
    }))
  );
  owner.on(
    "POST /api/organizations/:id/research-links",
    mapEdit(
      addResearchLinkInputSchema,
      (input) => ({ op: "add_link", input }),
      201
    )
  );
  for (const op of ["discard_node", "restore_node"] as const)
    owner.on(
      `POST /api/organizations/:id/research-nodes/:nodeId/${op === "discard_node" ? "discard" : "restore"}`,
      mapEdit(emptyCommandInputSchema, (_input, { nodeId }) => ({
        op,
        nodeId,
      }))
    );

  owner.on("GET /api/organizations/:id/approvals", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await listApprovals(db, req.params.id));
  });

  owner.on(
    "GET /api/organizations/:id/approvals/:approvalId",
    async (req, res) => {
      const approval = await findApproval(
        db,
        req.params.id,
        req.params.approvalId
      );
      if (!approval) return notFound(res);
      res.json(approval);
    }
  );

  owner.on(
    "POST /api/organizations/:id/approvals/:approvalId/decision",
    async (req, res) => {
      const input = parseInput(res, decideApprovalInputSchema, req.body);
      if (!input) return;
      respond(
        res,
        await actions.decideApproval(
          req.params.id,
          req.params.approvalId,
          input
        )
      );
    }
  );

  owner.on("GET /api/organizations/:id/results", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await listResultSubmissions(db, req.params.id));
  });

  owner.on(
    "GET /api/organizations/:id/results/:submissionId",
    async (req, res) => {
      const submission = await findResultSubmission(
        db,
        req.params.id,
        req.params.submissionId
      );
      if (!submission) return notFound(res);
      res.json(submission);
    }
  );

  owner.on(
    "POST /api/organizations/:id/results/:submissionId/decision",
    async (req, res) => {
      const input = parseInput(res, decideResultInputSchema, req.body);
      if (!input) return;
      respond(
        res,
        await actions.decideResult(
          req.params.id,
          req.params.submissionId,
          input
        )
      );
    }
  );

  owner.finish();

  app.use("/api", (_req, res) => notFound(res));

  if (webDistDir && fs.existsSync(webDistDir)) serveWebFiles(app, webDistDir);

  app.use(serverErrors);

  accepted.add(server);
  server.on("request", app);
  /** 끄기 시작 뒤 받은 요청은 처리하되 응답 뒤 연결을 닫아, 같은 연결로 요청이 이어지지 않게 한다. */
  let stopping = false;
  server.prependListener("request", (_req, res) => {
    if (stopping) res.setHeader("Connection", "close");
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    void track(work, { kind: "event_stream_connection" }, () =>
      upgrade(req, socket, head).catch((error: unknown) => {
        diagnostic(
          "error",
          "event-stream.open-failed",
          "a connection could not be opened",
          { cause: error }
        );
        refuse(socket, 500);
      })
    );
  });

  async function upgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer
  ) {
    if (!fromTrustedSource(req, publicOrigins)) return refuse(socket, 403);
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== eventStreamPath) return refuse(socket, 404);
    const organizationId = url.searchParams.get("organizationId");
    let scope: StreamScope = { kind: "all" };
    if (organizationId !== null) {
      if (!(await findOrganization(db, organizationId)))
        return refuse(socket, 404);
      scope = { kind: "organization", organizationId };
    }
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, scope));
  }

  function attach(ws: WebSocket, scope: StreamScope) {
    const send = (frame: StreamFrame) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
    };
    const unsubscribeEvents = hub.subscribe(scope, (event) =>
      send({ type: "event", event })
    );
    const settingsChanged = () => send({ type: "settings_changed" });
    const unsubscribeSettings = hub.subscribeSettings(settingsChanged);
    const unsubscribeCleanup = cleanupList.subscribe(settingsChanged);
    const unsubscribe = () => {
      unsubscribeEvents();
      unsubscribeSettings();
      unsubscribeCleanup();
    };
    ws.on("close", unsubscribe);
    // `ws`는 끊긴 연결(ECONNRESET 등)을 `close`로만 알린다. 여기 오는 것은 규약에 맞지 않는 frame이나 보내기 실패다.
    ws.on("error", (error) => {
      unsubscribe();
      diagnostic(
        "warn",
        "event-stream.connection-failed",
        "an Event stream connection failed",
        { cause: error }
      );
    });
    send({ type: "ready" });
  }

  let stopStep: string | undefined;
  /**
   * 정상 종료와 시작 실패가 같은 길을 쓰므로, 각 부분은 시작하지 않았거나 일부만 시작했어도 닫을 수 있어야 한다.
   * heartbeat가 새 깨우기를 만들지 않게 먼저 닫은 뒤 실행 시도를 끝낸다. 그 사이 쌓인 알림은 outbox에 남아 다음 시작에 보낸다.
   */
  const stop = async () => {
    stopping = true;
    lateWork.beginClose();
    // 한 부분을 닫다 실패해도 나머지(특히 포트)는 닫고, 실패는 모두 닫은 뒤에 알린다.
    const steps = [
      ["heartbeats", () => heartbeats.close()],
      ["compactions", () => compactions.close()],
      [
        "relay failure watches",
        () => {
          for (const unwatch of stopRelayWatch.splice(0)) unwatch();
        },
      ],
      ["readiness checks", () => readiness.close()],
      ["runs", () => dispatcher.close()],
      ["isolation gate", () => gate.close()],
      // 실행 시도가 모두 끝난 뒤 남은 중계를 닫고 정책을 뗀다.
      [
        "isolation relay",
        async () => {
          stopRevalidating();
          await relay?.close();
        },
      ],
      ["notifications", () => notifications.close()],
      ["notification channel", () => channel.close()],
      // 끄는 중에 받은 요청은 응답 뒤 연결을 닫으므로 기다림이 이어지지 않는다. 처리기가 끝나지 않으면 main의 정리 시한이 실패로 끝낸다.
      [
        "requests",
        async () => {
          for (const client of wss.clients) client.terminate();
          wss.close();
          // 닫기 실패는 연결 정리를 마친 뒤 드러낸다(기다리는 동안 처리되지 않은 거절로 두지 않는다).
          let closeFailure: unknown;
          const closed = new Promise<void>((resolve) => {
            // 듣기에 실패한 시작에는 닫을 듣기가 없다.
            if (!server.listening) return resolve();
            server.close((error) => {
              if (error) closeFailure = error;
              resolve();
            });
          });
          await work.idle();
          stopStep = "connections";
          server.closeAllConnections();
          await closed;
          if (closeFailure !== undefined) throw closeFailure;
        },
      ],
      // 부른 쪽이 곧 DB를 닫는다. 앞 단계들이 도는 동안 끝난 일은 기다림을 더하지 않는다.
      [
        "late work",
        async () => {
          const left = await lateWork.ended();
          if (left.length)
            diagnostic(
              "warn",
              "server.late-work-left",
              "work whose result was already decided did not end in time; the server closes without it",
              { fields: { left } }
            );
        },
      ],
    ] as const;
    try {
      await attemptAll(
        steps.map(([step, close]) => () => {
          stopStep = step;
          return close();
        }),
        "stopping the server failed"
      );
    } finally {
      stopStep = "done";
    }
  };
  try {
    // 듣기 전에 이미 중계·알림 채널에 붙었으므로, 듣기의 실패도 그것을 떼고 거절한다(아래 `catch`).
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    const { address, port: heardPort } = listeningAddress(server);
    listening = {
      url: `http://${authority({ host: reachable(address), port: heardPort })}`,
      port: heardPort,
    };
    // 감독 실행기를 준비하지 못해도 서버는 뜨고, 실행 시도는 띄우지 않고 그 이유로 실패한다.
    // 남은 실행 시도의 복구도 표식 정리를 실행기로 하므로 먼저 준비한다.
    await prepareRunSupervisor(clock);
    // 결과를 받지 못한 끼워 넣기를 줄 세운 메시지로 되돌리고 남은 실행 시도를 복구한다. 그 뒤에 heartbeat가 새 깨우기를 만든다.
    await recoverProviderProcesses(dataDir, clock);
    // 지난 실행이 남긴 이 제품 폴더의 컨테이너를 실행 시도를 시작하기 전에 지운다. Docker 환경이 없으면 건너뛴다.
    const containers = await gate.removeOrphans();
    // 남은 폴더는 그 폴더를 쓰던 프로그램과 컨테이너의 끝을 위에서 확인한 뒤에 지운다.
    await collectRunFolders(dataDir, containers, clock);
    await cleanupAntigravityWorkspaces(dataDir, clock);
    await recoverInterruptedSteers(db);
    await compactions.recover();
    await dispatcher.start();
    compactions.start();
    readiness.checkAll();
    heartbeats.start();
    notifications.start();
    await channel.listen({
      inlet: channelInlet({
        channel: channel.name,
        db,
        actions,
      }),
      routes: channelApi.routes,
    });
  } catch (error) {
    // 연 것을 끈 뒤에만 거절해, 거절을 받은 쪽이 끄기가 끝났음을 알게 한다.
    const stopFailures = await attemptEach([stop]);
    if (stopFailures.length)
      throw new FailedStartCleanup(error, stopFailures[0]);
    throw error;
  }

  return {
    url: heard().url,
    progress: () =>
      stopStep === undefined
        ? "running"
        : stopStep === "done"
          ? "stopped"
          : stopStep === "requests"
            ? `waiting for requests: ${[...new Set(work.pending().map(workLabel))].join(", ")}`
            : `closing ${stopStep}`,
    close: stop,
  };
}

const queryString = (value: unknown) =>
  typeof value === "string" ? value : undefined;

function fakeChannelResponse(
  result: ChannelReplyResult,
  answer: ChannelAnswer
): ChannelResponse {
  switch (result.kind) {
    case "ok":
      return { status: answer.kind === "text" ? 201 : 200, body: result.value };
    case "invalid_input":
      return { status: 422, body: invalidInputBody(result.issues) };
    case "refused": {
      const response = responseOfRefusal(result.reason);
      if (!response)
        invariantBroken(
          `no response code for channel refusal ${result.reason}`
        );
      const [code, status] = response;
      return { status, body: { error: { code } } };
    }
  }
}

function notFound(res: express.Response) {
  res.status(404).json({ error: { code: "not_found" } });
}

function parseInput<S extends z.ZodType>(
  res: express.Response,
  schema: S,
  body: unknown
): z.infer<S> | undefined {
  const input = schema.safeParse(body);
  if (input.success) return input.data;
  res.status(422).json(invalidInputBody(input.error.issues));
  return undefined;
}

const invalidInputBody = (issues: unknown) => ({
  error: { code: "invalid_input", issues },
});

function refuseOwner(res: express.Response, reason: OwnerRefusal) {
  const [code, status] = ownerRefusalResponses[reason];
  res.status(status).json({ error: { code } });
}

function respond<T>(
  res: express.Response,
  outcome: Outcome<T, OwnerRefusal>,
  status = 200,
  body: (value: T) => unknown = (value) => value
) {
  if (outcome.kind === "refused") return refuseOwner(res, outcome.reason);
  res.status(status).json(body(outcome.value));
}

/** 모든 주소로 듣는 서버를 이 컴퓨터에서 부를 주소. 실행 시도가 이 주소로 조직 도구를 부른다. */
function reachable(address: string) {
  const heardAt = socketAddress(address);
  if (heardAt === "0.0.0.0") return "127.0.0.1";
  return heardAt === "::" ? "::1" : heardAt;
}

function refuse(socket: Duplex, status: number) {
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
  );
}
