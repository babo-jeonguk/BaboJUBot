import { createLateWork } from "@babojubot/process";
import type {
  ProviderConnection,
  ProviderReadinessCheck,
} from "@babojubot/contracts";
import { TestEvidenceFailure, present } from "@babojubot/contracts/testing";
import { fakeDeclarations } from "@babojubot/runtime/testing";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { ReadinessMonitor, readinessCheckTimeoutMs } from "./readiness.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { manualClock, watchDiagnostics } from "@babojubot/process/test-support";
import { neverAborted } from "../test/support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 준비 확인 하나(`ReadinessMonitor.check`)가 끝나기까지. */
    READINESS_CHECK: Record<string, never>;
    /** 준비 확인 감시를 닫기(`ReadinessMonitor.close`)까지. */
    READINESS_CLOSE: Record<string, never>;
    /** 첫 저장이 gate에 닿기까지. */
    READINESS_SAVE_HELD: Record<string, never>;
    /** 다른 연결의 저장이 시작되기까지. */
    READINESS_OTHER_SAVING: Record<string, never>;
    /** 연결 확인의 시한이 걸리기까지. */
    READINESS_LIMIT_ARMED: Record<string, never>;
    /** 격리 안전 확인이나 연결 확인이 시작되기까지. */
    READINESS_SAFETY_STARTED: Record<string, never>;
    /** 결과를 정한 뒤의 실패가 로그에 남기까지. */
    READINESS_LATE_FAILURE_LOGGED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

const limitArmed = (clock: ReturnType<typeof manualClock>) =>
  owner.step("READINESS_LIMIT_ARMED", () =>
    clock.whenScheduled(readinessCheckTimeoutMs)
  );

const ready: ProviderReadinessCheck = { status: "ready", reason: null };
const notReady: ProviderReadinessCheck = {
  status: "not_ready",
  reason: "credentials_invalid",
};

const notExecuted = () =>
  new TestEvidenceFailure({ code: "UNEXPECTED_CALL", what: "execute" });

/**
 * 연결 `p`의 첫 저장은 `gate`를 열 때까지 붙잡아 두고, 부른 차례를 남기는 가짜 저장. 다른 연결 `q`는 저장 차례를 기다리지
 * 않으므로, 그 저장이 시작되면(`otherSaving`) 그보다 먼저 시작한 `p`의 확인도 저장 차례를 정하는 자리까지 왔다.
 */
const fakes = () => {
  const gate = owner.gate();
  const stored = new Map<string, ProviderReadinessCheck>();
  const calls: string[] = [];
  const results = [ready, notReady];
  let saves = 0;
  const otherSaving = owner.signal();
  const connection = (
    id: string,
    checkReadiness: () => Promise<ProviderReadinessCheck>
  ): ProviderConnection => ({
    id,
    label: id.toUpperCase(),
    models: [],
    adapter: {
      ...fakeDeclarations(),
      async execute() {
        throw notExecuted();
      },
      checkReadiness,
    },
  });
  const save = async (provider: string, check: ProviderReadinessCheck) => {
    const name = provider === "q" ? "Q" : ++saves === 1 ? "A" : "B";
    calls.push(`start ${name}`);
    if (name === "A") await gate.wait(neverAborted);
    if (name === "Q") otherSaving.fire();
    stored.set(provider, check);
    calls.push(`end ${name}`);
    return check;
  };
  return {
    gate,
    stored,
    calls,
    otherSaving,
    connections: [
      connection("p", async () =>
        present(results.shift(), "the next scripted check")
      ),
      connection("q", async () => ready),
    ],
    save,
  };
};

