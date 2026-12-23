import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import {
  closeStarted,
  failedStepText,
  type FailedStep,
  type Started,
} from "./shutdown.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { eventuallyMs, neverAborted } from "../test/support.ts";

const owner = testFolders();

// 서버 진입점(main.ts)의 정리 순서: 서버를 닫고 DB를 닫는다. 하나가 실패해도 나머지를 닫고, 실패는 알린 뒤 false로 돌려준다
// (진입점은 그때 1로 끝난다). 실제 서버·DB로는 닫기 실패를 결정적으로 만들 수 없어 이 경계에서 확인한다.
function resource(name: string, calls: string[], error?: Error) {
  return {
    close: async () => {
      calls.push(name);
      if (error) throw error;
    },
  };
}
function reporter() {
  const reports: [FailedStep, unknown][] = [];
  return {
    reports,
    report: (step: FailedStep, error: unknown) =>
      void reports.push([step, error]),
  };
}

describe("closeStarted", () => {
  it("closes the server and then the database", async () => {
    const calls: string[] = [];
    const { reports, report } = reporter();
    const ok = await closeStarted(
      Promise.resolve({
        server: resource("server", calls),
        handle: resource("database", calls),
      }),
      report
    );
    expect(ok).toBe(true);
    expect(calls).toEqual(["server", "database"]);
    expect(reports).toEqual([]);
  });

  it("closes the database when the stop came before the server started", async () => {
    const calls: string[] = [];
    const { reports, report } = reporter();
    const ok = await closeStarted(
      Promise.resolve({ handle: resource("database", calls) }),
      report
    );
    expect(ok).toBe(true);
    expect(calls).toEqual(["database"]);
    expect(reports).toEqual([]);
  });

  it("still closes the database when the server fails to close, and reports the failure", async () => {
    const calls: string[] = [];
    const { reports, report } = reporter();
    const error = new Error("server close failed");
    const ok = await closeStarted(
      Promise.resolve({
        server: resource("server", calls, error),
        handle: resource("database", calls),
      }),
      report
    );
    expect(ok).toBe(false);
    expect(calls).toEqual(["server", "database"]);
    expect(reports).toEqual([[{ stage: "close", resource: "server" }, error]]);
  });

  it("reports a database that fails to close", async () => {
    const calls: string[] = [];
    const { reports, report } = reporter();
    const error = new Error("database close failed");
    const ok = await closeStarted(
      Promise.resolve({
        server: resource("server", calls),
        handle: resource("database", calls, error),
      }),
      report
    );
    expect(ok).toBe(false);
    expect(calls).toEqual(["server", "database"]);
    expect(reports).toEqual([
      [{ stage: "close", resource: "database" }, error],
    ]);
  });

  it("reports both failures when the server and the database fail to close", async () => {
    const calls: string[] = [];
    const { reports, report } = reporter();
    const serverError = new Error("server close failed");
    const databaseError = new Error("database close failed");
    const ok = await closeStarted(
      Promise.resolve({
        server: resource("server", calls, serverError),
        handle: resource("database", calls, databaseError),
      }),
      report
    );
    expect(ok).toBe(false);
    expect(calls).toEqual(["server", "database"]);
    // 진단은 원인 코드만 남기므로(main.ts) 어느 닫기가 실패했는지는 보고한 단계가 가른다. 같은 코드여도 둘을 구분한다.
    expect(reports).toEqual([
      [{ stage: "close", resource: "server" }, serverError],
      [{ stage: "close", resource: "database" }, databaseError],
    ]);
  });

  // 정리 시한이 지나면 진입점이 멈춘 곳을 알린다: 서버·DB가 알리는 진행, 지금 단계에 머문 시간, 앞 단계마다 걸린 시간.
  it("names the step it is on while closing", async () => {
    const { report } = reporter();
    let where = () => "";
    const serverClosed = owner.gate();
    const databaseClosed = owner.gate();
    const atServer = owner.signal();
    const atDatabase = owner.signal();
    let startup!: (started: Started) => void;
    const closing = awaitedLater(
      closeStarted(
        new Promise<Started>((resolve) => (startup = resolve)),
        report,
        (describe) => (where = describe)
      )
    );
    expect(where()).toMatch(/^the start for \d+\.\ds$/);
    startup({
      server: {
        close: () => (atServer.fire(), serverClosed.wait(neverAborted)),
        progress: () => "waiting for requests: GET /api/inbox",
      },
      handle: {
        close: () => (atDatabase.fire(), databaseClosed.wait(neverAborted)),
        progress: () => "stopping Postgres (fast)",
      },
    });
    await atServer.arrived(eventuallyMs, "the server close was not reached");
    expect(where()).toMatch(
      /^the server \(waiting for requests: GET \/api\/inbox\) for \d+\.\ds, after the start \d+\.\ds$/
    );
    serverClosed.open();
    await atDatabase.arrived(
      eventuallyMs,
      "the database close was not reached"
    );
    expect(where()).toMatch(
      /^the database \(stopping Postgres \(fast\)\) for \d+\.\ds, after the start \d+\.\ds, the server \d+\.\ds$/
    );
    databaseClosed.open();
    expect(await closing).toBe(true);
  });

  it("reports a failed start and has nothing left to close", async () => {
    const { reports, report } = reporter();
    const error = new Error("start failed");
    const ok = await closeStarted(Promise.reject(error), report);
    expect(ok).toBe(false);
    expect(reports).toEqual([[{ stage: "start" }, error]]);
  });
});

// 진입점이 운영자에게 남기는 머리말이다: 글 자체가 계약이라 전체를 견준다.
describe("failedStepText", () => {
  it("names the step that failed in the line an operator reads", () => {
    const steps: FailedStep[] = [
      { stage: "start" },
      { stage: "close", resource: "server" },
      { stage: "close", resource: "database" },
    ];
    expect(steps.map(failedStepText)).toEqual([
      "[server] start failed",
      "[server] closing the server failed",
      "[server] closing the database failed",
    ]);
  });
});
