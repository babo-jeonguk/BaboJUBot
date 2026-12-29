import { answered } from "@babojubot/contracts/testing";
import {
  cleanupRecheckSchema,
  providerSettingsSchema,
} from "@babojubot/contracts";
import { cleanupList, type CleanupSubject } from "@babojubot/runtime";
import { testFolders } from "@babojubot/process/testing";
import { watchDiagnostics } from "@babojubot/process/test-support";
import { expect, it, vi } from "vitest";
import { readinessSettled, serveTest } from "./support.ts";

const owner = testFolders({ tier: "process" });

it("tells of what is left with the settings, signals each change, and drops it when a check says it is gone", async () => {
  watchDiagnostics(owner, "warn");
  const t = await serveTest(owner);
  const stream = await t.subscribe({ kind: "all" });
  await readinessSettled(owner, stream, () =>
    t.request("GET", "/api/providers")
  );
  const notices = async () =>
    answered(
      await t.request("GET", "/api/providers"),
      200,
      providerSettingsSchema
    ).cleanup;
  const recheck = async () =>
    answered(
      await t.request("POST", "/api/providers/cleanup/recheck"),
      200,
      cleanupRecheckSchema
    );
  const signalled = async (change: () => unknown) => {
    const { settingsSignals } = await stream.received();
    await change();
    await owner.wait(
      owner.observe(
        stream.settingsChanged(settingsSignals),
        "a settings signal"
      ),
      "SETTINGS_CHANGE"
    );
  };
  expect(await notices()).toEqual([]);

  const left: CleanupSubject = {
    key: "container:one",
    target: { kind: "container", container: "one" },
    recheck: vi
      .fn<CleanupSubject["recheck"]>()
      .mockResolvedValueOnce({ kind: "unconfirmed", cause: new Error("no") })
      .mockImplementationOnce(async () => ({
        kind: "still-left",
        subject: left,
      }))
      .mockResolvedValueOnce({ kind: "resolved" }),
  };
  await signalled(() => cleanupList.accept(left));
  const told = await notices();
  expect(told).toEqual([
    { id: expect.any(String), kind: "container", container: "one" },
  ]);

  const unknown = await recheck();
  expect(unknown.unconfirmed).toEqual(told.map(({ id }) => id));
  expect(unknown.settings.cleanup).toEqual(told);

  const still = await recheck();
  expect(still.unconfirmed).toEqual([]);
  expect(still.settings.cleanup).toEqual(told);

  await signalled(async () => {
    const gone = await recheck();
    expect(gone).toMatchObject({ unconfirmed: [], settings: { cleanup: [] } });
  });
  expect(await notices()).toEqual([]);
});
