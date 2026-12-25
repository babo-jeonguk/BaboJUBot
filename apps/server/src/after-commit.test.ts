import { testFolders, ownedSpy } from "@babojubot/process/testing";
import type { Event } from "@babojubot/contracts";
import { fakeClock, neverAborted } from "../test/support.ts";
import type { RunCancellation } from "@babojubot/core";
import { refused, stored, type AfterCommit } from "@babojubot/db";
import { describe, expect, it, vi } from "vitest";
import { applyAfterCommit, completeStored } from "./after-commit.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { loggedDiagnostics } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 커밋 뒤 할 일 적용(`applyAfterCommit`)이 끝나기까지. */
    AFTER_COMMIT_APPLY: Record<string, never>;
    /** 저장된 결과를 적용하고 값으로 마무리(`completeStored`)하기까지. */
    AFTER_COMMIT_COMPLETE: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

const event = (id: number): Event => ({
  id,
  organizationId: "A",
  type: "organization.created",
  payload: { name: "x", stage: "planning", leadAgentId: "lead" },
  createdAt: new Date().toISOString(),
});

/**
 * 조직 재개 처리는 `release`를 부를 때까지 끝나지 않는다. 동기 효과는 기록의 길이(`push`의 값)를 돌려준다.
 * 형은 `void`를 돌려주는 함수 자리에 값을 돌려주는 함수를 받으므로, 제품은 promise가 아닌 반환값을 끝난 동기 효과로 다뤄야 한다(promise인지는 thenable로 본다).
 */
const fakes = () => {
  const calls: string[] = [];
  const resumed = owner.gate();
  return {
    calls,
    release: () => resumed.open(),
    deps: {
      hub: {
        publish: (...events: Event[]) =>
          calls.push(`publish ${events.map((e) => e.id).join(",")}`),
        publishSettingsChanged: () => calls.push("settings changed"),
      },
      dispatcher: {
        cancel: (cancellation: RunCancellation | null) =>
          calls.push(`cancel ${cancellation?.runIds.join(",") ?? "none"}`),
        kickOrganization: async (organizationId: string) => {
          calls.push(`resume ${organizationId}`);
          await resumed.wait(neverAborted);
          calls.push(`resumed ${organizationId}`);
        },
        kick: (agentId: string) => calls.push(`kick ${agentId}`),
        kickProvider: async (provider: string) => {
          calls.push(`kick waiting for ${provider}`);
        },
      },
    },
  };
};

describe("applyAfterCommit", () => {
  it("preserves committed results and delivers events and wakes when workspace preparation fails", async () => {
    const f = fakes();
    const errors = ownedSpy(owner, () =>
      vi.spyOn(console, "error").mockImplementation(() => {})
    );
    const result = await owner.step("AFTER_COMMIT_COMPLETE", () =>
      completeStored(
        {
          ...f.deps,
          ensureWorkspace: async () => {
            throw new Error("disk unavailable");
          },
        },
        stored({ id: "saved" }, { events: [event(1)], woken: ["lead"] })
      )
    );
    expect(result).toEqual({ kind: "ok", value: { id: "saved" } });
    expect(f.calls).toEqual(["publish 1", "kick lead"]);
    // 진단에는 오류 문구 대신 원인 코드를 남긴다(CODING_STANDARDS.md#제품-코드).
    expect(loggedDiagnostics(errors.mock.calls)).toEqual([
      {
        event: "workspace.preparation-failed",
        fields: { organizationId: "A" },
        cause: "Error",
      },
    ]);
  });
  it("publishes, cancels, waits for the resumed organization, then kicks", async () => {
    fakeClock(owner);
    const f = fakes();
    const applied = awaitedLater(
      owner.step("AFTER_COMMIT_APPLY", () =>
        applyAfterCommit(f.deps, {
          events: [event(1), event(2)],
          cancellation: { reason: "owner_interrupt", runIds: ["r1"] },
          resumedOrganizationId: "A",
          woken: ["lead", "worker"],
        })
      )
    );
    // 재개 처리를 풀기 전에 가짜 시계의 타이머와 microtask를 다 돌린다. 재개를 기다리지 않고 microtask나 가짜 시계의 타이머로 촉진하는
    // 틀린 구현이면 이때 이미 촉진이 있다. 실제 시계나 입출력으로 미루는 틀린 구현은 이 판정이 잡지 못한다.
    await vi.runAllTimersAsync();
    expect(f.calls).toEqual(["publish 1,2", "cancel r1", "resume A"]);

    f.release();
    await applied;
    expect(f.calls).toEqual([
      "publish 1,2",
      "cancel r1",
      "resume A",
      "resumed A",
      "kick lead",
      "kick worker",
    ]);
  });

  it("signals a settings change first and kicks agents waiting for a freed provider last", async () => {
    const f = fakes();
    await owner.step("AFTER_COMMIT_APPLY", () =>
      applyAfterCommit(f.deps, {
        events: [],
        woken: ["lead"],
        settingsChanged: true,
        providersFreed: ["fake-2"],
      })
    );
    expect(f.calls).toEqual([
      "settings changed",
      "kick lead",
      "kick waiting for fake-2",
    ]);
  });

  it("does only what the stored result asks for", async () => {
    const f = fakes();
    await owner.step("AFTER_COMMIT_APPLY", () =>
      applyAfterCommit(f.deps, { events: [event(3)], woken: ["lead"] })
    );
    expect(f.calls).toEqual(["publish 3", "kick lead"]);
  });
});

