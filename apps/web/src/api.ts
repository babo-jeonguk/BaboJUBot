import {
  apiFailureSchema,
  agentDetailSchema,
  agentInstructionsSchema,
  approvalSchema,
  approvalSummaryListSchema,
  artifactSchema,
  artifactSummarySchema,
  conversationMessageListSchema,
  conversationMessageSchema,
  conversationSummaryListSchema,
  continueAfterFailure,
  eventListSchema,
  flowTemplateCopySchema,
  inboxItemStateSchema,
  inboxSchema,
  instructionCopySchema,
  instructionRevisionSchema,
  instructionRevisionSummarySchema,
  organizationDetailSchema,
  organizationDashboardSchema,
  organizationListSchema,
  organizationSchema,
  networkPolicySchema,
  orIfUnreadable,
  overviewSchema,
  cleanupRecheckSchema,
  providerSettingsSchema,
  researchLinkSchema,
  researchMapSchema,
  researchNodeDetailSchema,
  researchNodeSchema,
  resultSubmissionSchema,
  resultSubmissionSummaryListSchema,
  runDetailSchema,
  startConversationResultSchema,
  runSummaryListSchema,
  taskCommentSchema,
  taskDetailSchema,
  taskListSchema,
  type AddResearchLinkInput,
  type AgentCommand,
  type Approval,
  type CreateOrganizationInput,
  type CreateResearchNodeInput,
  type DecideApprovalInput,
  type DecideResultInput,
  type EditInstructionCopyInput,
  type InboxItemKind,
  type MessageDelivery,
  type Organization,
  type OrganizationCommand,
  type OrganizationDetail,
  type ProviderChoice,
  type ResultSubmission,
  type StartConversationResult,
  type UpdateAgentProfileInput,
  type UpdateProviderDefaultsInput,
  type UpdateApprovalPolicyInput,
  type UpdateNetworkPolicyInput,
  type UpdateHeartbeatInput,
  type UpdateInboxItemInput,
  type UpdateIsolationInput,
  type UpdateResearchNodeInput,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  mutationOptions,
  queryOptions,
  skipToken,
  useMutation,
  type QueryClient,
  type QueryKey,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import { writeMutationResult } from "./mutation-cache.ts";
import { sendRequest } from "./send-request.ts";

/** 조직 범위 조회는 모두 그 조직 key 아래에 두어, 조직 Event가 오면 한꺼번에 다시 불러온다. */
export const queryKeys = {
  organizations: ["organizations"] as const,
  organization: (id: string) => ["organizations", id] as const,
  conversations: (id: string) =>
    ["organizations", id, "conversations"] as const,
  /** 대화 ID가 없으면 기본 대화다. */
  conversation: (id: string, conversationId?: string) =>
    [
      "organizations",
      id,
      "conversations",
      conversationId ?? "default",
      "messages",
    ] as const,
  queuedMessages: (id: string, conversationId?: string) =>
    [
      "organizations",
      id,
      "conversations",
      conversationId ?? "default",
      "queued",
    ] as const,
  networkPolicy: (id: string) =>
    ["organizations", id, "network-policy"] as const,
  events: (id: string, agentId?: string) =>
    ["organizations", id, "events", agentId ?? "all"] as const,
  dashboard: (id: string, timeZone: string) =>
    ["organizations", id, "dashboard", timeZone] as const,
  runningRuns: (id: string) =>
    ["organizations", id, "runs", { status: "running" }] as const,
  run: (id: string, runId: string) =>
    ["organizations", id, "runs", runId] as const,
  agents: (id: string) => ["organizations", id, "agents"] as const,
  agent: (id: string, agentId: string) =>
    ["organizations", id, "agents", agentId] as const,
  instructions: (id: string, agentId: string) =>
    ["organizations", id, "agents", agentId, "instructions"] as const,
  instructionRevisions: (id: string, agentId: string, copyId: string) =>
    [
      "organizations",
      id,
      "agents",
      agentId,
      "instructions",
      copyId,
      "revisions",
    ] as const,
  instructionRevision: (
    id: string,
    agentId: string,
    copyId: string,
    number: number
  ) =>
    [...queryKeys.instructionRevisions(id, agentId, copyId), number] as const,
  flowTemplate: (id: string) => ["organizations", id, "flow-template"] as const,
  approvals: (id: string) => ["organizations", id, "approvals"] as const,
  approval: (id: string, approvalId: string) =>
    ["organizations", id, "approvals", approvalId] as const,
  results: (id: string) => ["organizations", id, "results"] as const,
  result: (id: string, submissionId: string) =>
    ["organizations", id, "results", submissionId] as const,
  tasks: (id: string) => ["organizations", id, "tasks"] as const,
  task: (id: string, taskId: string) =>
    ["organizations", id, "tasks", taskId] as const,
  artifact: (id: string, artifactId: string) =>
    ["organizations", id, "artifacts", artifactId] as const,
  researchMap: (id: string) => ["organizations", id, "research-map"] as const,
  researchNode: (id: string, nodeId: string) =>
    ["organizations", id, "research-nodes", nodeId] as const,
  /** 어느 조직의 Event든 다시 불러온다. */
  inbox: ["inbox"] as const,
  /** 어느 조직의 Event든 다시 불러온다. */
  overview: ["overview"] as const,
  /** 조직 Event가 아니라 `settings_changed` 신호로 다시 불러온다. */
  providers: ["providers"] as const,
};

const orgPath = (id: string, rest = "") =>
  `/api/organizations/${encodeURIComponent(id)}${rest}`;
export const notFoundIsFinal = (count: number, error: Error) =>
  !(error instanceof ApiError && error.status === 404) && count < 3;

export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, code?: string) {
    super(`API ${status}${code ? ` ${code}` : ""}`);
    this.status = status;
    this.code = code;
  }
}

