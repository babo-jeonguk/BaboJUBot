import {
  recoverProviderProcesses,
  cleanupAntigravityWorkspaces,
  type DockerEnvironment,
} from "@babojubot/runtime";
import { prepareSupervisor } from "@babojubot/process";
import { CompactionScheduler } from "./compaction.ts";
import { Workspaces } from "./workspace.ts";
import { InFlight, trackHandlers } from "./in-flight.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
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
  orIfUnreadable,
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
  type ChannelRoute,
  type NotificationChannel,
  type ProviderConnection,
  type RuntimeAdapter,
  type StreamFrame,
  type StreamScope,
  attemptAll,
} from "@babojubot/contracts";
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
import type { z } from "zod";
import { WebSocketServer, type WebSocket } from "ws";
import {
  applyAfterCommit,
  completeStored,
  type Outcome,
} from "./after-commit.ts";
import { channelInlet } from "./channel-replies.ts";
import { RunDispatcher } from "./dispatcher.ts";
import { EventHub } from "./event-hub.ts";
import {
  defaultHarnessDir,
  leadRoleOf,
  loadHarnessLibrary,
} from "./harness.ts";
import { HeartbeatScheduler } from "./heartbeat.ts";
import { IsolationGate } from "./isolation.ts";
import { NotificationRelay } from "./notifications.ts";
import { ownerRefusalResponses, type OwnerRefusal } from "./problems.ts";
import { createProviderRegistry } from "./providers.ts";
import { ReadinessMonitor } from "./readiness.ts";
import { RefusalLog } from "./refusal-log.ts";
import { createRunRequestAssembler } from "./run-request.ts";
import { orgToolsRouter } from "./tools.ts";
import { createUserActions } from "./user-actions.ts";

/**
 * JSON 요청 본문 크기 상한(바이트). 계약상 가장 큰 본문은 지침 사본 편집(UTF-8 {@link instructionMaxBytes}바이트)과
 * 산출물(최대 {@link artifactContentMaxLength}자)이다. 한 바이트(제어 문자)나 한 글자(UTF-16 code unit)는 JSON에서 최대
 * 6바이트(`\uXXXX`)이므로 그만큼과 나머지 필드의 여유를 둔다. 크기 제한은 Zod 계약이 맡고, 이 상한은 그 계약을 막지 않는 바깥 경계다.
 */
export const jsonBodyLimitBytes =
  Math.max(artifactContentMaxLength, instructionMaxBytes) * 6 + 64 * 1024;

export type ServerOptions = {
  db: Database;
  port: number;
  host?: string;
  /** 빌드한 대시보드. 있으면 API 밖의 경로에 SPA로 제공한다. */
  webDistDir?: string;
  /**
   * 이름 붙은 프로바이더 연결. 실행 시도마다 그 에이전트의 연결이 맡는다. 기본은 가짜 프로바이더(`fake`) 하나다.
   * 연결 ID는 겹칠 수 없고, 적어도 하나가 있어야 한다.
   */
  providers?: ProviderConnection[];
  /** 기본 가짜 프로바이더 연결의 adapter만 바꾼다. 테스트가 시나리오를 주입한다. `providers`와 함께 쓰지 않는다. */
  runtime?: RuntimeAdapter;
  /** 기록 시각에 쓰는 시계. 테스트가 주입한다. */
  now?: () => Date;
  /** 하네스 라이브러리 디렉터리. 기본은 저장소의 `harness/`. */
  harnessDir?: string;
  dataDir?: string;
  /** 지난 heartbeat를 확인하는 간격(ms). heartbeat 간격은 분 단위이므로 그보다 충분히 짧다. */
  heartbeatPollMs?: number;
  /**
   * 알림을 보내고 답을 받는 메시지 앱 채널. 목록으로 받지만 지금은 하나만 허용하며 둘 이상이면 시작 오류다
   * (여러 채널 동시 전송은 후속). 기본은 가짜 채널이고, 테스트는 실패하는 채널을 주입한다.
   */
  notificationChannels?: NotificationChannel[];
  /** 신호 없이 알림 outbox를 확인하는 간격(ms). 실패한 전송의 재시도 예정도 이때 확인한다. */
  notificationPollMs?: number;
  /** 격리 실행의 Docker 환경과 컨테이너에서 막혀야 하는 이 컴퓨터의 다른 포트(DB). 없으면 격리를 켜도 실제 연결은 준비안됨이다. */
  isolation?: { docker: DockerEnvironment; protectedPorts: number[] };
  /** 듣기 시작한 순간 그 주소(`url`)로 한 번 부른다. 시작은 그 뒤 남은 실행 시도의 복구까지 기다렸다가 돌아온다. */
  onListening?: (url: string) => void;
  /**
   * 시작이 실패했을 때 그 시작이 연 것을 닫는 일(`closing`)을 시작이 거절하기 전에 한 번 알린다. 듣기 뒤의 실패면 시작이 스스로 시작한
   * 끄기(`close`와 같은 일)이고 그 끄기의 실패로 거절한다(시작의 거절은 원래 오류 그대로이고 끄기의 실패는 진단에도 남는다). 듣기 전의
   * 실패(설정 검사, 듣기 실패)는 연 것이 없어 이미 끝난 일이다. 부른 쪽은 이것으로 실패한 시작의 끝을 확인한다. 받는 쪽이 던지거나
   * 거절해도 시작의 거절과 끄기는 그대로이고, 그 실패는 진단으로 남는다.
   */
  onFailedStartClose?: (closing: Promise<void>) => void | PromiseLike<unknown>;
};

