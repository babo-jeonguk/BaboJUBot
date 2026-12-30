import {
  dashboardDays,
  runEndReasonSchema,
  runStatuses,
  taskStatuses,
  type OrganizationDashboard,
} from "@babojubot/contracts";
import {
  defaultScheduler,
  environmentManager,
  isServer,
  notifyManager,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { beforeEach, expect, test, vi } from "vitest";
import { z } from "zod";
import { testFolders } from "@babojubot/process/testing";
import { dashboardQuery } from "./api.ts";
import { answerRequests } from "../test/server-double-support.ts";

vi.mock("./send-request.ts", async (original) =>
  (await import("../test/server-double-support.ts")).answeredRequests(
    await original()
  )
);

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 대시보드를 연 날이 처음 보이기까지. */
    FIRST_DAY_SHOWN: Record<string, never>;
    /** 날이 바뀐 뒤 다시 물어 다음 날이 보이기까지. */
    NEXT_DAY_SHOWN: Record<string, never>;
  }
}

const orgId = "00000000-0000-4000-8000-000000000001";
const zeros = <K extends string>(keys: readonly K[]) =>
  z
    .record(z.enum(keys), z.number())
    .parse(Object.fromEntries(keys.map((k) => [k, 0])));

function utcDashboard(now: Date): OrganizationDashboard {
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate()
  );
  const day = 86_400_000;
  const dayBefore = (daysAgo: number) => ({
    date: new Date(today - daysAgo * day).toISOString().slice(0, 10),
    runsStarted: zeros(runStatuses),
    runsFinished: zeros(runEndReasonSchema.options),
    tasksCreated: zeros(taskStatuses),
    artifactsRecorded: 0,
  });
  return {
    organizationId: orgId,
    asOf: now.toISOString(),
    timeZone: "UTC",
    nextDayAt: new Date(today + day).toISOString(),
    tasks: zeros(taskStatuses),
    runs: zeros(runStatuses),
    cancelling: 0,
    artifacts: 0,
    days: [
      dayBefore(dashboardDays - 1),
      ...Array.from({ length: dashboardDays - 1 }, (_, i) =>
        dayBefore(dashboardDays - 2 - i)
      ),
    ],
    runningRuns: [],
    recentEvents: [],
  };
}

let client: QueryClient;

/** 구독이 알리는 마지막 날. `next`는 부른 뒤 처음 바뀐 날을 받고, 조회가 실패하면 그 실패로 거절한다. */
function watchToday(timeZone: string) {
  const observer = new QueryObserver(client, dashboardQuery(orgId, timeZone));
  let shown: string | undefined;
  let changed: PromiseWithResolvers<string>;
  const next = () => {
    changed = Promise.withResolvers();
    return owner.observe(changed.promise, "the day the dashboard shows");
  };
  const first = next();
  const unwatch = observer.subscribe(({ data, error }) => {
    if (error) changed.reject(error);
    const date = data?.days.at(-1)?.date;
    if (date === undefined || date === shown) return;
    shown = date;
    changed.resolve(date);
  });
  owner.restore(() => {
    unwatch();
  }, "the watched dashboard");
  return { first, next };
}

const owner = testFolders({ tier: "quick" });

beforeEach(() => {
  // 되돌리기는 늦게 맡긴 것부터 돈다: 구독, 대역, client, 알림, 시계, 환경 차례다.
  owner.restore(() => {
    environmentManager.setIsServer(() => isServer);
  }, "the environment");
  owner.restore(() => {
    vi.useRealTimers();
  }, "the clock");
  owner.restore(() => {
    vi.unstubAllEnvs();
  }, "the stubbed environment variables");
  owner.restore(() => {
    notifyManager.setScheduler(defaultScheduler);
  }, "the notification scheduler");
  // 화면 없는 Node에서는 Query가 재조회 타이머를 걸지 않으므로 브라우저로 둔다.
  environmentManager.setIsServer(() => false);
  vi.useFakeTimers();
  // Query는 구독에 알리는 일을 타이머로 미룬다. 멈춘 시계가 결과의 알림까지 멈추지 않게 한다.
  notifyManager.setScheduler(queueMicrotask);
  const made = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  owner.restore(() => {
    made.clear();
  }, "the query client");
  client = made;
});

test("after falling back to UTC, refetches at the next UTC midnight rather than the browser's", async () => {
  // 서울 10/27 23:00 = UTC 10/27 14:00. 서울 자정은 1시간 뒤, UTC 자정은 10시간 뒤다.
  // 브라우저 시계를 서울로 둔다(CI는 UTC라 브라우저 자정과 UTC 자정이 같아 구별되지 않는다).
  vi.stubEnv("TZ", "Asia/Seoul");
  vi.setSystemTime(new Date("2026-10-27T14:00:00Z"));
  const asked: (string | null)[] = [];
  answerRequests(owner, async (path: string) => {
    const timeZone = new URL(path, "http://web").searchParams.get("timeZone");
    asked.push(timeZone);
    return timeZone === "UTC"
      ? Response.json(utcDashboard(new Date()))
      : Response.json(
          { error: { code: "invalid_time_zone" } },
          { status: 422 }
        );
  });
  const today = watchToday("Asia/Seoul");
  expect(await owner.wait(today.first, "FIRST_DAY_SHOWN")).toBe("2026-10-27");
  expect(asked).toEqual(["Asia/Seoul", "UTC"]);

  await vi.advanceTimersByTimeAsync(2 * 3_600_000);
  expect(asked).toHaveLength(2);

  const tomorrow = today.next();
  await vi.advanceTimersByTimeAsync(8 * 3_600_000 + 2_000);
  expect(await owner.wait(tomorrow, "NEXT_DAY_SHOWN")).toBe("2026-10-28");
  expect(asked).toEqual(["Asia/Seoul", "UTC", "Asia/Seoul", "UTC"]);
});

test("waits by the server's clock, so a browser clock running ahead does not refetch before the day turns", async () => {
  // 브라우저 시계가 서버보다 빠를 때 브라우저 자정에 다시 물으면 서버는 아직 어제라 하루 동안 밀리지 않는다.
  vi.setSystemTime(new Date("2026-10-27T23:50:00Z"));
  const serverNow = () => new Date(Date.now() - 5 * 60_000);
  answerRequests(owner, async () => Response.json(utcDashboard(serverNow())));
  const today = watchToday("UTC");
  expect(await owner.wait(today.first, "FIRST_DAY_SHOWN")).toBe("2026-10-27");

  const tomorrow = today.next();
  await vi.advanceTimersByTimeAsync(15 * 60_000 + 2_000);
  expect(await owner.wait(tomorrow, "NEXT_DAY_SHOWN")).toBe("2026-10-28");
});