export async function request<T extends z.ZodType>(
  schema: T,
  path: string,
  init?: RequestInit
): Promise<z.infer<T>> {
  const res = await sendRequest(path, init);
  if (!res.ok) {
    // 본문을 받다 끊긴 것은 서버의 거절이 아니므로 그대로 드러낸다. 받은 본문의 해석만 부정 결과로 본다.
    const text = await res.text();
    const body: unknown = orIfUnreadable(
      (): unknown => JSON.parse(text),
      undefined
    );
    const failure = apiFailureSchema.safeParse(body);
    throw new ApiError(
      res.status,
      failure.success ? failure.data.error.code : undefined
    );
  }
  return schema.parse(await res.json());
}

export function useOrganizations() {
  return useQuery({
    queryKey: queryKeys.organizations,
    queryFn: () => request(organizationListSchema, "/api/organizations"),
  });
}

export function useOrganization(id: string) {
  return useQuery({
    queryKey: queryKeys.organization(id),
    queryFn: () =>
      request(
        organizationDetailSchema,
        `/api/organizations/${encodeURIComponent(id)}`
      ),
    retry: notFoundIsFinal,
  });
}

/** 같은 생성의 Event가 먼저 와 목록에 이미 있을 수 있다. */
export function useCreateOrganization() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateOrganizationInput) =>
      request(organizationDetailSchema, "/api/organizations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
    onSuccess: async (org: OrganizationDetail) => {
      const { agents: _agents, ...summary } = org;
      await Promise.all([
        writeMutationResult(queryClient, queryKeys.organization(org.id), org),
        writeMutationResult<Organization[]>(
          queryClient,
          queryKeys.organizations,
          (list) =>
            list && !list.some((o) => o.id === org.id)
              ? [...list, summary]
              : list
        ),
      ]);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.organizations,
        exact: true,
      });
    },
  });
}

export function useConversations(orgId: string) {
  return useQuery({
    queryKey: queryKeys.conversations(orgId),
    queryFn: () =>
      request(conversationSummaryListSchema, orgPath(orgId, "/conversations")),
  });
}