/**
 * 듣기 뒤에 실패한 시작이 연 것을 끄다가 그 끄기도 실패했다. 시작은 연 것을 끈 뒤에만 거절하므로, 이 형이 아닌 거절은 끄기를 마친
 * 것이다. `cause`는 시작을 막은 원래 오류, `stopFailure`는 끄기의 실패다. 정리를 보고하는 쪽(main.ts)은 두 원인 코드를 함께 남긴다.
 */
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
  /** 깨우기 대기열이 비고 실행 중인 실행 시도가 모두 끝날 때까지 기다린다. 테스트 helper. */
  drain: () => Promise<void>;
  /** 이 에이전트가 받은 촉진의 처리가 끝날 때까지 기다린다(`RunDispatcher.handled`). 테스트 helper. */
  kickHandled: (agentId: string) => Promise<void>;
  /** 주입한 시계의 지금 시각으로 지난 heartbeat를 처리한다. 테스트 helper(서버는 주기적으로 스스로 확인한다). */
  tickHeartbeats: () => Promise<void>;
  tickCompactions: () => Promise<void>;
  /** 주입한 시계의 지금 시각으로 보낼 차례인 알림을 모두 보내 본다. 테스트 helper(서버는 스스로 보낸다). */
  deliverNotifications: () => Promise<void>;
  /**
   * 끄는 중이면 지금 단계. 처리 중인 요청을 기다리면 `waiting for requests: GET /api/inbox, …`, 아니면 `closing <단계>`다.
   * 끄기 전에는 `running`, 끝나면 `stopped`. 진입점이 정리 시한을 넘기면 알린다.
   */
  progress: () => string;
  /**
   * 진행 중인 실행 시도를 취소하고 프로바이더가 정리를 끝낸 뒤 서버를 닫는다. DB는 닫지 않는다.
   * 한 부분을 닫다 실패해도 나머지를 닫고, 모두 닫은 뒤 그 실패들을 던진다.
   */
  close: () => Promise<void>;
};

/** 사용자 API와 전용 도구 listener 모두 이 JSON 오류 계약으로 답한다. */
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
  console.error(`[server] a request failed (${failureCode(error)})`);
  res.status(500).json({ error: { code: "internal" } });
};

export async function startServer(
  options: ServerOptions
): Promise<RunningServer> {
  let announced = false;
  /** 실패한 시작의 닫기를 한 번 알린다. 받는 쪽의 실패는 시작과 끄기에 닿지 않게 진단으로만 남긴다. */
  const announceClose = (closing: Promise<void>) => {
    announced = true;
    // 받는 쪽은 지금 부른다(executor는 동기로 돈다). 동기 던짐·Promise·thenable·다른 realm의 Promise가 모두 이 Promise 하나의 거절로
    // 모여 진단으로만 남는다.
    new Promise<unknown>((resolve) => {
      resolve(options.onFailedStartClose?.(closing));
    }).catch((error: unknown) =>
      console.error(
        `[server] the observer of a failed start's close failed (${failureCode(error)})`
      )
    );
  };
  try {
    return await openServer(options, announceClose);
  } catch (error) {
    // 듣기 전의 실패: 그때까지는 객체를 만들기만 하고 아무것도 열지 않으므로(입출력 없음) 닫을 것이 없다.
    if (!announced) announceClose(Promise.resolve());
    throw error;
  }
}

