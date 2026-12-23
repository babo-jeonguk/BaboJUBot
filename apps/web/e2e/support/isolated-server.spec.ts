import { realClock } from "@babojubot/process";
import {
  entryState,
  readUntil,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { detailOf, expect } from "./failure-of.ts";
import {
  ClockSetFailure,
  startIsolatedServer,
  test as isolatedTest,
} from "./isolated-server.ts";
import { goalInput } from "./organization.ts";
import { tieredTest } from "./owner.ts";
import { alive, ServerProcessFailure } from "./server-process.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 멈추라고 한 격리 서버가 스스로 끝나기까지. */
    ISOLATED_SERVER_EXIT: Record<string, never>;
    /** 시계 서버의 실행 시도가 끝나기까지. */
    ISOLATED_SERVER_RUNS: Record<string, never>;
  }
}

const test = tieredTest("process");

// 모든 OS(Windows 포함)에서 같은 멈춤 경로(부모의 멈춤 메시지)로 확인한다.

test("stopping a server that is still running succeeds after it stops its Postgres and removes its data", async ({
  owner,
}) => {
  const rounds = testedRoundsOn(owner, realClock, "process");
  const server = await startIsolatedServer(rounds.owner);
  expect(alive(server.postgresPid)).toBe(true);
  await server.stop();
  expect(alive(server.pid)).toBe(false);
  expect(alive(server.postgresPid)).toBe(false);
  await server.stop();
  await rounds.finish("passed");
  expect(entryState(server.folder)).toBe("absent");
});

test("a server that ended on its own during the test fails the teardown, even with exit code 0", async ({
  owner,
}) => {
  const rounds = testedRoundsOn(owner, realClock, "process");
  const server = await startIsolatedServer(rounds.owner, {
    stopFailureExpected: true,
  });
  const exited = rounds.owner.observe(server.child, "exit");
  server.child.send({ type: "babojubot:stop" });
  const [code] = await rounds.owner.wait(exited, "ISOLATED_SERVER_EXIT");
  expect(code).toBe(0);
  const early = await server.stop().then(
    () => undefined,
    (error: unknown) => error
  );
  // 실제 서버의 출력(port·폴더·로그)은 실행마다 달라 견주지 않는다.
  const { output: _output, ...earlyDetail } = detailOf(
    early,
    ServerProcessFailure,
    "ENDED_BEFORE_STOP"
  );
  expect(earlyDetail).toEqual({
    code: "ENDED_BEFORE_STOP",
    label: "격리 E2E 서버",
    exit: { code: 0, signal: null },
  });
  expect(alive(server.postgresPid)).toBe(false);
  await rounds.finish("passed");
  expect(entryState(server.folder)).toBe("absent");
});

isolatedTest(
  "only the requests bound to the isolated server take a relative address",
  async ({ page, request, server, baseURL }) => {
    // 상대 주소가 실패하는 까닭이다. Playwright의 실패에는 이것을 가릴 code가 없다.
    expect(baseURL).toBeUndefined();
    const health = "/api/health";
    expect((await server.request.get(health)).status()).toBe(200);
    // 공용 서버도 이 주소에 답하므로, 상대 주소가 새면 이 요청들이 성공한다.
    for (const leaking of [
      () => page.goto("/"),
      () => page.request.get(health),
      () => request.get(health),
    ])
      await expect(leaking()).rejects.toBeInstanceOf(Error);
  }
);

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
  const runs = await readUntil(
    owner,
    "ISOLATED_SERVER_RUNS",
    async () => {
      const response = await request.get(
        `${server.url}/api/organizations/${org.id}/runs`
      );
      expect(response.status()).toBe(200);
      return (await response.json()) as {
        startedAt: string;
        finishedAt: string | null;
      }[];
    },
    (listed) =>
      listed.length > 0 && listed.every((run) => run.finishedAt !== null)
  );
  expect(runs.map((run) => [run.startedAt, run.finishedAt])).toEqual([
    ["2026-03-10T14:59:00.000Z", "2026-03-10T14:59:00.000Z"],
  ]);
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