/** 대화 ID가 없으면 기본 대화다. */
const chatPath = (orgId: string, conversationId?: string) =>
  orgPath(
    orgId,
    conversationId ? `/conversations/${encodeURIComponent(conversationId)}` : ""
  );
export const messagesPath = (orgId: string, conversationId?: string) =>
  `${chatPath(orgId, conversationId)}/messages`;
export function useQueuedMessages(orgId: string, conversationId?: string) {
  return useQuery({
    queryKey: queryKeys.queuedMessages(orgId, conversationId),
    queryFn: () =>
      request(
        conversationMessageListSchema,
        `${chatPath(orgId, conversationId)}/queued-messages`
      ),
    retry: notFoundIsFinal,
  });
}

type OwnerMessage = { body: string; delivery: MessageDelivery };
const jsonPost = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

export function useSendMessage(orgId: string, conversationId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: OwnerMessage) =>
      request(
        conversationMessageSchema,
        messagesPath(orgId, conversationId),
        jsonPost(input)
      ),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.queuedMessages(orgId, conversationId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.conversations(orgId),
          exact: true,
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.agents(orgId),
        }),
      ]),
  });
}

export type QueuedMessageCommand = "edit" | "withdraw" | "send_now";
const queuedMessagePath: Record<QueuedMessageCommand, string> = {
  edit: "edit",
  withdraw: "withdraw",
  send_now: "send-now",
};

function commandBody(
  command: QueuedMessageCommand,
  body: string | undefined
): { body?: string } {
  switch (command) {
    case "edit":
      return { body };
    case "withdraw":
    case "send_now":
      return {};
  }
}

/** 대화에 놓인 메시지는 여기서 이어 받지 않는다. 메시지를 받은 실행 시도는 늘 Event를 남기고, 이어 받기는 그 Event가 부르는 `createLiveRefresh`가 맡는다. */
export function useQueuedMessageCommand(
  orgId: string,
  conversationId?: string
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      messageId,
      command,
      body,
    }: {
      messageId: string;
      command: QueuedMessageCommand;
      body?: string;
    }) =>
      request(
        conversationMessageSchema,
        orgPath(
          orgId,
          `/messages/${encodeURIComponent(messageId)}/${queuedMessagePath[command]}`
        ),
        jsonPost(commandBody(command, body))
      ),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.queuedMessages(orgId, conversationId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.conversations(orgId),
          exact: true,
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.agents(orgId),
        }),
      ]),
  });
}

/**
 * 첫 메시지로 새 대화를 시작한다. 메시지를 보내기 전에는 대화가 생기지 않는다.
 * `onStarted`는 대화 목록을 다시 불러온 뒤 부르며, 부른 화면이 내려가도 불린다. 실패하면 원인을 남기고 대화 시작은 성공으로 둔다.
 */
export const startConversationMutation = (
  queryClient: QueryClient,
  orgId: string,
  onStarted?: (result: StartConversationResult) => void | Promise<void>
) =>
  mutationOptions({
    mutationFn: (input: OwnerMessage) =>
      request(
        startConversationResultSchema,
        orgPath(orgId, "/conversations"),
        jsonPost(input)
      ),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.conversations(orgId),
        exact: true,
      });
      await continueAfterFailure(
        () => onStarted?.(result),
        (error) =>
          diagnostic(
            "warn",
            "conversation.after-start-failed",
            "what the screen does after starting a conversation failed; the conversation stays started",
            { cause: error }
          )
      );
    },
  });

export function useStartConversation(
  orgId: string,
  onStarted?: (result: StartConversationResult) => void | Promise<void>
) {
  return useMutation(
    startConversationMutation(useQueryClient(), orgId, onStarted)
  );
}