/** 서버를 열고 시작한다(`startServer`의 몸). 듣기 뒤에 실패하면 연 것을 끄고 그 끄기를 `announceClose`로 알린 뒤 원래 오류로 거절한다. */
async function openServer(
  {
    db,
    port,
    host = "127.0.0.1",
    webDistDir,
    providers,
    runtime,
    now = () => new Date(),
    harnessDir = defaultHarnessDir,
    dataDir = path.resolve(process.env.BABOJUBOT_HOME ?? ".babojubot"),
    heartbeatPollMs = 5_000,
    notificationChannels = [
      createFakeChannel({
        record: (n) => recordFakeChannelMessage(db, n),
        list: () => listFakeChannelMessages(db),
        respond: fakeChannelResponse,
      }),
    ],
    notificationPollMs = 5_000,
    isolation,
    onListening,
  }: ServerOptions,
  announceClose: (closing: Promise<void>) => void
): Promise<RunningServer> {
  if (notificationChannels.length !== 1)
    throw new Error(
      `exactly one notification channel is supported, got ${notificationChannels.length}`
    );
  const channel = notificationChannels[0]!;
  if (providers && runtime)
    throw new Error("pass either providers or runtime, not both");
  const connections: ProviderConnection[] = providers ?? [
    createFakeProvider({ adapter: runtime }),
  ];
  const hub = new EventHub();
  // 조직 도구만 담은 앱. 라우터는 dispatcher·압축을 만든 뒤에 건다. 전용 listener는 처음 필요할 때 연다.
  const toolsApp = express();
  /** 두 앱의 처리기, Event stream 연결 확인, 격리 중계가 시작한 DB 작업 중 아직 끝나지 않은 것. */
  const inFlight = new InFlight();
  trackHandlers(toolsApp, inFlight);
  /** 인증 중계 실패 알림의 해제. 서버를 끌 때 푼다. */
  const stopRelayWatch: (() => void)[] = [];
  const connectionOf = (id: string) =>
    connections.find((connection) => connection.id === id);
  let url = "";
  const protectedPorts = () => [
    Number(new URL(url).port),
    ...(isolation?.protectedPorts ?? []),
  ];
  const gate = new IsolationGate({
    docker: isolation?.docker,
    protectedPorts,
    readIsolated: async () => (await readProviderDefaults(db)).isolated,
    hostUrl: () => url,
  });
  const readiness = new ReadinessMonitor({
    save: (provider, check, checkedAt) =>
      saveProviderReadiness(db, provider, check, checkedAt),
    connections,
    hub,
    now,
    before: (connection) => gate.readiness(connection),
  });
  const registry = createProviderRegistry(connections, {
    checking: (id) => readiness.checking(id),
  });
  const workspaces = new Workspaces(dataDir, db);
  const dispatcher = new RunDispatcher({
    db,
    hub,
    providers: registry.adapters,
    now,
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
    place: (provider) => gate.place(connectionOf(provider)),
  });
  const heartbeats = new HeartbeatScheduler({
    db,
    hub,
    dispatcher,
    now,
    pollMs: heartbeatPollMs,
  });
  const notifications = new NotificationRelay({
    db,
    hub,
    channel,
    now,
    pollMs: notificationPollMs,
  });
  const source = { newId: randomUUID, now };
  const afterCommit = {
    hub,
    dispatcher,
    ensureWorkspace: (id: string) => workspaces.ensure(id),
  };
  /**
   * 사용자가 한 일 하나: 저장한 뒤 commit 뒤 할 일(Event 알리기·취소·조직 재개·깨우기)을 하고 돌려줄 값 또는 거부 이유를 돌려준다.
   * 사용자 HTTP 경로가 모두 이 길을 쓴다. 알림이 실패해도 저장된 결과는 그대로다.
   * 사용자 메시지·승인 결정·결과 검토는 웹과 채널이 함께 쓰는 {@link createUserActions}가 이 순서를 맡는다.
   */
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
  trackHandlers(app, inFlight);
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
  // 컨테이너용 전용 listener의 앱. 조직 도구만 있고 사용자 경로는 없다.
  // 인증 중계(#148)는 요청 본문을 그대로 상류로 흘려보내므로 JSON 해석 앞에 둔다. 컨테이너가 닿는 조직 도구 listener에만 있다.
  for (const connection of connections) {
    const relay = connection.credentialRelay;
    if (!relay) continue;
    toolsApp.use(
      `/api/relay/${encodeURIComponent(connection.id)}`,
      (req, res) => relay.handle(req, res)
    );
    // 중계가 실패하면 준비 상태를 다시 확인해 준비안됨으로 보이고 새 실행을 막는다.
    stopRelayWatch.push(
      relay.onFailure(() => void readiness.check(connection.id))
    );
  }
  toolsApp.use(express.json({ limit: jsonBodyLimitBytes }));
  toolsApp.use(orgToolsBasePath, compactionTools);
  toolsApp.use(orgToolsBasePath, organizationTools);
  toolsApp.use((_req, res) => notFound(res));
  toolsApp.use(serverErrors);
  // 격리 실행의 중계에 정책·조직 도구를 붙인다(#149). 붙이기 전에는 실행 시도 컨테이너가 시작하지 않는다.
  // 거부는 실행 활동에 이유와 함께 남긴다(같은 목적지·이유는 실행 시도마다 한 번, 많아도 50번까지).
  // 실행 시도가 끝나면 그 실행 시도의 기록 상태를 버린다.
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
  // 허용 목록을 줄이거나 단계가 바뀌어(예: 연구 진행 → 일시정지·최종 완료) 더 이상 허용되지 않는 열린 연결을 끊는다.
  // 조직의 상태 변화 Event마다 그 조직의 열린 중계를 다시 본다(실행 시도 활동 Event는 정책을 바꾸지 않아 건너뛴다).
  const stopRevalidating = relay
    ? hub.subscribe({ kind: "all" }, (event) => {
        if (event.type.startsWith("run.")) {
          if (event.type === "run.finished")
            refusals.finished(event.payload.runId);
          return;
        }
        void inFlight
          .track(
            () => relay.revalidate(event.organizationId),
            "isolation relay policy revalidation"
          )
          .catch((error: unknown) =>
            console.error(
              `[isolation] relay policy revalidation failed (${failureCode(error)})`
            )
          );
      })
    : () => {};
  relay?.attach({
    research: (identity) =>
      inFlight.track(
        async () =>
          (await loadResearchDestinations(db, identity.organizationId)) ?? [],
        "isolation relay policy lookup"
      ),
    tools: toolsApp,
    protectedPorts,
    refused: (identity, { host, port, reason }) => {
      const target = `${host.slice(0, 253)}:${port}`;
      console.warn(`[isolation] relay refused ${target} (${reason})`);
      const runId = identity.runId;
      if (!runId) return;
      const key = `${target} ${reason}`;
      void inFlight
        .track(
          () =>
            refusals.record(
              runId,
              key,
              `외부 연결 거부: ${target}. ${egressRefusalMessages[reason]}`
            ),
          "isolation relay refusal record"
        )
        .catch((error: unknown) =>
          console.error(
            `[isolation] relay refusal record failed (${failureCode(error)})`
          )
        );
    },
  });

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.get("/api/organizations", async (_req, res) => {
    res.json(await listOrganizations(db));
  });

  /**
   * 조직 생성. 사용자가 적은 연구 목표·완료 기준과 함께 조직·Lead·Lead의 Role·Soul 사본·Lead 깨우기·Event를 한 transaction으로
   * 저장한 뒤에만 Event를 알리고 Lead의 실행 시도를 촉진한다. Lead 사본과 기본 heartbeat 간격은 지금의 하네스 라이브러리 Lead Role에서 받는다.
   * Lead의 프로바이더·모델은 사용자가 고른 값이고, 고르지 않았으면 지금의 전역 Lead 기본값이다. 이 서버에 없는 연결이나
   * 그 연결의 목록에 없는 모델은 422 `unknown_provider`·`unknown_model`이다.
   */
  app.post("/api/organizations", async (req, res) => {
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

  /** 전역 프로바이더 설정: Lead·작업자 기본값과 이 서버에 등록된 연결마다 모델 목록·동시 실행 상한·지원하는 일·준비 상태. */
  app.get("/api/providers", async (_req, res) => {
    res.json(await registry.settings(db));
  });

  /**
   * 전역 설정 화면을 열었다: 모든 연결의 준비 확인을 시작하고 기다리지 않는다(202). 확인 중과 결과는 `settings_changed` 신호 뒤
   * 프로바이더 설정을 다시 불러오면 보인다.
   */
  app.post("/api/providers/readiness", (_req, res) => {
    gate.invalidate();
    readiness.checkAll();
    res.status(202).json({});
  });

  /** `다시 확인`: 연결 하나를 확인해 저장한 뒤의 프로바이더 설정을 돌려준다. 이 서버에 없는 연결은 404다. */
  app.post("/api/providers/:providerId/readiness", async (req, res) => {
    if (!registry.has(req.params.providerId)) return notFound(res);
    gate.invalidate();
    await readiness.check(req.params.providerId);
    res.json(await registry.settings(db));
  });

  /**
   * Lead·작업자 기본값 변경. 사용자만 바꾸며 이미 있는 에이전트는 그대로다. 바꾼 뒤의 프로바이더 설정을 돌려준다.
   * 전역 설정이라 조직 Event는 남지 않고, 다른 화면에는 `settings_changed` 신호가 간다.
   */
  app.put("/api/providers/defaults", async (req, res) => {
    const input = parseInput(res, updateProviderDefaultsInputSchema, req.body);
    if (!input) return;
    for (const choice of [input.leadDefault, input.workerDefault]) {
      const problem = await registry.checkChoice(choice);
      if (problem) return refuseOwner(res, problem);
    }
    await complete(updateProviderDefaults(db, input));
    res.json(await registry.settings(db));
  });

  /**
   * 격리 실행 켜기·끄기. 누르면 바로 저장하고 바꾼 뒤의 프로바이더 설정을 돌려준다. 진행 중인 실행 시도는 그대로이며 다음 실행 시도부터 따른다.
   * 실행 환경이 바뀌므로 모든 연결의 준비 확인을 다시 시작한다(기다리지 않음).
   */
  app.put("/api/providers/isolation", async (req, res) => {
    const input = parseInput(res, updateIsolationInputSchema, req.body);
    if (!input) return;
    await complete(updateIsolation(db, input.isolated));
    gate.invalidate();
    readiness.checkAll();
    res.json(await registry.settings(db));
  });

  /**
   * 프로바이더 연결의 동시 실행 상한 변경(0은 무제한). 줄여도 진행 중인 실행 시도는 끊지 않고, 늘리면 기다리던 깨우기가 곧 시작한다.
   * 이 서버에 없는 연결은 404다. 바꾼 뒤의 프로바이더 설정을 돌려준다.
   */
  app.put("/api/providers/:providerId/limit", async (req, res) => {
    if (!registry.has(req.params.providerId)) return notFound(res);
    const input = parseInput(res, updateProviderLimitInputSchema, req.body);
    if (!input) return;
    await complete(
      updateProviderLimit(db, req.params.providerId, input.maxConcurrentRuns)
    );
    res.json(await registry.settings(db));
  });

  /** 홈 개요. 모든 조직의 진행 중 실행 시도 수와 합계(취소 정리 중은 따로 센 수도). */
  app.get("/api/overview", async (_req, res) => {
    res.json(await getOverview(db, now()));
  });

  /** Inbox. 모든 조직의 승인 요청·결과 제출(결정한 것 포함)과 실패한 실행 시도, 각 항목의 읽음·보관. */
  app.get("/api/inbox", async (_req, res) => {
    res.json(await listInbox(db));
  });

  /**
   * 알림 정리 명령(읽음·보관). 준 값을 그대로 대입하고 정리 뒤 상태를 돌려준다. 원본의 결정·단계·깨우기는 바뀌지 않는다.
   * 다른 조직의 원본, 없는 원본·종류는 404다. 결정을 기다리는 승인 요청·결과 제출의 보관은 422 `archive_not_allowed`다.
   * 사용자 API에는 아직 인증이 없다(로컬 신뢰 운영, docs/current-implementation.md 참고).
   */
  app.put("/api/organizations/:id/inbox/:kind/:sourceId", async (req, res) => {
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
  });

  /** 알림 outbox와 각 항목의 전송 상태. 쌓인 순서다. */
  app.get("/api/notifications", async (_req, res) => {
    res.json(await listOutbox(db));
  });

  // 채널 adapter의 경로(webhook·가짜 채널 화면 등)는 `/api/channels/<채널 이름>` 아래다. adapter가 받기를 시작할 때 건다.
  const channelRouter = express.Router();
  app.use(`/api/channels/${encodeURIComponent(channel.name)}`, channelRouter);
  const channelRoute =
    (route: ChannelRoute): express.RequestHandler =>
    async (req, res) => {
      const { status, body } = await route({
        params: req.params as Record<string, string>,
        headers: req.headers,
        body: req.body,
      });
      res.status(status).json(body);
    };

  app.get("/api/organizations/:id", async (req, res) => {
    const org = await findOrganization(db, req.params.id);
    if (!org) return notFound(res);
    res.json(org);
  });

  /** 격리 실행의 연구 목적지 허용 목록(#149). 사용자만 바꾸며 조직 도구가 없다. */
  app.get("/api/organizations/:id/network-policy", async (req, res) => {
    const policy = await readNetworkPolicy(db, req.params.id);
    if (!policy) return notFound(res);
    res.json(policy);
  });
  app.put("/api/organizations/:id/network-policy", async (req, res) => {
    const input = parseInput(res, updateNetworkPolicyInputSchema, req.body);
    if (!input) return;
    respond(res, await complete(updateNetworkPolicy(db, req.params.id, input)));
  });

  /**
   * 승인 정책 변경 제어 명령. 사용자만 바꾸며 조직 도구가 없다. 바꾼 뒤의 조직을 돌려주고, 값이 그대로면 아무것도 남기지 않는다.
   * 사용자 API에는 아직 인증이 없다(로컬 신뢰 운영, docs/current-implementation.md 참고).
   */
  app.put("/api/organizations/:id/approval-policy", async (req, res) => {
    const input = parseInput(res, updateApprovalPolicyInputSchema, req.body);
    if (!input) return;
    respond(
      res,
      await complete(updateApprovalPolicy(db, req.params.id, input))
    );
  });

  /** 본문 없는 제어 명령의 입력 검사. 다른 입력 오류와 같은 응답 모양이다. */
  const emptyCommand = (req: express.Request, res: express.Response) =>
    parseInput(res, emptyCommandInputSchema, req.body ?? {}) !== undefined;

  /**
   * 조직 일시정지·재개·중단 제어 명령. 사용자만 내리며 조직 도구가 없다. 명령 뒤의 조직을 돌려주고, 이미 그 상태면 아무것도 남기지 않는다.
   * 최종 완료·중단 조직은 409 `organization_closed`다(이미 중단한 조직의 중단은 그대로 둔다).
   */
  for (const command of organizationCommands)
    app.post(`/api/organizations/:id/${command}`, async (req, res) => {
      if (!emptyCommand(req, res)) return;
      respond(
        res,
        await complete(controlOrganization(db, req.params.id, command))
      );
    });

  /**
   * 에이전트 일시정지·재개·실행 중단(`interrupt`) 제어 명령. 명령 뒤의 에이전트 상세를 돌려준다. 끝난 조직의 에이전트는 409 `organization_closed`다.
   * 실행 중단은 메시지 없이 진행 중 실행 시도만 취소하며, 실행 중이 아니면 아무것도 남기지 않는다.
   */
  for (const command of agentCommands)
    app.post(
      `/api/organizations/:id/agents/:agentId/${command}`,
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

  /**
   * 에이전트 heartbeat 설정 변경. 사용자만 바꾸며 조직 도구가 없다. 변경 뒤의 에이전트 상세를 돌려주고, 값이 그대로면 아무것도 남기지 않는다.
   * 일시정지 중에도 바꿀 수 있고, 최종 완료·중단 조직은 409 `organization_closed`다.
   */
  app.put(
    "/api/organizations/:id/agents/:agentId/heartbeat",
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

  /**
   * 에이전트 프로바이더·모델 변경. 사용자만 바꾸며 조직 도구가 없다. 다음 실행 시도부터 적용하고 진행 중인 실행 시도는 그대로 끝난다.
   * 변경 뒤의 에이전트 상세를 돌려주고, 값이 그대로면 아무것도 남기지 않는다. 끝난 조직은 409 `organization_closed`,
   * 이 서버에 없는 연결이나 그 연결의 목록에 없는 모델은 422 `unknown_provider`·`unknown_model`이다.
   */
  app.put(
    "/api/organizations/:id/agents/:agentId/provider",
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

  /**
   * 에이전트 이름·얼굴 변경. 사용자만 바꾸며 조직 도구가 없다. 변경 뒤의 에이전트 상세를 돌려주고, 값이 그대로면 아무것도 남기지 않는다.
   * 연구 진행에 닿지 않는 표시 정보라 어느 단계에서든 바꿀 수 있다. 같은 조직의 다른 에이전트와 겹치는 이름은 409 `name_taken`이다.
   */
  app.patch("/api/organizations/:id/agents/:agentId", async (req, res) => {
    const input = parseInput(res, updateAgentProfileInputSchema, req.body);
    if (!input) return;
    respond(
      res,
      await complete(
        updateAgentProfile(db, req.params.id, req.params.agentId, input)
      )
    );
  });

  /**
   * 조직 대시보드 요약. `timeZone`(IANA 이름, 기본 UTC)의 달력 날짜로 오늘까지 14일을 자른다.
   * 서버가 모르는 시간대는 422 `invalid_time_zone`이다.
   */
  app.get("/api/organizations/:id/dashboard", async (req, res) => {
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

  app.get("/api/organizations/:id/events", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(
      await listOrganizationEvents(db, req.params.id, {
        agentId: queryString(req.query.agentId),
      })
    );
  });

  /**
   * 조직 안의 대화. 경로에 대화가 없으면 기본 대화다. 다른 조직의 대화는 없는 대화와 같은 404다.
   * 끝난 조직의 대화도 읽을 수 있다. 새 메시지를 받을지는 계약의 `newMessageRefusal`이 정한다.
   */
  const findChat = async (organizationId: string, conversationId?: string) => {
    const org = await findOrganization(db, organizationId);
    if (!org || !findLead(org.agents)) return undefined;
    const conversation =
      conversationId === undefined
        ? await findDefaultConversation(db, org.id)
        : await findConversation(db, org.id, conversationId);
    return conversation && { org, conversation };
  };
  /**
   * 대화에 놓인 메시지 한 쪽(`?before=`·`?after=` 커서, 없으면 가장 최근 쪽). 줄 세운 메시지는 따로 `queued-messages`가 준다.
   * 서버가 준 것이 아닌 커서나 둘을 함께 쓴 조회는 422 `invalid_input`이다.
   */
  const listChatMessages = async (
    req: express.Request,
    res: express.Response,
    conversationId?: string
  ) => {
    const chat = await findChat(String(req.params.id), conversationId);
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
  /** 대화 하나의 줄 세운 메시지 전부(보낸 순서). 대화 쪽과 상관없다. */
  const listChatQueue = async (
    req: express.Request,
    res: express.Response,
    conversationId?: string
  ) => {
    const chat = await findChat(String(req.params.id), conversationId);
    if (!chat) return notFound(res);
    res.json(await listQueuedMessages(db, chat.org.id, chat.conversation.id));
  };
  const sendChatMessage = async (
    req: express.Request,
    res: express.Response,
    conversationId?: string
  ) => {
    const chat = await findChat(String(req.params.id), conversationId);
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

  app.get("/api/organizations/:id/conversations", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await listConversations(db, req.params.id));
  });

  /** 새 대화를 첫 사용자 메시지와 함께 시작한다. 빈 대화는 만들지 않는다. */
  app.post("/api/organizations/:id/conversations", async (req, res) => {
    const org = await findOrganization(db, req.params.id);
    if (!org || !findLead(org.agents)) return refuseOwner(res, "not_found");
    const input = parseInput(res, sendOwnerMessageInputSchema, req.body);
    if (!input) return;
    respond(res, await actions.sendOwnerMessage(org, "new", input), 201);
  });

  app.get(
    "/api/organizations/:id/conversations/:conversationId/messages",
    (req, res) => listChatMessages(req, res, req.params.conversationId)
  );

  app.get(
    "/api/organizations/:id/conversations/:conversationId/queued-messages",
    (req, res) => listChatQueue(req, res, req.params.conversationId)
  );

  app.post(
    "/api/organizations/:id/conversations/:conversationId/messages",
    (req, res) => sendChatMessage(req, res, req.params.conversationId)
  );

  /** 사용자가 대화를 메시지 하나까지 보았다. 목록의 읽지 않음 표시만 바꾸며 Event를 남기지 않는다. 바뀐 대화 목록을 돌려준다. */
  app.put(
    "/api/organizations/:id/conversations/:conversationId/read",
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
  app.get("/api/organizations/:id/messages", (req, res) =>
    listChatMessages(req, res)
  );

  app.get("/api/organizations/:id/queued-messages", (req, res) =>
    listChatQueue(req, res)
  );

  app.post("/api/organizations/:id/messages", (req, res) =>
    sendChatMessage(req, res)
  );

  /**
   * 줄 세운 메시지(아직 실행 시도가 받지 않은 Lead 대화의 사용자 메시지) 고치기·거두기·지금 보내기. 바뀐 메시지를 돌려준다(거두기는 거두기 전 모양).
   * 고치기는 `{ body }`(보내기와 같은 검사)로 글만 바꾸고 전달 방식·줄 속 위치는 그대로다. 실행 시도가 이미 받았으면 409 `message_delivered`,
   * 다른 조직·거둔 메시지는 404다. 고치기·지금 보내기는 끝난 조직이면 409 `organization_closed`다.
   * 셋 다 일시정지 중에도 되고(일시정지 중 지금 보내기는 재개 뒤 먼저 전달), 거두기는 끝난 조직에서도 된다.
   */
  for (const path of ["edit", "withdraw", "send-now"] as const)
    app.post(
      `/api/organizations/:id/messages/:messageId/${path}`,
      async (req, res) => {
        const { id, messageId } = req.params;
        let result;
        switch (path) {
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
  app.get("/api/organizations/:id/runs", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(
      req.query.status === "running"
        ? await listRunningRuns(db, req.params.id)
        : await listRuns(db, req.params.id, {
            agentId: queryString(req.query.agentId),
          })
    );
  });

  app.get("/api/organizations/:id/runs/:runId", async (req, res) => {
    const run = await findRunDetail(db, req.params.id, req.params.runId);
    if (!run) return notFound(res);
    res.json(run);
  });

  app.get("/api/organizations/:id/agents/:agentId", async (req, res) => {
    const agent = await findAgentDetail(db, req.params.id, req.params.agentId);
    if (!agent) return notFound(res);
    res.json(agent);
  });

  /** 에이전트의 Role·Soul·Skill 사본과 지금 revision 번호, 그 내용의 지침 bundle 버전. */
  app.get(
    "/api/organizations/:id/agents/:agentId/instructions",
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

  const copyRef = (req: express.Request) => ({
    organizationId: String(req.params.id),
    agentId: String(req.params.agentId),
    copyId: String(req.params.copyId),
  });

  /**
   * 사용자의 사본 편집(본문 전체). 사용자만 고치며 조직 도구가 없다. 저장마다 revision을 남기고 편집 사유로 Lead를 깨우며,
   * 바뀐 사본을 돌려준다. 편집을 시작한 revision이 지금 것이 아니면 409 `revision_conflict`, 최종 완료·중단 조직은
   * 409 `organization_closed`, 라이브러리처럼 읽을 수 없는 Skill frontmatter는 422 `invalid_skill`이다.
   */
  app.put(
    "/api/organizations/:id/agents/:agentId/instructions/:copyId",
    async (req, res) => {
      const input = parseInput(res, editInstructionCopyInputSchema, req.body);
      if (!input) return;
      respond(
        res,
        await complete(editInstructionCopy(db, copyRef(req), input, source))
      );
    }
  );

  /** 사본의 revision 목록(최근 것부터, 본문 없음). */
  app.get(
    "/api/organizations/:id/agents/:agentId/instructions/:copyId/revisions",
    async (req, res) => {
      const list = await listInstructionRevisions(db, copyRef(req));
      if (!list) return notFound(res);
      res.json(list);
    }
  );

  /** 사본 revision 하나의 전체 본문. 읽기 전용이다. */
  app.get(
    "/api/organizations/:id/agents/:agentId/instructions/:copyId/revisions/:number",
    async (req, res) => {
      const number = /^[1-9]\d*$/.test(req.params.number)
        ? Number(req.params.number)
        : 0;
      const revision = await findInstructionRevision(db, copyRef(req), number);
      if (!revision) return notFound(res);
      res.json(revision);
    }
  );

  app.get("/api/organizations/:id/flow-template", async (req, res) => {
    const template = await findFlowTemplate(db, req.params.id);
    if (!template) return notFound(res);
    res.json(template);
  });

  app.get("/api/organizations/:id/tasks", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await listTasks(db, req.params.id));
  });

  app.get("/api/organizations/:id/tasks/:taskId", async (req, res) => {
    const task = await findTaskDetail(db, req.params.id, req.params.taskId);
    if (!task) return notFound(res);
    res.json(task);
  });

  /** 사용자의 작업 댓글. 그 작업 담당자를 깨운다. 사용자는 작업자와 작업 댓글로만 이야기한다. */
  app.post(
    "/api/organizations/:id/tasks/:taskId/comments",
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

  app.get("/api/organizations/:id/artifacts", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await listArtifacts(db, req.params.id));
  });

  app.get("/api/organizations/:id/artifacts/:artifactId", async (req, res) => {
    const artifact = await findArtifact(
      db,
      req.params.id,
      req.params.artifactId
    );
    if (!artifact) return notFound(res);
    res.json(artifact);
  });

  app.get("/api/organizations/:id/research-map", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await getResearchMap(db, req.params.id));
  });

  app.get("/api/organizations/:id/research-nodes/:nodeId", async (req, res) => {
    const node = await findResearchNodeDetail(
      db,
      req.params.id,
      req.params.nodeId
    );
    if (!node) return notFound(res);
    res.json(node);
  });

  /**
   * 사용자의 연구 지도 편집 하나: 입력 계약 → 명령 → 저장. 편집은 편집자(사용자)를 기록하고 Lead를 깨운다.
   * 초기 연구 승인 전·최종 완료·중단 단계에서는 409 `stage_closed`, 지도 규칙의 거부는 조직 도구와 같은 응답 코드다.
   */
  const mapEdit =
    <S extends z.ZodType>(
      schema: S,
      command: (input: z.infer<S>, req: express.Request) => MapCommand,
      status = 200
    ): express.RequestHandler =>
    async (req, res) => {
      const input = parseInput(res, schema, req.body ?? {});
      if (input === undefined) return;
      respond(
        res,
        await complete(
          editResearchMap(
            db,
            String(req.params.id),
            command(input, req),
            source
          )
        ),
        status
      );
    };
  const nodeId = (req: express.Request) => String(req.params.nodeId);

  app.post(
    "/api/organizations/:id/research-nodes",
    mapEdit(
      createResearchNodeInputSchema,
      (input) => ({ op: "create_node", input }),
      201
    )
  );
  app.patch(
    "/api/organizations/:id/research-nodes/:nodeId",
    mapEdit(updateResearchNodeInputSchema, (input, req) => ({
      op: "update_node",
      nodeId: nodeId(req),
      input,
    }))
  );
  app.post(
    "/api/organizations/:id/research-nodes/:nodeId/parent",
    mapEdit(changeResearchNodeParentInputSchema, (input, req) => ({
      op: "change_parent",
      nodeId: nodeId(req),
      parentNodeId: input.parentNodeId,
    }))
  );
  app.post(
    "/api/organizations/:id/research-links",
    mapEdit(
      addResearchLinkInputSchema,
      (input) => ({ op: "add_link", input }),
      201
    )
  );
  for (const op of ["discard_node", "restore_node"] as const)
    app.post(
      `/api/organizations/:id/research-nodes/:nodeId/${op === "discard_node" ? "discard" : "restore"}`,
      mapEdit(emptyCommandInputSchema, (_input, req) => ({
        op,
        nodeId: nodeId(req),
      }))
    );

  app.get("/api/organizations/:id/approvals", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await listApprovals(db, req.params.id));
  });

  app.get("/api/organizations/:id/approvals/:approvalId", async (req, res) => {
    const approval = await findApproval(
      db,
      req.params.id,
      req.params.approvalId
    );
    if (!approval) return notFound(res);
    res.json(approval);
  });

  /**
   * 승인 결정 제어 명령. 결정은 한 번만 할 수 있고, 이미 결정한 요청은 409 `already_decided`다.
   * 그 종류에 없는 결정(작업자 추가의 수정 요청)은 422 `decision_not_allowed`다.
   * 일시정지 중의 초기 연구 승인 결정은 조직을 재개하고, 최종 완료·중단 조직의 초기 연구 승인 결정은 409 `organization_closed`다.
   * 승인하며 정한 작업자마다의 프로바이더·모델은 이 서버에 없는 연결이나 그 연결의 목록에 없는 모델이면
   * 422 `unknown_provider`·`unknown_model`, 생길 작업자 수와 다르면 422 `invalid_input`이다.
   */
  app.post(
    "/api/organizations/:id/approvals/:approvalId/decision",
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

  app.get("/api/organizations/:id/results", async (req, res) => {
    if (!(await findOrganization(db, req.params.id))) return notFound(res);
    res.json(await listResultSubmissions(db, req.params.id));
  });

  app.get("/api/organizations/:id/results/:submissionId", async (req, res) => {
    const submission = await findResultSubmission(
      db,
      req.params.id,
      req.params.submissionId
    );
    if (!submission) return notFound(res);
    res.json(submission);
  });

  /**
   * 결과 검토 제어 명령: 수정 요청 또는 최종 완료. 최종 완료는 이 사용자 명령으로만 일어나며 조직 도구가 없다.
   * 결정은 한 번만 할 수 있고, 이미 결정한 제출(재제출 뒤의 옛 제출 포함)은 409 `already_decided`다.
   * 일시정지 중의 결정은 조직을 재개하고(최종 완료는 곧바로 완료), 최종 완료·중단 조직은 409 `organization_closed`다.
   * 사용자 API에는 아직 인증이 없다(로컬 신뢰 운영, docs/current-implementation.md 참고).
   */
  app.post(
    "/api/organizations/:id/results/:submissionId/decision",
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

  app.use("/api", (_req, res) => notFound(res));

  if (webDistDir && fs.existsSync(webDistDir)) {
    app.use(express.static(webDistDir));
    // 경로를 `root`로 넘겨야 설치 경로의 점 폴더(`.worktrees`·`~/.local`)를 숨김 파일로 보고 거절하지 않는다.
    app.get("/{*path}", (_req, res) =>
      res.sendFile("index.html", { root: webDistDir })
    );
  }

  app.use(serverErrors);

  const server = http.createServer(app);
  /** 끄기를 시작했는가. 그 뒤 받은 요청은 처리하되 응답 뒤 연결을 닫아, 같은 연결로 요청이 이어지지 않게 한다. */
  let stopping = false;
  server.prependListener("request", (_req, res) => {
    if (stopping) res.setHeader("Connection", "close");
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    void inFlight
      .track(() => upgrade(req, socket, head), "event stream connection")
      .catch((error: unknown) => {
        console.error(
          `[event-stream] a connection could not be opened (${failureCode(error)})`
        );
        refuse(socket, 500);
      });
  });

  async function upgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer
  ) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== eventStreamPath) return refuse(socket, 404);
    if (!isSameOrigin(req)) return refuse(socket, 403);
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
    const unsubscribeSettings = hub.subscribeSettings(() =>
      send({ type: "settings_changed" })
    );
    const unsubscribe = () => {
      unsubscribeEvents();
      unsubscribeSettings();
    };
    ws.on("close", unsubscribe);
    ws.on("error", unsubscribe);
    send({ type: "ready" });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address() as net.AddressInfo;
  url = `http://${host}:${address.port}`;
  /** 끄기의 지금 단계. 정리 시한이 지나면 `progress`가 이것으로 어디서 멈췄는지 알린다. */
  let stopStep: string | undefined;
  /**
   * 서버를 끈다. 정상 종료와 시작 실패가 같은 길을 쓴다. 각 부분은 시작하지 않았거나 일부만 시작했어도 닫을 수 있다.
   * heartbeat가 새 깨우기를 만들지 않게 한 뒤 실행 시도를 끝내고, 그 사이 쌓인 알림은 outbox에 남아 다음 시작에 보낸다.
   */
  const stop = async () => {
    stopping = true;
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
      // 새 연결을 그만 받고, 처리 중인 처리기와 서버가 시작한 DB 작업이 모두 끝난 뒤 남은 연결을 닫는다. 연결이 아니라 처리기를 기다린다.
      // 실행 시도를 멈추면 도구 요청을 보낸 쪽이 먼저 떠나 연결은 없어도 서버 쪽 처리기는 DB를 계속 쓴다.
      // 끄는 중에 받은 요청은 응답 뒤 연결을 닫으므로 기다림이 이어지지 않는다. 처리기가 끝나지 않으면 main의 정리 시한이 실패로 끝낸다.
      [
        "requests",
        async () => {
          for (const client of wss.clients) client.terminate();
          wss.close();
          // 닫기 실패는 연결 정리를 마친 뒤 드러낸다(기다리는 동안 처리되지 않은 거절로 두지 않는다).
          let closeFailure: unknown;
          const closed = new Promise<void>((resolve) =>
            server.close((error) => {
              if (error) closeFailure = error;
              resolve();
            })
          );
          await inFlight.idle();
          stopStep = "connections";
          server.closeAllConnections();
          await closed;
          if (closeFailure !== undefined) throw closeFailure;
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
    // 듣기 뒤의 실패다: 부른 쪽의 콜백이 던져도 연 것을 끄고 그 끄기를 알린다(아래 `catch`).
    onListening?.(url);
    // 실행 시도의 프로그램을 띄우고 그 트리를 쥐는 감독 실행기를 준비한다(#268). 준비하지 못해도 서버는 뜨지만, 실행 시도는
    // 띄우지 않고 그 이유로 실패한다(#262·#268 사용자 결정). 남은 실행 시도의 복구도 표식 정리를 실행기로 하므로 먼저 준비한다.
    await prepareSupervisor();
    // 결과를 받지 못한 끼워 넣기를 줄 세운 메시지로 되돌리고 남은 실행 시도를 복구한다. 그 뒤에 heartbeat가 새 깨우기를 만든다.
    await recoverProviderProcesses(dataDir);
    // 지난 실행이 남긴 이 제품 폴더의 컨테이너를 실행 시도를 시작하기 전에 지운다. Docker 환경이 없으면 건너뛴다.
    await gate
      .removeOrphans()
      .catch((error: unknown) =>
        console.warn(
          `[isolation] leftover containers were not removed (${failureCode(error)})`
        )
      );
    await cleanupAntigravityWorkspaces(dataDir);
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
      routes: {
        get: (path, route) => channelRouter.get(path, channelRoute(route)),
        post: (path, route) => channelRouter.post(path, channelRoute(route)),
      },
    });
  } catch (error) {
    // 끄다가 난 오류는 남기고, 호출자에게는 시작을 막은 원래 오류를 돌려준다. 그 끄기는 거절하기 전에 알린다(`onFailedStartClose`).
    const closing = stop();
    announceClose(closing);
    await closing.catch((stopError: unknown) =>
      console.error(
        `[server] stopping after a failed start failed (${failureCode(stopError)})`
      )
    );
    throw error;
  }

  return {
    url,
    drain: () => dispatcher.drain(),
    kickHandled: (agentId) => dispatcher.handled(agentId),
    tickHeartbeats: () => heartbeats.tick(),
    tickCompactions: () => compactions.tick(),
    deliverNotifications: () => notifications.flush(),
    progress: () =>
      stopStep === undefined
        ? "running"
        : stopStep === "done"
          ? "stopped"
          : stopStep === "requests"
            ? `waiting for requests: ${inFlight.pending().join(", ")}`
            : `closing ${stopStep}`,
    close: stop,
  };
}

const queryString = (value: unknown) =>
  typeof value === "string" ? value : undefined;

/**
 * 가짜 채널 답장의 응답. 대시보드 명령과 같은 응답 코드·본문이며, 글 답장은 사용자 메시지 보내기처럼 201이다.
 * 알림 종류에 맞지 않는 답은 422 `reply_not_allowed`다.
 */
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
      const response = ownerRefusalResponses[result.reason as OwnerRefusal];
      if (!response)
        throw new Error(
          `no response code for channel refusal ${result.reason}`
        );
      const [code, status] = response;
      return { status, body: { error: { code } } };
    }
  }
}