describe("ReadinessMonitor", () => {
  it("saves the latest started check last even when an older check's save is slow", async () => {
    const f = fakes();
    const clock = manualClock();
    const monitor = new ReadinessMonitor({
      save: f.save,
      connections: f.connections,
      hub: { publishSettingsChanged() {} },
      lateWork: createLateWork({ clock }),
      now: () => new Date("2026-10-31T00:00:00.000Z"),
      clock,
    });

    const a = awaitedLater(
      owner.step("READINESS_CHECK", () => monitor.check("p"))
    );
    await owner.wait(f.gate.arrived, "READINESS_SAVE_HELD");
    const b = awaitedLater(
      owner.step("READINESS_CHECK", () => monitor.check("p"))
    );
    // B와 같은 길을 거치는 다른 연결의 확인을 B 뒤에 시작해, 그 저장이 시작된 것을 B의 도착 신호로 쓴다. 그때 B는 A의
    // 저장을 기다리고 있어야 한다.
    const other = awaitedLater(
      owner.step("READINESS_CHECK", () => monitor.check("q"))
    );
    await owner.wait(f.otherSaving.arrived, "READINESS_OTHER_SAVING");
    expect(f.calls).toEqual(["start A", "start Q", "end Q"]);
    expect(monitor.checking("p")).toBe(true);

    f.gate.open();
    await Promise.all([a, b, other]);
    expect(f.stored.get("p")).toEqual(notReady);
    expect(monitor.checking("p")).toBe(false);
    expect(f.calls.filter((call) => !call.endsWith("Q"))).toEqual([
      "start A",
      "end A",
      "start B",
      "end B",
    ]);
  });
});