describe("applyAfterCommit when an effect fails", () => {
  const everything: AfterCommit = {
    events: [event(5)],
    settingsChanged: true,
    cancellation: { reason: "owner_interrupt", runIds: ["r1"] },
    resumedOrganizationId: "A",
    woken: ["lead", "worker"],
    providersFreed: ["fake", "fake-2"],
  };
  const all = [
    "publish 5",
    "settings changed",
    "cancel r1",
    "resume A",
    "resumed A",
    "kick lead",
    "kick worker",
    "kick waiting for fake",
    "kick waiting for fake-2",
  ] as const;

  it.each([
    [
      "publish",
      "publish 5",
      { event: "after-commit.publish-failed", fields: { eventIds: [5] } },
    ],
    [
      "settings",
      "settings changed",
      { event: "after-commit.settings-signal-failed" },
    ],
    [
      "cancel",
      "cancel r1",
      { event: "after-commit.cancel-failed", fields: { runIds: ["r1"] } },
    ],
    [
      "resume",
      "resumed A",
      { event: "after-commit.kick-failed", fields: { organizationId: "A" } },
    ],
    [
      "kick",
      "kick lead",
      { event: "after-commit.kick-failed", fields: { agentId: "lead" } },
    ],
    [
      "kick waiting",
      "kick waiting for fake",
      { event: "after-commit.kick-failed", fields: { provider: "fake" } },
    ],
  ] as const)(
    "keeps the saved result, reports the failed %s effect, and still applies the others in order",
    async (_name, failing, reported) => {
      const f = fakes();
      f.release();
      const errors = ownedSpy(owner, () =>
        vi.spyOn(console, "error").mockImplementation(() => {})
      );
      const fail = (call: string) => {
        f.calls.push(call);
        if (call === failing) throw new Error("effect failed");
      };
      const deps = {
        hub: {
          publish: () => fail("publish 5"),
          publishSettingsChanged: () => fail("settings changed"),
        },
        dispatcher: {
          cancel: () => fail("cancel r1"),
          // 재개는 부른 뒤에 끝난다: 제품이 그 끝을 기다리지 않으면 뒤 깨우기가 먼저 남는다.
          kickOrganization: () => {
            f.calls.push("resume A");
            return Promise.resolve().then(() => fail("resumed A"));
          },
          kick: (agentId: string) => fail(`kick ${agentId}`),
          kickProvider: async (provider: string) =>
            fail(`kick waiting for ${provider}`),
        },
      };

      expect(
        await owner.step("AFTER_COMMIT_COMPLETE", () =>
          completeStored(deps, stored({ id: "saved" }, { ...everything }))
        )
      ).toEqual({ kind: "ok", value: { id: "saved" } });
      expect(f.calls).toEqual(all);
      // 진단에는 오류 문구 대신 원인 코드를 남긴다(CODING_STANDARDS.md#제품-코드).
      expect(loggedDiagnostics(errors.mock.calls)).toEqual([
        { ...reported, cause: "Error" },
      ]);
    }
  );

  it("keeps going when reporting a failure fails too", async () => {
    const f = fakes();
    f.release();
    ownedSpy(owner, () => vi.spyOn(console, "error")).mockImplementation(() => {
      throw new Error("log sink unavailable");
    });
    await owner.step("AFTER_COMMIT_APPLY", () =>
      applyAfterCommit(
        {
          ...f.deps,
          hub: {
            ...f.deps.hub,
            publish: () => {
              throw new Error("hub down");
            },
          },
        },
        { ...everything }
      )
    );
    expect(f.calls).toEqual(all.slice(1));
  });
});

describe("completeStored", () => {
  it("applies what comes after a successful save and returns only the value", async () => {
    const f = fakes();
    expect(
      await owner.step("AFTER_COMMIT_COMPLETE", () =>
        completeStored(f.deps, stored({ id: "x" }, { events: [event(4)] }))
      )
    ).toEqual({ kind: "ok", value: { id: "x" } });
    expect(f.calls).toEqual(["publish 4"]);
  });

  it("applies nothing for a refusal", async () => {
    const f = fakes();
    expect(
      await owner.step("AFTER_COMMIT_COMPLETE", () =>
        completeStored(f.deps, refused("not_found"))
      )
    ).toEqual({
      kind: "refused",
      reason: "not_found",
    });
    expect(f.calls).toEqual([]);
  });
});
