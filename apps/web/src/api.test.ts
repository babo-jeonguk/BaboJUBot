import {
  MutationObserver,
  QueryClient,
  QueryObserver,
  type QueryKey,
} from "@tanstack/react-query";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { testFolders } from "@babojubot/process/testing";
import { watchDiagnostics } from "@babojubot/process/test-support";
import {
  ApiError,
  editResearchMapMutation,
  queryKeys,
  request,
  startConversationMutation,
} from "./api.ts";
import { answerRequests } from "../test/server-double-support.ts";

vi.mock("./send-request.ts", async (original) =>
  (await import("../test/server-double-support.ts")).answeredRequests(
    await original()
  )
);

const owner = testFolders({ tier: "quick" });

async function failureFor(body: string, status = 409) {
  answerRequests(owner, async () => new Response(body, { status }));
  const answered: unknown = await request(z.unknown(), "/api/x").catch(
    (error: unknown) => {
      if (error instanceof ApiError) return error;
      throw error;
    }
  );
  if (answered instanceof ApiError) return answered;
  throw new TestEvidenceFailure({
    code: "VALUE_MISSING",
    what: `the failure reported for status ${status}`,
  });
}

test("a failure keeps the error code the server sent as text", async () => {
  const error = await failureFor(
    JSON.stringify({ error: { code: "organization_closed", message: "끝남" } })
  );
  expect(error.status).toBe(409);
  expect(error.code).toBe("organization_closed");
});

test.each([
  ["a number", { error: { code: 42 } }],
  ["an object", { error: { code: { name: "organization_closed" } } }],
  ["null", { error: { code: null } }],
  ["missing", { error: {} }],
])(
  "a failure whose error code is %s is a plain failure without a code",
  async (_shape, body) => {
    const error = await failureFor(JSON.stringify(body), 500);
    expect(error.status).toBe(500);
    expect(error.code).toBeUndefined();
  }
);

test.each([
  ["is not JSON", "<html>bad gateway</html>"],
  ["has no error object", JSON.stringify({ error: "nope" })],
  ["is not an object", JSON.stringify(["nope"])],
])("a failure whose body %s has no code", async (_shape, body) => {
  const error = await failureFor(body, 502);
  expect(error.status).toBe(502);
  expect(error.code).toBeUndefined();
});

test("a failure whose body cannot be read surfaces that read failure instead of a plain failure", async () => {
  const broken = new Error("connection reset");
  answerRequests(
    owner,
    async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(broken);
          },
        }),
        { status: 500 }
      )
  );
  await expect(request(z.unknown(), "/api/x")).rejects.toBe(broken);
});

describe("a follow-up the screen asked for after a save fails", () => {
  const orgId = "00000000-0000-4000-8000-000000000001";
  const at = "2026-12-09T00:00:00.000Z";
  const broken = () =>
    Object.assign(new Error("the follow-up failed"), {
      code: "FOLLOW_UP_FAILED",
    });
  let client: QueryClient;

  /** 화면처럼 `queryKey`를 보고 있게 하고, 그 key를 서버에서 불러온 횟수를 돌려주는 함수를 준다. 첫 조회는 끝난 뒤다. */
  async function watched(queryKey: QueryKey) {
    const made = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    owner.restore(() => {
      made.clear();
    }, "the query client");
    client = made;
    let loads = 0;
    const queryFn = async () => {
      loads += 1;
      return loads;
    };
    await client.query({ queryKey, queryFn });
    const unwatch = new QueryObserver(client, { queryKey, queryFn }).subscribe(
      () => {}
    );
    owner.restore(() => {
      unwatch();
    }, "the watched query");
    return () => loads;
  }

  test("a saved map edit stays saved, reloads the map once, and leaves the cause", async () => {
    const loads = await watched(queryKeys.researchMap(orgId));
    const warn = watchDiagnostics(owner, "warn");
    const edit = new MutationObserver(client, {
      ...editResearchMapMutation(client, orgId, () => {
        throw broken();
      }),
      mutationFn: async () => ({ id: "node-1" }),
    });

    await expect(
      edit.mutate({ op: "discard_node", nodeId: "node-1" })
    ).resolves.toEqual({ id: "node-1" });

    expect(edit.getCurrentResult().status).toBe("success");
    expect(loads()).toBe(2);
    expect(warn.seen()).toEqual([
      { event: "research-map.after-edit-failed", cause: "FOLLOW_UP_FAILED" },
    ]);
  });

  // 화면 일은 곧바로 던지거나(상태 바꾸기), 돌려준 promise로 나중에 실패한다(화면 이동).
  test.each([
    [
      "throws",
      () => {
        throw broken();
      },
    ],
    ["fails later", () => Promise.reject(broken())],
  ])(
    "a started conversation whose follow-up %s stays started, reloads the list once, and leaves the cause before it settles",
    async (_how, onStarted) => {
      const loads = await watched(queryKeys.conversations(orgId));
      const warn = watchDiagnostics(owner, "warn");
      const conversationId = "00000000-0000-4000-8000-000000000002";
      const started = {
        conversation: {
          id: conversationId,
          organizationId: orgId,
          title: "새 대화",
          isDefault: false,
          createdAt: at,
        },
        message: {
          id: "00000000-0000-4000-8000-000000000003",
          organizationId: orgId,
          agentId: "00000000-0000-4000-8000-000000000004",
          conversationId,
          author: "owner" as const,
          body: "시작",
          delivery: null,
          sentByRunId: null,
          deliveredToRunId: null,
          deliveredAt: null,
          createdAt: at,
        },
      };
      const start = new MutationObserver(client, {
        ...startConversationMutation(client, orgId, onStarted),
        mutationFn: async () => started,
      });

      await expect(
        start.mutate({ body: "시작", delivery: "next_run" })
      ).resolves.toBe(started);

      expect(start.getCurrentResult().status).toBe("success");
      expect(loads()).toBe(2);
      expect(warn.seen()).toEqual([
        { event: "conversation.after-start-failed", cause: "FOLLOW_UP_FAILED" },
      ]);
    }
  );
});
