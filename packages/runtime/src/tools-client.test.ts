import { failureOf, sameAs, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { createOrgToolClient, OrgToolError } from "./tools-client.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 조직 도구 호출이 답하거나 거절하기까지. */
    TOOLS_CLIENT_GET: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });
const signal = new AbortController().signal;

const clientAnswering = (respond: () => Response) => {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const client = createOrgToolClient({
    baseUrl: "http://127.0.0.1:9",
    token: "token",
    signal,
    fetch: async (input, init) => {
      requests.push({ url: String(input), init });
      return respond();
    },
  });
  return { client, requests };
};

const messageRequest = {
  url: "http://127.0.0.1:9/api/tools/messages/message-1",
  init: {
    method: "GET",
    headers: { authorization: "Bearer token" },
    body: undefined,
    signal,
  },
};

const brokenBody = (error: Error) =>
  new ReadableStream({
    pull(controller) {
      controller.error(error);
    },
  });

it("surfaces a body that breaks while it is read instead of taking it as a refusal without a code", async () => {
  const broken = new Error("connection reset");
  const { client, requests } = clientAnswering(
    () => new Response(brokenBody(broken), { status: 500 })
  );
  const failed = await owner.rejection(
    owner.acquire(
      () => client.getMessage("message-1"),
      "ends by itself",
      "the message read"
    ),
    "TOOLS_CLIENT_GET"
  );
  expect(failed).toEqual(sameAs(broken));
  expect(requests).toEqual([messageRequest]);
});

it("takes a refusal whose body is not JSON as a refusal without a code", async () => {
  const { client, requests } = clientAnswering(
    () => new Response("<html>bad gateway</html>", { status: 502 })
  );
  const failed = await owner.rejection(
    owner.acquire(
      () => client.getMessage("message-1"),
      "ends by itself",
      "the message read"
    ),
    "TOOLS_CLIENT_GET"
  );
  expect(failed).toEqual(
    failureOf(OrgToolError, { status: 502, code: undefined })
  );
  expect(requests).toEqual([messageRequest]);
});