export function useMarkConversationRead(orgId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      conversationId,
      upToMessageId,
    }: {
      conversationId: string;
      upToMessageId: string;
    }) =>
      request(
        conversationSummaryListSchema,
        orgPath(
          orgId,
          `/conversations/${encodeURIComponent(conversationId)}/read`
        ),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ upToMessageId }),
        }
      ),
    onSuccess: (list) =>
      writeMutationResult(queryClient, queryKeys.conversations(orgId), list),
  });
}

export function useEvents(orgId: string, agentId?: string) {
  return useQuery({
    queryKey: queryKeys.events(orgId, agentId),
    queryFn: () =>
      request(
        eventListSchema,
        orgPath(
          orgId,
          agentId ? `/events?agentId=${encodeURIComponent(agentId)}` : "/events"
        )
      ),
  });
}

const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export const dashboardQuery = (orgId: string, timeZone: string) =>
  queryOptions({
    queryKey: queryKeys.dashboard(orgId, timeZone),
    queryFn: () => {
      const get = (tz: string) =>
        request(
          organizationDashboardSchema,
          orgPath(orgId, `/dashboard?timeZone=${encodeURIComponent(tz)}`)
        );
      return get(timeZone).catch((error: unknown) => {
        if (error instanceof ApiError && error.code === "invalid_time_zone")
          return get("UTC");
        throw error;
      });
    },
    refetchInterval: ({ state: { data } }) =>
      data ? Date.parse(data.nextDayAt) - Date.parse(data.asOf) + 1_000 : false,
  });

export function useOrganizationDashboard(orgId: string) {
  return useQuery(dashboardQuery(orgId, browserTimeZone()));
}

/** 조직 목록과 따로 오므로 목록에만 있는 새 조직은 0으로 본다. */
export function useOverview() {
  return useQuery({
    queryKey: queryKeys.overview,
    queryFn: () => request(overviewSchema, "/api/overview"),
  });
}

/** 취소 정리 중인 실행 시도도 들고, 최근 목록과 달리 개수를 자르지 않는다. */
export function useRunningRuns(orgId: string) {
  return useQuery({
    queryKey: queryKeys.runningRuns(orgId),
    queryFn: () =>
      request(runSummaryListSchema, orgPath(orgId, "/runs?status=running")),
  });
}

export function useRun(orgId: string, runId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.run(orgId, runId ?? ""),
    queryFn:
      runId === undefined
        ? skipToken
        : () =>
            request(
              runDetailSchema,
              orgPath(orgId, `/runs/${encodeURIComponent(runId)}`)
            ),
    retry: notFoundIsFinal,
  });
}

export function useAgent(orgId: string, agentId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.agent(orgId, agentId ?? ""),
    queryFn:
      agentId === undefined
        ? skipToken
        : () =>
            request(
              agentDetailSchema,
              orgPath(orgId, `/agents/${encodeURIComponent(agentId)}`)
            ),
    retry: notFoundIsFinal,
  });
}

export function useAgentInstructions(orgId: string, agentId: string) {
  return useQuery({
    queryKey: queryKeys.instructions(orgId, agentId),
    queryFn: () =>
      request(
        agentInstructionsSchema,
        orgPath(orgId, `/agents/${encodeURIComponent(agentId)}/instructions`)
      ),
    retry: notFoundIsFinal,
  });
}

const copyPath = (orgId: string, agentId: string, copyId: string, rest = "") =>
  orgPath(
    orgId,
    `/agents/${encodeURIComponent(agentId)}/instructions/${encodeURIComponent(copyId)}${rest}`
  );

export function useInstructionRevisions(
  orgId: string,
  agentId: string,
  copyId: string
) {
  return useQuery({
    queryKey: queryKeys.instructionRevisions(orgId, agentId, copyId),
    queryFn: () =>
      request(
        z.array(instructionRevisionSummarySchema),
        copyPath(orgId, agentId, copyId, "/revisions")
      ),
    retry: notFoundIsFinal,
  });
}

