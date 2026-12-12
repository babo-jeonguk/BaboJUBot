import { expect, it } from "vitest";
import { createOrgToolClient, OrgToolError } from "./tools-client.ts";

const clientAnswering = (respond: () => Response) =>
  createOrgToolClient({
    baseUrl: "http://127.0.0.1:9",
    token: "token",
    signal: new AbortController().signal,
    fetch: async () => respond(),
  });

const brokenBody = (error: Error) =>
  new ReadableStream({
    pull(controller) {
      controller.error(error);
    },
  });

it("surfaces a body that breaks while it is read instead of taking it as a refusal without a code", async () => {
  const broken = new Error("connection reset");
  const client = clientAnswering(
    () => new Response(brokenBody(broken), { status: 500 })
  );
  await expect(client.getMessage("message-1")).rejects.toBe(broken);
});

it("takes a refusal whose body is not JSON as a refusal without a code", async () => {
  const client = clientAnswering(
    () => new Response("<html>bad gateway</html>", { status: 502 })
  );
  const error: unknown = await client
    .getMessage("message-1")
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(OrgToolError);
  expect(error).toMatchObject({ status: 502, code: undefined });
});