/** 조회 경로의 없음(다른 조직의 것도 같다). 명령 경로의 없음은 `refuseOwner`의 표를 거친다. */
function notFound(res: express.Response) {
  res.status(404).json({ error: { code: "not_found" } });
}

/** 입력 계약 검사. 어긋나면 422 `invalid_input`(Zod issues 포함)으로 답하고 `undefined`를 돌려준다. */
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

/** 사용자가 한 일의 거부를 `ownerRefusalResponses`의 응답 코드로 답한다. */
function refuseOwner(res: express.Response, reason: OwnerRefusal) {
  const [code, status] = ownerRefusalResponses[reason];
  res.status(status).json({ error: { code } });
}

/** 사용자가 한 일의 결과를 응답으로: 성공이면 `status`와 값(또는 `body`가 고른 것), 거부면 표의 응답 코드. */
function respond<T>(
  res: express.Response,
  outcome: Outcome<T, OwnerRefusal>,
  status = 200,
  body: (value: T) => unknown = (value) => value
) {
  if (outcome.kind === "refused") return refuseOwner(res, outcome.reason);
  res.status(status).json(body(outcome.value));
}

/**
 * 브라우저는 WebSocket에 동일 출처 정책을 적용하지 않으므로, 다른 사이트의 페이지가 Event stream을 읽지 못하게 한다.
 * Origin이 없는 연결(브라우저가 아닌 client)은 허용한다. 인증은 하지 않는다.
 */
function isSameOrigin(req: http.IncomingMessage) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  return orIfUnreadable(() => new URL(origin).host === req.headers.host, false);
}

function refuse(socket: Duplex, status: number) {
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
  );
}