/** revision은 바뀌지 않으므로 다시 불러오지 않는다. */
export function useInstructionRevision(
  orgId: string,
  agentId: string,
  copyId: string,
  number: number | undefined
) {
  return useQuery({
    queryKey: queryKeys.instructionRevision(
      orgId,
      agentId,
      copyId,
      number ?? 0
    ),
    queryFn:
      number === undefined
        ? skipToken
        : () =>
            request(
              instructionRevisionSchema,
              copyPath(orgId, agentId, copyId, `/revisions/${number}`)
            ),
    staleTime: Infinity,
    retry: notFoundIsFinal,
  });
}

export function useEditInstructionCopy(orgId: string, agentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      copyId,
      ...input
    }: EditInstructionCopyInput & { copyId: string }) =>
      request(
        instructionCopySchema,
        copyPath(orgId, agentId, copyId),
        json("PUT", input)
      ),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.instructions(orgId, agentId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.agent(orgId, agentId),
          exact: true,
        }),
      ]),
    onError: (error) => {
      if (error instanceof ApiError && error.code === "revision_conflict")
        void queryClient.invalidateQueries({
          queryKey: queryKeys.instructions(orgId, agentId),
        });
    },
  });
}

/** 초기 연구 승인 전에는 없다(`null`). */
export function useFlowTemplate(orgId: string) {
  return useQuery({
    queryKey: queryKeys.flowTemplate(orgId),
    queryFn: async () => {
      try {
        return await request(
          flowTemplateCopySchema,
          orgPath(orgId, "/flow-template")
        );
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
  });
}

export function useUpdateApprovalPolicy(orgId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateApprovalPolicyInput) =>
      request(organizationSchema, orgPath(orgId, "/approval-policy"), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
    onSuccess: async (org) => {
      await writeMutationResult<OrganizationDetail>(
        queryClient,
        queryKeys.organization(orgId),
        (detail) => detail && { ...detail, ...org }
      );
      void queryClient.invalidateQueries({
        queryKey: queryKeys.organization(orgId),
        exact: true,
      });
    },
  });
}

export function useNetworkPolicy(orgId: string) {
  return useQuery({
    queryKey: queryKeys.networkPolicy(orgId),
    queryFn: () =>
      request(networkPolicySchema, orgPath(orgId, "/network-policy")),
  });
}

export function useUpdateNetworkPolicy(orgId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateNetworkPolicyInput) =>
      request(networkPolicySchema, orgPath(orgId, "/network-policy"), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
    onSuccess: (policy) =>
      writeMutationResult(queryClient, queryKeys.networkPolicy(orgId), policy),
  });
}

export function useControlOrganization(orgId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: OrganizationCommand) =>
      request(organizationSchema, orgPath(orgId, `/${command}`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    onSuccess: async (org) => {
      await writeMutationResult<OrganizationDetail>(
        queryClient,
        queryKeys.organization(orgId),
        (detail) => detail && { ...detail, ...org }
      );
      void queryClient.invalidateQueries({
        queryKey: queryKeys.organization(orgId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.organizations,
        exact: true,
      });
    },
  });
}

export function useControlAgent(orgId: string, agentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: AgentCommand) =>
      request(
        agentDetailSchema,
        orgPath(orgId, `/agents/${encodeURIComponent(agentId)}/${command}`),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }
      ),
    onSuccess: async (agent) => {
      await writeMutationResult(
        queryClient,
        queryKeys.agent(orgId, agentId),
        agent
      );
      void queryClient.invalidateQueries({
        queryKey: queryKeys.organization(orgId),
      });
    },
  });
}

export function useUpdateHeartbeat(orgId: string, agentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateHeartbeatInput) =>
      request(
        agentDetailSchema,
        orgPath(orgId, `/agents/${encodeURIComponent(agentId)}/heartbeat`),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }
      ),
    onSuccess: (agent) =>
      writeMutationResult(queryClient, queryKeys.agent(orgId, agentId), agent),
  });
}

