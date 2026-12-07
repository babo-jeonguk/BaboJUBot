import { once } from "node:events";
import { existsSync } from "node:fs";
import { expect } from "@playwright/test";
import {
  awaitedLater,
  folderRemoveMs,
  ownedStep,
  withOwner,
} from "@babojubot/process/test-cleanup";
import { outerMarginMs, within } from "@babojubot/process/test-support";
import { startIsolatedServer } from "./isolated-server.ts";
import { goalInput } from "./organization.ts";
import { test } from "./owner.ts";
import { alive, exitWaitMs, serverScopeMs } from "./server-process.ts";

// 모든 OS(Windows 포함)에서 같은 멈춤 경로(부모의 멈춤 메시지)로 확인한다. fixture가 쓰는 소유자 범위(`withOwner`)를 시험이 직접 열어,
// 시험 중간의 멈춤(`end`)과 범위의 정리가 지운 폴더를 본다. 범위 실행은 시험의 소유자(시한 없는 fixture)가 스스로 끝나는 일로 얻는다:
// 본문이 시한을 넘겨도 fixture의 정리가 그 끝을 확인하고 실패를 알린다.

/** 서버 범위 하나를 띄우고 멈추는 시험의 범위 상한(`serverScopeMs`)과 그 시험의 시한(범위 + 여유). */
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
          // 다시 멈춰도 같은 결과다.
          await expect(scope.end(server.child)).resolves.toBeUndefined();
          return server;
        },
        { removeTimeoutMs: folderRemoveMs }
      ),
    serverScopeMs
  );
  // 폴더는 범위의 정리가 서버의 끝을 확인한 뒤 지운다.
  expect(existsSync(stopped.folder)).toBe(false);
});

// 시험 중간의 멈춤(`end`)은 fixture의 정리와 같은 놓기를 돈다. 멈춤의 실패를 기대하므로 남은 것이 모두 끝났음을 다른 길로 확인하면
// 범위의 정리가 폴더를 지운다(`stopFailureExpected`).
/** 스스로 끝나는 서버를 기다리는 시험의 범위 상한: 서버 범위(`serverScopeMs`)에 멈춤 요청 뒤의 끝 기다림(`exitWaitMs`)을 더한다. */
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
          // fixture가 멈추라고 하기 전에, fixture 밖에서 보낸 멈춤 요청으로 서버가 정상 정리 경로(종료 코드 0)로 스스로 끝난다.
          const exited = awaitedLater(once(server.child, "exit"));
          server.child.send({ type: "babojubot:stop" });
          const [code] = await within(
            exited,
            exitWaitMs,
            "the server did not end after the stop request"
          );
          expect(code).toBe(0);
          await expect(scope.end(server.child)).rejects.toThrow(
            /멈추라고 하기 전에 끝났다/
          );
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
  // 생성으로 깨어난 Lead의 실행 시도는 서버 시계로 시작·종료 시각을 적는다.
  // 새로 띄운 서버에서 생성으로 깨어난 Lead의 실행 시도 전체를 기다리므로 기본 5초보다 넉넉히 둔다(다른 spec과 같은 30초).
  await expect
    .poll(
      async () =>
        (
          (await (
            await request.get(`${server.url}/api/organizations/${org.id}/runs`)
          ).json()) as { startedAt: string; finishedAt: string | null }[]
        ).map((r) => [r.startedAt, r.finishedAt]),
      { timeout: 30_000 }
    )
    .toEqual([["2026-03-10T14:59:00.000Z", "2026-03-10T14:59:00.000Z"]]);
  const dashboard = async () =>
    (await (
      await request.get(
        `${server.url}/api/organizations/${org.id}/dashboard?timeZone=Asia/Seoul`
      )
    ).json()) as { asOf: string; days: { date: string }[] };
  expect((await dashboard()).days.at(-1)!.date).toBe("2026-03-10");
  // 시계는 멈춰 있다가 옮긴 시각부터 그 시각이다.
  await server.setNow("2026-03-10T15:00:01.000Z");
  const after = await dashboard();
  expect(after.asOf).toBe("2026-03-10T15:00:01.000Z");
  expect(after.days.at(-1)!.date).toBe("2026-03-11");
  await expect(server.setNow("어제")).rejects.toThrow(/시각이 아니다/);
});

test("only a server started with a clock can move it", async ({ owner }) => {
  const server = await startIsolatedServer(owner);
  await expect(server.setNow("2026-03-10T15:00:01.000Z")).rejects.toThrow(
    /`clock`/
  );
});