describe("ReadinessMonitor with the isolation safety check", () => {
  const unavailable: ProviderReadinessCheck = {
    status: "not_ready",
    reason: "isolation_unavailable",
  };
  const monitorWith = (
    before: (
      connection: ProviderConnection,
      signal: AbortSignal
    ) => Promise<ProviderReadinessCheck | null>,
    checkReadiness: ProviderConnection["adapter"]["checkReadiness"] = async () =>
      ready
  ) => {
    const stored = new Map<string, ProviderReadinessCheck>();
    // 시한은 시험이 움직일 때만 온다. 남은 일의 장부가 거는 시한과 섞이지 않게 시계를 나눈다.
    const clock = manualClock();
    const lateWork = createLateWork({ clock: manualClock() });
    const connection: ProviderConnection = {
      id: "p",
      label: "P",
      models: [],
      adapter: {
        ...fakeDeclarations(),
        async execute() {
          throw notExecuted();
        },
        checkReadiness,
      },
    };
    const monitor = new ReadinessMonitor({
      save: async (provider, check) => stored.set(provider, check),
      connections: [connection],
      hub: { publishSettingsChanged() {} },
      lateWork,
      now: () => new Date("2026-11-06T00:00:00.000Z"),
      before,
      clock,
    });
    return { monitor, stored, lateWork, clock };
  };

  it("saves the safety check's own result even when it takes longer than a connection's check may", async () => {
    // 안전 확인은 자기 시한 안에 결과(통과·경계 열림·환경 없음)를 정한다. 연결의 확인 시한은 그 결과를 알수없음으로 바꾸지 않는다.
    const entered = owner.signal();
    const result = owner.gate();
    const { monitor, stored, clock } = monitorWith(() => {
      entered.fire();
      return result.wait(neverAborted).then(() => unavailable);
    });
    const checking = awaitedLater(
      owner.step("READINESS_CHECK", () => monitor.check("p"))
    );
    await owner.wait(entered.arrived, "READINESS_SAFETY_STARTED");
    // 연결의 확인 시한을 넘긴 뒤에 안전 확인이 결과를 낸다.
    clock.advance(readinessCheckTimeoutMs + 1);
    result.open();
    await checking;
    expect(stored.get("p")).toEqual(unavailable);
  });

  it("still limits the connection's own check after the safety check passes", async () => {
    const { monitor, stored, clock } = monitorWith(
      async () => null,
      () => new Promise(() => {})
    );
    const check = awaitedLater(
      owner.step("READINESS_CHECK", () => monitor.check("p"))
    );
    await limitArmed(clock);
    clock.advance(readinessCheckTimeoutMs);
    await check;
    expect(stored.get("p")).toEqual({
      status: "unknown",
      reason: "check_timeout",
    });
  });

  it.each([
    { left: "a safety check", by: "it closes" },
    { left: "a connection's own check", by: "it closes" },
    { left: "a safety check", by: "the server starts to close" },
    { left: "a connection's own check", by: "the server starts to close" },
  ])("leaves $left that is still running when $by", async ({ left, by }) => {
    const running = owner.signal();
    const result = owner.gate();
    let stopped: AbortSignal | undefined;
    const held = async (signal: AbortSignal) => {
      stopped = signal;
      running.fire();
      await result.wait(neverAborted);
    };
    const { monitor, stored, lateWork, clock } =
      left === "a safety check"
        ? monitorWith(async (_connection, signal) => {
            await held(signal);
            return null;
          })
        : monitorWith(
            async () => null,
            async (signal) => {
              await held(signal);
              return ready;
            }
          );
    const check = awaitedLater(
      owner.step("READINESS_CHECK", () => monitor.check("p"))
    );
    await owner.wait(running.arrived, "READINESS_SAFETY_STARTED");
    if (left === "a connection's own check") await limitArmed(clock);
    if (by === "it closes")
      await owner.step("READINESS_CLOSE", () => monitor.close());
    else lateWork.beginClose();
    await check;
    expect(stored.has("p")).toBe(false);
    // 떠난 확인은 멈추라는 신호를 받았고, 그 끝은 남은 일의 장부가 기다린다.
    expect(stopped?.aborted).toBe(true);
    const order: string[] = [];
    const ended = owner.observe(
      lateWork
        .ended()
        .then((unfinished) => order.push(`ended ${unfinished.length}`)),
      "the end of the late check"
    );
    await owner.wait(result.arrived, "READINESS_SAFETY_STARTED");
    order.push("answers");
    result.open();
    await owner.wait(ended, "READINESS_CLOSE");
    expect(order).toEqual(["answers", "ended 0"]);
  });

  it("does not call it a failure when a check it left ends for that reason", async () => {
    const running = owner.signal();
    const warned = watchDiagnostics(owner, "warn");
    const errors = watchDiagnostics(owner, "error");
    const { monitor, lateWork } = monitorWith(
      async () => null,
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
          running.fire();
        })
    );
    const check = awaitedLater(
      owner.step("READINESS_CHECK", () => monitor.check("p"))
    );
    await owner.wait(running.arrived, "READINESS_SAFETY_STARTED");
    await owner.step("READINESS_CLOSE", () => monitor.close());
    await check;
    expect(await owner.step("READINESS_CLOSE", () => lateWork.ended())).toEqual(
      []
    );
    expect([...warned.seen(), ...errors.seen()]).toEqual([]);
  });

  it.each(["connection check past its limit", "safety check after a stop"])(
    "logs the failure of a %s, whose result is already decided",
    async (late) => {
      const running = owner.signal();
      const failing = owner.gate();
      const injected = Object.assign(new Error("text of the other side"), {
        code: "ECONNRESET",
      });
      const fail = async () => {
        running.fire();
        await failing.wait(neverAborted);
        throw injected;
      };
      const warned = watchDiagnostics(owner, "warn");
      const safety = late.startsWith("safety");
      const { monitor, clock } = safety
        ? monitorWith(fail)
        : monitorWith(async () => null, fail);
      const check = awaitedLater(
        owner.step("READINESS_CHECK", () => monitor.check("p"))
      );
      await owner.wait(running.arrived, "READINESS_SAFETY_STARTED");
      if (safety) await owner.step("READINESS_CLOSE", () => monitor.close());
      else {
        await limitArmed(clock);
        clock.advance(readinessCheckTimeoutMs);
      }
      await check;
      expect(warned.seen()).toEqual([]);
      const written = warned.next();
      failing.open();
      await owner.wait(written, "READINESS_LATE_FAILURE_LOGGED");
      expect(warned.seen()).toEqual([
        {
          event: "providers.readiness-failed-late",
          fields: { connectionId: "p" },
          cause: "ECONNRESET",
        },
      ]);
    }
  );
});