export function useProviderSettings() {
  return useQuery({
    queryKey: queryKeys.providers,
    queryFn: () => request(providerSettingsSchema, "/api/providers"),
  });
}

function useProviderSettingsMutation<I>(
  path: (input: I) => string,
  body: (input: I) => unknown
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: I) =>
      request(providerSettingsSchema, path(input), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body(input)),
      }),
    onSuccess: (settings) =>
      writeMutationResult(queryClient, queryKeys.providers, settings),
  });
}

export const useUpdateProviderDefaults = () =>
  useProviderSettingsMutation(
    (_: UpdateProviderDefaultsInput) => "/api/providers/defaults",
    (input) => input
  );

export const useUpdateProviderLimit = () =>
  useProviderSettingsMutation(
    ({ provider }: { provider: string; maxConcurrentRuns: number }) =>
      `/api/providers/${encodeURIComponent(provider)}/limit`,
    ({ maxConcurrentRuns }) => ({ maxConcurrentRuns })
  );

export const useUpdateIsolation = () =>
  useProviderSettingsMutation(
    (_: UpdateIsolationInput) => "/api/providers/isolation",
    (input) => input
  );

/** 결과는 응답이 아니라 `settings_changed` 신호로 다시 불러온다. */
export function useCheckAllReadiness() {
  return useMutation({
    mutationFn: async () => {
      const res = await sendRequest("/api/providers/readiness", {
        method: "POST",
      });
      if (!res.ok) throw new ApiError(res.status, undefined);
    },
  });
}

export function useRecheckProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (provider: string) =>
      request(
        providerSettingsSchema,
        `/api/providers/${encodeURIComponent(provider)}/readiness`,
        { method: "POST" }
      ),
    onSuccess: (settings) =>
      writeMutationResult(queryClient, queryKeys.providers, settings),
  });
}

/** 넘기는 값은 누를 때 보이던 안내의 `id`다. 그 뒤에 생긴 안내에는 이 확인의 답이 없다. */
export function useRecheckCleanup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (_shown: string[]) =>
      request(cleanupRecheckSchema, "/api/providers/cleanup/recheck", {
        method: "POST",
      }),
    onSuccess: ({ settings }) =>
      writeMutationResult(queryClient, queryKeys.providers, settings),
  });
}

export function useUpdateAgentProvider(orgId: string, agentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ProviderChoice) =>
      request(
        agentDetailSchema,
        orgPath(orgId, `/agents/${encodeURIComponent(agentId)}/provider`),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }
      ),
    onSuccess: async (agent) => {
      await writeMutationResult(
        queryClient,
        queryKeys.agent(orgId, agentId),
        agent
      );
      void queryClient.invalidateQueries({
        queryKey: queryKeys.organization(orgId),
        exact: true,
      });
    },
  });
}

export function useUpdateAgentProfile(orgId: string, agentId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateAgentProfileInput) =>
      request(
        agentDetailSchema,
        orgPath(orgId, `/agents/${encodeURIComponent(agentId)}`),
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }
      ),
    onSuccess: async (agent) => {
      await writeMutationResult(
        queryClient,
        queryKeys.agent(orgId, agentId),
        agent
      );
      void queryClient.invalidateQueries({
        queryKey: queryKeys.organization(orgId),
        exact: true,
      });
    },
  });
}

export function useApprovals(orgId: string) {
  return useQuery({
    queryKey: queryKeys.approvals(orgId),
    queryFn: () =>
      request(approvalSummaryListSchema, orgPath(orgId, "/approvals")),
  });
}

export function useApproval(orgId: string, approvalId: string) {
  return useQuery({
    queryKey: queryKeys.approval(orgId, approvalId),
    queryFn: () =>
      request(
        approvalSchema,
        orgPath(orgId, `/approvals/${encodeURIComponent(approvalId)}`)
      ),
    retry: notFoundIsFinal,
  });
}

