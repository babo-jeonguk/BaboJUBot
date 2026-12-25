// Synthetic Claude stand-in for the credential relay tests; no model or network requests beyond the given relay.
// It calls the Messages API at ANTHROPIC_BASE_URL with the grant in CLAUDE_CODE_OAUTH_TOKEN; on 200 it finishes, otherwise it retries once, stays until its input closes, then exits 1.
import { createInterface } from "node:readline";
import { afterOutput } from "../../../scripts/exit-after-output.ts";
import { modelStatus } from "./model-status.ts";
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
await input.next();
console.log(
  JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "relay-session",
  })
);
const call = () =>
  modelStatus(
    fetch(
      new URL("v1/messages?beta=true", process.env.ANTHROPIC_BASE_URL + "/"),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.CLAUDE_CODE_OAUTH_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "synthetic" }),
      }
    )
  );
const first = await call();
if (first === 200) {
  console.log(
    JSON.stringify({
      type: "result",
      subtype: "success",
      session_id: "relay-session",
      result: "done",
      usage: { input_tokens: 1, output_tokens: 1 },
    })
  );
  process.exit(await afterOutput(0));
}
await call();
for (;;) if ((await input.next()).done) break;
process.exit(await afterOutput(1));
