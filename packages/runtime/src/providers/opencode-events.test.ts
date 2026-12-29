import { watchDiagnostics } from "@babojubot/process/test-support";
import { neverAborted, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { AskAgain, EventFeed, EventStreamEnded } from "./opencode-events.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 이벤트 흐름이 끝나기까지. */
    OPENCODE_EVENTS_END: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });

it("hands on no later event once the run let go of the feed", async () => {
  const events = [1, 2].map((id) => `data: ${JSON.stringify({ id })}\n\n`);
  const feed = new EventFeed(
    new Blob([events.join("")]).stream(),
    new AskAgain()
  );
  const first = folders.gate();
  const reached = folders.signal();
  const handed: unknown[] = [];
  const ended = folders.acquire(
    () =>
      feed.follow(async (event) => {
        handed.push(event);
        reached.fire();
        await first.wait(neverAborted);
        return "more";
      }),
    "ends by itself",
    "the event feed"
  );
  await folders.wait(reached.arrived, "OPENCODE_EVENTS_END");
  feed.letGo();
  first.open();
  expect(await folders.rejection(ended, "OPENCODE_EVENTS_END")).toBeInstanceOf(
    EventStreamEnded
  );
  expect(handed).toEqual([{ id: 1 }]);
});

it("ends as handled when the stream breaks while the last event is handled", async () => {
  const logged = watchDiagnostics(folders, "warn");
  const broken = Object.assign(new Error("reset"), { code: "ECONNRESET" });
  let breakStream = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"id":1}\n\n'));
      breakStream = () => controller.error(broken);
    },
  });
  const feed = new EventFeed(body, new AskAgain());
  const ended = folders.acquire(
    () =>
      feed.follow(async () => {
        breakStream();
        return "done";
      }),
    "ends by itself",
    "the event feed"
  );
  await folders.within(ended, "OPENCODE_EVENTS_END");
  expect(feed.failed.aborted).toBe(false);
  expect(logged.seen()).toEqual([
    { event: "opencode.event-stream-close-failed", cause: "ECONNRESET" },
  ]);
});