export function useInbox() {
  return useQuery({
    queryKey: queryKeys.inbox,
    queryFn: () => request(inboxSchema, "/api/inbox"),
  });
}

export type InboxItemRef = {
  organizationId: string;
  kind: InboxItemKind;
  sourceId: string;
};
export function useMarkInboxItemsRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (items: InboxItemRef[]) =>
      Promise.all(
        items.map((item) =>
          request(
            inboxItemStateSchema,
            orgPath(
              item.organizationId,
              `/inbox/${item.kind}/${encodeURIComponent(item.sourceId)}`
            ),
            json("PUT", { read: true })
          )
        )
      ),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.inbox }),
  });
}

export function useUpdateInboxItem(item: {
  organizationId: string;
  kind: InboxItemKind;
  sourceId: string;
}) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateInboxItemInput) =>
      request(
        inboxItemStateSchema,
        orgPath(
          item.organizationId,
          `/inbox/${item.kind}/${encodeURIComponent(item.sourceId)}`
        ),
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }
      ),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.inbox }),
  });
}

function decisionCachePolicy<T>(
  queryClient: QueryClient,
  orgId: string,
  itemKey: QueryKey
) {
  const refresh = () => {
    void queryClient.invalidateQueries({
      queryKey: queryKeys.organization(orgId),
    });
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox });
  };
  return {
    onSuccess: async (item: T) => {
      await writeMutationResult(queryClient, itemKey, item);
      refresh();
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.code === "already_decided")
        refresh();
    },
  };
}

export function useDecideApproval(orgId: string, approvalId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: DecideApprovalInput) =>
      request(
        approvalSchema,
        orgPath(orgId, `/approvals/${encodeURIComponent(approvalId)}/decision`),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }
      ),
    ...decisionCachePolicy<Approval>(
      queryClient,
      orgId,
      queryKeys.approval(orgId, approvalId)
    ),
  });
}

export function useResultSubmissions(orgId: string) {
  return useQuery({
    queryKey: queryKeys.results(orgId),
    queryFn: () =>
      request(resultSubmissionSummaryListSchema, orgPath(orgId, "/results")),
  });
}

export function useResultSubmission(orgId: string, submissionId: string) {
  return useQuery({
    queryKey: queryKeys.result(orgId, submissionId),
    queryFn: () =>
      request(
        resultSubmissionSchema,
        orgPath(orgId, `/results/${encodeURIComponent(submissionId)}`)
      ),
    retry: notFoundIsFinal,
  });
}

export function useDecideResult(orgId: string, submissionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: DecideResultInput) =>
      request(
        resultSubmissionSchema,
        orgPath(orgId, `/results/${encodeURIComponent(submissionId)}/decision`),
        json("POST", input)
      ),
    ...decisionCachePolicy<ResultSubmission>(
      queryClient,
      orgId,
      queryKeys.result(orgId, submissionId)
    ),
  });
}

export function useTasks(orgId: string) {
  return useQuery({
    queryKey: queryKeys.tasks(orgId),
    queryFn: () => request(taskListSchema, orgPath(orgId, "/tasks")),
  });
}

export function useTask(orgId: string, taskId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.task(orgId, taskId ?? ""),
    queryFn:
      taskId === undefined
        ? skipToken
        : () =>
            request(
              taskDetailSchema,
              orgPath(orgId, `/tasks/${encodeURIComponent(taskId)}`)
            ),
    retry: notFoundIsFinal,
  });
}

export function useArtifact(orgId: string, artifactId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.artifact(orgId, artifactId ?? ""),
    queryFn:
      artifactId === undefined
        ? skipToken
        : () =>
            request(
              artifactSchema,
              orgPath(orgId, `/artifacts/${encodeURIComponent(artifactId)}`)
            ),
    retry: notFoundIsFinal,
  });
}

