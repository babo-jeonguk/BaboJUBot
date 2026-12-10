import { once } from "node:events";
import { existsSync } from "node:fs";
import { expect } from "./failure-of.ts";
import {
  awaitedLater,
  folderRemoveMs,
  ownedStep,
  withOwner,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs, within } from "@babojubot/process/test-support";
import { ClockSetFailure, startIsolatedServer } from "./isolated-server.ts";
import { goalInput, leadRun } from "./organization.ts";
import { test } from "./owner.ts";
import {
  alive,
  exitWaitMs,
  serverScopeMs,
  ServerProcessFailure,
} from "./server-process.ts";

// 모든 OS(Windows 포함)에서 같은 멈춤 경로(부모의 멈춤 메시지)로 확인한다.

const stoppingTestMs = serverScopeMs + outerMarginMs;

test("stopping a server that is still running succeeds after it stops its Postgres and removes its data", async ({
  owner,
}) => {
  test.setTimeout(stoppingTestMs);
  const stopped = await ownedStep(
    owner,
    "the isolated server scope",
    () =>
      withOwner(
        async (scope) => {
          const server = await startIsolatedServer(scope);
          expect(alive(server.postgresPid)).toBe(true);
          await expect(scope.end(server.child)).resolves.toBeUndefined();
          expect(alive(server.pid)).toBe(false);
          expect(alive(server.postgresPid)).toBe(false);
          await expect(scope.end(server.child)).resolves.toBeUndefined();
          return server;
        },
        { removeTimeoutMs: folderRemoveMs }
      ),
    serverScopeMs
  );
  expect(existsSync(stopped.folder)).toBe(false);
});

const selfEndScopeMs = serverScopeMs + exitWaitMs;

test("a server that ended on its own during the test fails the teardown, even with exit code 0", async ({
  owner,
}) => {
  test.setTimeout(selfEndScopeMs + outerMarginMs);
  const ended = await ownedStep(
    owner,
    "the isolated server scope",
    () =>
      withOwner(
        async (scope) => {
          const server = await startIsolatedServer(scope, {
            stopFailureExpected: true,
          });
          const exited = awaitedLater(once(server.child, "exit"));
          server.child.send({ type: "babojubot:stop" });
          const [code] = await within(
            exited,
            exitWaitMs,
            "the server did not end after the stop request"
          );
          expect(code).toBe(0);
          const early = await scope.end(server.child).then(
            () => undefined,
            (error: unknown) => error
          );
          expect(early).toBeFailureOf(ServerProcessFailure, {
            code: "ENDED_BEFORE_STOP",
          });
          if (
            !(early instanceof ServerProcessFailure) ||
            early.detail.code !== "ENDED_BEFORE_STOP"
          )
            throw early;
          // 실제 서버의 출력(port·폴더·로그)은 실행마다 달라 견주지 않는다.
          const { output: _output, ...earlyDetail } = early.detail;
          expect(earlyDetail).toEqual({
            code: "ENDED_BEFORE_STOP",
            label: "격리 E2E 서버",
            exit: { code: 0, signal: null },
          });
          expect(alive(server.postgresPid)).toBe(false);
          return server;
        },
        { removeTimeoutMs: folderRemoveMs }
      ),
    selfEndScopeMs
  );
  expect(existsSync(ended.folder)).toBe(false);
});

test("a clock server records and cuts days by the time the test sets, not the wall clock", async ({
  request,
  owner,
}) => {
  const server = await startIsolatedServer(owner, {
    clock: "2026-03-10T14:59:00.000Z",
  });
  const created = await request.post(`${server.url}/api/organizations`, {
    data: { name: "시계 조직", ...goalInput },
  });
  expect(created.status()).toBe(201);
  const org = (await created.json()) as { id: string };
  await expect
    .poll(
      async () =>
        (
          (await (
            await request.get(`${server.url}/api/organizations/${org.id}/runs`)
          ).json()) as { startedAt: string; finishedAt: string | null }[]
        ).map((r) => [r.startedAt, r.finishedAt]),
      leadRun
    )
    .toEqual([["2026-03-10T14:59:00.000Z", "2026-03-10T14:59:00.000Z"]]);
  const dashboard = async () =>
    (await (
      await request.get(
        `${server.url}/api/organizations/${org.id}/dashboard?timeZone=Asia/Seoul`
      )
    ).json()) as { asOf: string; days: { date: string }[] };
  expect((await dashboard()).days.at(-1)!.date).toBe("2026-03-10");
  await server.setNow("2026-03-10T15:00:01.000Z");
  const after = await dashboard();
  expect(after.asOf).toBe("2026-03-10T15:00:01.000Z");
  expect(after.days.at(-1)!.date).toBe("2026-03-11");
  await expect(server.setNow("어제")).rejects.toBeFailureOf(ClockSetFailure, {
    detail: { code: "REFUSED", iso: "어제", reason: "NOT_A_TIME" },
  });
});

test("only a server started with a clock can move it", async ({ owner }) => {
  const server = await startIsolatedServer(owner);
  await expect(server.setNow("2026-03-10T15:00:01.000Z")).rejects.toBeFailureOf(
    ClockSetFailure,
    {
      detail: { code: "CLOCK_DISABLED" },
    }
  );
});
