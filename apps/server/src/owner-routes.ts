import { invariantBroken, type PathParams } from "@babojubot/contracts";
import type express from "express";

/** 사용자 API의 모든 경로. 여기에 없는 경로는 등록할 수 없고, 등록하지 않은 줄이 있으면 서버가 시작하지 않는다. */
export const ownerRoutes = [
  "GET /api/health",
  "GET /api/organizations",
  "POST /api/organizations",
  "GET /api/providers",
  "POST /api/providers/readiness",
  "POST /api/providers/:providerId/readiness",
  "POST /api/providers/cleanup/recheck",
  "PUT /api/providers/defaults",
  "PUT /api/providers/isolation",
  "PUT /api/providers/:providerId/limit",
  "GET /api/overview",
  "GET /api/inbox",
  "PUT /api/organizations/:id/inbox/:kind/:sourceId",
  "GET /api/notifications",
  "GET /api/organizations/:id",
  "GET /api/organizations/:id/network-policy",
  "PUT /api/organizations/:id/network-policy",
  "PUT /api/organizations/:id/approval-policy",
  "POST /api/organizations/:id/pause",
  "POST /api/organizations/:id/resume",
  "POST /api/organizations/:id/stop",
  "POST /api/organizations/:id/agents/:agentId/pause",
  "POST /api/organizations/:id/agents/:agentId/resume",
  "POST /api/organizations/:id/agents/:agentId/interrupt",
  "POST /api/organizations/:id/agents/:agentId/recover",
  "PUT /api/organizations/:id/agents/:agentId/heartbeat",
  "PUT /api/organizations/:id/agents/:agentId/provider",
  "PATCH /api/organizations/:id/agents/:agentId",
  "GET /api/organizations/:id/dashboard",
  "GET /api/organizations/:id/events",
  "GET /api/organizations/:id/conversations",
  "POST /api/organizations/:id/conversations",
  "GET /api/organizations/:id/conversations/:conversationId/messages",
  "GET /api/organizations/:id/conversations/:conversationId/queued-messages",
  "POST /api/organizations/:id/conversations/:conversationId/messages",
  "PUT /api/organizations/:id/conversations/:conversationId/read",
  "GET /api/organizations/:id/messages",
  "GET /api/organizations/:id/queued-messages",
  "POST /api/organizations/:id/messages",
  "POST /api/organizations/:id/messages/:messageId/edit",
  "POST /api/organizations/:id/messages/:messageId/withdraw",
  "POST /api/organizations/:id/messages/:messageId/send-now",
  "GET /api/organizations/:id/runs",
  "GET /api/organizations/:id/runs/:runId",
  "GET /api/organizations/:id/agents/:agentId",
  "GET /api/organizations/:id/agents/:agentId/instructions",
  "PUT /api/organizations/:id/agents/:agentId/instructions/:copyId",
  "GET /api/organizations/:id/agents/:agentId/instructions/:copyId/revisions",
  "GET /api/organizations/:id/agents/:agentId/instructions/:copyId/revisions/:number",
  "GET /api/organizations/:id/flow-template",
  "GET /api/organizations/:id/tasks",
  "GET /api/organizations/:id/tasks/:taskId",
  "POST /api/organizations/:id/tasks/:taskId/comments",
  "GET /api/organizations/:id/artifacts",
  "GET /api/organizations/:id/artifacts/:artifactId",
  "GET /api/organizations/:id/research-map",
  "GET /api/organizations/:id/research-nodes/:nodeId",
  "POST /api/organizations/:id/research-nodes",
  "PATCH /api/organizations/:id/research-nodes/:nodeId",
  "POST /api/organizations/:id/research-nodes/:nodeId/parent",
  "POST /api/organizations/:id/research-links",
  "POST /api/organizations/:id/research-nodes/:nodeId/discard",
  "POST /api/organizations/:id/research-nodes/:nodeId/restore",
  "GET /api/organizations/:id/approvals",
  "GET /api/organizations/:id/approvals/:approvalId",
  "POST /api/organizations/:id/approvals/:approvalId/decision",
  "GET /api/organizations/:id/results",
  "GET /api/organizations/:id/results/:submissionId",
  "POST /api/organizations/:id/results/:submissionId/decision",
] as const satisfies readonly `${Uppercase<OwnerMethod>} /api/${string}`[];

const ownerMethods = ["get", "post", "put", "patch"] as const;
type OwnerMethod = (typeof ownerMethods)[number];
export type OwnerRouteKey = (typeof ownerRoutes)[number];
type OwnerHandler<K extends OwnerRouteKey> = express.RequestHandler<{
  [N in PathParams<K>]: string;
}>;

function splitRoute(route: OwnerRouteKey): {
  method: OwnerMethod;
  path: string;
} {
  for (const method of ownerMethods) {
    const start = `${method.toUpperCase()} `;
    if (route.startsWith(start))
      return { method, path: route.slice(start.length) };
  }
  return invariantBroken(`the owner route ${route} has no known method`);
}

type OwnerRoutesDetail =
  | { code: "REGISTERED_TWICE"; route: OwnerRouteKey }
  | { code: "NOT_REGISTERED"; routes: OwnerRouteKey[] };

function ownerRoutesMessage(detail: OwnerRoutesDetail) {
  switch (detail.code) {
    case "REGISTERED_TWICE":
      return `the owner route ${detail.route} has two handlers`;
    case "NOT_REGISTERED":
      return `owner routes have no handler: ${detail.routes.join(", ")}`;
  }
}

/** 처리 함수가 `ownerRoutes`의 줄마다 하나씩이 아니라 서버를 시작할 수 없다. */
export class OwnerRoutesFailure extends Error {
  override readonly name = "OwnerRoutesFailure";
  readonly code: OwnerRoutesDetail["code"];
  readonly detail: OwnerRoutesDetail;
  constructor(detail: OwnerRoutesDetail) {
    super(ownerRoutesMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 사용자 경로의 처리 함수를 `app`에 바로 건다. 하위 router에 걸면 Express가 OPTIONS에 스스로 답해 `/api`의 404에 닿지 않는다.
 */
export function registerOwnerRoutes(app: express.Express) {
  const missing = new Set<OwnerRouteKey>(ownerRoutes);
  return {
    on<K extends OwnerRouteKey>(route: K, handler: OwnerHandler<NoInfer<K>>) {
      if (!missing.delete(route))
        throw new OwnerRoutesFailure({ code: "REGISTERED_TWICE", route });
      const { method, path } = splitRoute(route);
      app.route(path)[method](handler);
    },
    /** 모든 줄에 처리 함수가 있는지 확인한다. 서버가 듣기 전에 부른다. */
    finish() {
      if (missing.size > 0)
        throw new OwnerRoutesFailure({
          code: "NOT_REGISTERED",
          routes: [...missing],
        });
    },
  };
}