export function useAddTaskComment(orgId: string, taskId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: string) =>
      request(
        taskCommentSchema,
        orgPath(orgId, `/tasks/${encodeURIComponent(taskId)}/comments`),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body }),
        }
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.task(orgId, taskId),
      }),
  });
}

export function useResearchMap(orgId: string) {
  return useQuery({
    queryKey: queryKeys.researchMap(orgId),
    queryFn: () => request(researchMapSchema, orgPath(orgId, "/research-map")),
  });
}

export function useResearchNode(orgId: string, nodeId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.researchNode(orgId, nodeId ?? ""),
    queryFn:
      nodeId === undefined
        ? skipToken
        : () =>
            request(
              researchNodeDetailSchema,
              orgPath(orgId, `/research-nodes/${encodeURIComponent(nodeId)}`)
            ),
    retry: notFoundIsFinal,
  });
}

export type MapEdit =
  | { op: "create_node"; input: CreateResearchNodeInput }
  | { op: "update_node"; nodeId: string; input: UpdateResearchNodeInput }
  | { op: "change_parent"; nodeId: string; parentNodeId: string | null }
  | { op: "add_link"; input: AddResearchLinkInput }
  | { op: "discard_node" | "restore_node"; nodeId: string };

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/**
 * 연구 지도 편집. 서버가 저장한 뒤에만 지도와 노드 상세를 다시 불러오며 결과를 미리 화면에 반영하지 않는다.
 * 거부·실패하면 지도는 서버 기록 그대로이고, 폼 입력은 호출한 쪽이 지우지 않는다.
 * `onSaved`는 저장이 성공해 지도를 다시 불러온 뒤 부르며, 부른 화면이 내려가도 불린다. 실패하면 원인을 남기고 저장은 성공으로 둔다.
 */
export const editResearchMapMutation = (
  queryClient: QueryClient,
  orgId: string,
  onSaved?: (result: { id: string }, edit: MapEdit) => void
) =>
  mutationOptions({
    mutationFn: (edit: MapEdit): Promise<{ id: string }> => {
      const node = (id: string, rest = "") =>
        orgPath(orgId, `/research-nodes/${encodeURIComponent(id)}${rest}`);
      switch (edit.op) {
        case "create_node":
          return request(
            researchNodeSchema,
            orgPath(orgId, "/research-nodes"),
            json("POST", edit.input)
          );
        case "update_node":
          return request(
            researchNodeSchema,
            node(edit.nodeId),
            json("PATCH", edit.input)
          );
        case "change_parent":
          return request(
            researchNodeSchema,
            node(edit.nodeId, "/parent"),
            json("POST", { parentNodeId: edit.parentNodeId })
          );
        case "add_link":
          return request(
            researchLinkSchema,
            orgPath(orgId, "/research-links"),
            json("POST", edit.input)
          );
        case "discard_node":
        case "restore_node":
          return request(
            researchNodeSchema,
            node(
              edit.nodeId,
              edit.op === "discard_node" ? "/discard" : "/restore"
            ),
            json("POST", {})
          );
      }
    },
    onSettled: async (result, _error, edit) => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.researchMap(orgId),
        }),
        queryClient.invalidateQueries({
          queryKey: ["organizations", orgId, "research-nodes"],
        }),
      ]);
      if (result !== undefined)
        continueAfterFailure(
          () => onSaved?.(result, edit),
          (error) =>
            diagnostic(
              "warn",
              "research-map.after-edit-failed",
              "what the screen does after a saved edit failed; the edit stays saved",
              { cause: error }
            )
        );
    },
  });

export function useEditResearchMap(
  orgId: string,
  onSaved?: (result: { id: string }, edit: MapEdit) => void
) {
  return useMutation(editResearchMapMutation(useQueryClient(), orgId, onSaved));
}

export function useArtifacts(orgId: string) {
  return useQuery({
    queryKey: ["organizations", orgId, "artifacts"],
    queryFn: () =>
      request(artifactSummarySchema.array(), orgPath(orgId, "/artifacts")),
  });
}
