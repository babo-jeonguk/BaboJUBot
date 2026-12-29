import { fileURLToPath } from "node:url";
import {
  apiFailureSchema,
  organizationDetailSchema,
  organizationSchema,
  overviewSchema,
  runSummaryListSchema,
  type OrganizationDetail,
  type Overview,
  type RunSummary,
} from "@babojubot/contracts";
import { ReplyFailure, present, only } from "@babojubot/contracts/testing";
import { realClock } from "@babojubot/process";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { manualClock, testedRoundsOn } from "@babojubot/process/test-support";
import { insideStepMs, stageTierMs } from "@babojubot/process/test-tiers";
import type { z } from "zod";
import { detailOf, expect } from "./failure-of.ts";
import { failedOnPurpose } from "./idle-server-run/failed-on-purpose.ts";
import { keepServerIdle, SharedServerFailure } from "./idle-server.ts";
import {
  createdOnScreen,
  createdOrganization,
  createSettledOrganization,
  readState,
  type OrganizationRequest,
  type StateReader,
} from "./organization.ts";
import { test } from "./owner.ts";
import { cleanupFailures, resultsOf, runPlaywright } from "./playwright-run.ts";
import { answered, UnansweredRequest } from "./replies.ts";
import { routeWork } from "./route-work.ts";

const config = fileURLToPath(
  new URL("./idle-server-run/playwright.config.ts", import.meta.url)
);

const overviewOf = (request: StateReader) =>
  readState(request, "/api/overview", overviewSchema);

test("a test that fails holding every run slot with its page cut off leaves the next test an idle server", async ({
  owner,
  baseURL,
}) => {
  const { output, report } = await runPlaywright(owner, {
    config,
    prefix: "IDLE_SERVER_RUN_",
    env: () => ({
      IDLE_SERVER_RUN_URL: present(baseURL, "the address of the server"),
    }),
  });
  const tests = resultsOf(report.suites).map(({ results }) => results);
  expect(
    tests.map((results) => results.map(({ status }) => status)),
    output
  ).toEqual([["failed"], ["passed"]]);
  const failing = present(tests.flat()[0], "the result of the failing test");
  expect(failing.errors, output).toHaveLength(1);
  expect(
    failing.annotations.map(({ type }) => type),
    output
  ).toContain(failedOnPurpose);
  expect(cleanupFailures(failing), output).toEqual([]);
});

test("an organization whose creation reply never reached the page is stopped with the round", async ({
  page,
  owner,
}) => {
  const name = `답을 잃은 조직 ${crypto.randomUUID()}`;
  const rounds = testedRoundsOn(owner, realClock, "process");
  await keepServerIdle(rounds.owner, page.request);
  const routes = routeWork(owner, page, "the creation whose reply is lost");
  await page.route(
    "**/api/organizations",
    routes.handler(async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await answered(await route.fetch(), 201, organizationDetailSchema);
      await route.abort("failed");
    })
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "연구 조직" })
    .getByRole("button", { name: "새 연구 조직" })
    .click();
  const dialog = page.getByRole("dialog", { name: "새 연구 조직" });
  await dialog.getByLabel("조직 이름").fill(name);
  await dialog.getByLabel("연구 목표").fill("답을 잃는다");
  const lost = {
    code: "NO_REPLY",
    detail: {
      method: "POST",
      path: "/api/organizations",
      reason: "net::ERR_FAILED",
    },
  } as const;
  await expect(
    createdOnScreen(rounds.owner, page, () =>
      dialog.getByRole("button", { name: "만들기" }).click()
    )
  ).rejects.toContainFailureOf(UnansweredRequest, lost);
  // 단계의 실패는 회차의 끝에서 한 번 더 알린다.
  await expect(rounds.finish("failed")).rejects.toContainFailureOf(
    UnansweredRequest,
    lost
  );
  const { organizations } = await overviewOf(page.request);
  expect(
    organizations
      .filter((o) => o.name === name)
      .map(({ stage, running }) => ({ stage, running }))
  ).toEqual([{ stage: "stopped", running: 0 }]);
});

test("a creation the body gave up on ends before the round stops what is open", async ({
  request,
  owner,
}) => {
  const rounds = testedRoundsOn(owner, realClock, "process");
  const calls: string[] = [];
  await keepServerIdle(rounds.owner, {
    get: (path, options) => {
      calls.push(path);
      return request.get(path, options);
    },
    post: (path, options) => request.post(path, options),
  });
  calls.length = 0;
  // 서버가 받는 때를 회차가 닫히기 시작한 뒤로 미룬다.
  const closing = Promise.withResolvers<void>();
  rounds.owner.atClose(closing.resolve);
  const creation = awaitedLater(
    createdOrganization(
      rounds.owner,
      {
        post: async (path, options) => {
          await closing.promise;
          const response = await request.post(path, options);
          calls.push("created");
          return response;
        },
      },
      { name: "본문이 버린 조직" }
    )
  );
  await rounds.finish("failed");
  const { id } = await creation;
  expect(calls[0]).toBe("created");
  const { stage } = await readState(
    request,
    `/api/organizations/${id}`,
    organizationDetailSchema
  );
  expect(stage).toBe("stopped");
});

test("a round refuses to start on a server that is not idle, names what was left and stops it", async ({
  page,
  owner,
}) => {
  const { id, name, createdAt } = await createSettledOrganization(
    owner,
    page,
    "앞 시험이 남긴 조직"
  );
  const rounds = testedRoundsOn(owner, realClock, "process");
  const refused = await keepServerIdle(rounds.owner, page.request).then(
    () => undefined,
    (error: unknown) => error
  );
  expect(
    detailOf(refused, SharedServerFailure, "LEFT_BY_EARLIER_TEST").organizations
  ).toEqual([
    {
      organizationId: id,
      name,
      stage: "awaiting_approval",
      running: 0,
      createdAt,
    },
  ]);
  const { organizations } = await overviewOf(page.request);
  expect(organizations.find((o) => o.organizationId === id)?.stage).toBe(
    "stopped"
  );
  await rounds.finish("failed");
});

const reply = <S extends z.ZodType>(
  status: number,
  schema: S,
  body: z.input<NoInfer<S>>
) =>
  Promise.resolve({
    status: () => status,
    text: async () => JSON.stringify(schema.parse(body)),
    url: () => "",
  });
const refusal = (status: number, code: string) =>
  reply(status, apiFailureSchema, { error: { code } });

/**
 * 비어 있다가 `made`가 생긴 서버의 대역. 멈춤과 도는 실행의 답은 조직마다 `stopped`·`running`이 정하고, 구독은 실제 서버에 한다.
 * 조직은 실제 서버에 있어야 구독할 수 있다.
 */
function standIn(
  real: OrganizationRequest,
  overview: Overview,
  made: readonly OrganizationDetail[],
  answers: {
    stopped: (id: string) => ReturnType<OrganizationRequest["post"]>;
    running: (id: string) => ReturnType<OrganizationRequest["get"]>;
    /** 멈추기를 부탁한 뒤의 단계와 도는 실행 수. */
    after: Pick<Overview["organizations"][number], "stage" | "running">;
  }
) {
  const asked: string[] = [];
  let reads = 0;
  const shown = made.map(({ id }) =>
    present(
      overview.organizations.find((o) => o.organizationId === id),
      `organization ${id} in the overview`
    )
  );
  const idOf = (path: string) =>
    present(path.split("/")[3], `the organization in ${path}`);
  const request: OrganizationRequest = {
    post(path) {
      asked.push(`POST ${path}`);
      return answers.stopped(idOf(path));
    },
    get(path, options) {
      if (path === "/api/health") return real.get(path, options);
      if (path !== "/api/overview") {
        asked.push(`GET ${path}`);
        return answers.running(idOf(path));
      }
      const read = reads++;
      return reply(200, overviewSchema, {
        ...overview,
        organizations:
          read === 0
            ? []
            : read === 1
              ? shown
              : shown.map((o) => ({ ...o, ...answers.after })),
      });
    },
  };
  return { request, asked };
}

test("a run that outlives the stop, an unreadable organization and one that ended are each settled and told apart", async ({
  page,
  owner,
}) => {
  const settled = async (name: string) =>
    createSettledOrganization(owner, page, name);
  const made = [
    await settled("실행이 남는 조직"),
    await settled("읽지 못하는 조직"),
    await settled("끝난 조직"),
  ] as const;
  const [{ id: left }, { id: unread }, { id: ended }] = made;
  const run = only(
    await readState(
      page.request,
      `/api/organizations/${left}/runs`,
      runSummaryListSchema
    ),
    "the first run"
  );
  const stuck: RunSummary = { ...run, status: "running", finishedAt: null };
  const readLeft = owner.signal();
  const { request, asked } = standIn(
    page.request,
    await overviewOf(page.request),
    made,
    {
      stopped: (id) =>
        reply(200, organizationSchema, {
          ...present(
            made.find((o) => o.id === id),
            `the made organization ${id}`
          ),
          stage: "stopped",
        }),
      running: (id) => {
        if (id === unread) return refusal(500, "internal");
        if (id === ended) return reply(200, runSummaryListSchema, []);
        readLeft.fire();
        return reply(200, runSummaryListSchema, [stuck]);
      },
      after: { stage: "stopped", running: 1 },
    }
  );
  const clock = manualClock();
  const rounds = testedRoundsOn(owner, clock, "process");
  await keepServerIdle(rounds.owner, request, clock);
  const finishing = owner.observe(
    rounds.finish("passed").then(
      () => undefined,
      (error: unknown) => error
    ),
    "the round's cleanup"
  );
  await owner.wait(readLeft.arrived, "WEB_RUN_STATE");
  // 놓기의 시한과 남는 실행을 기다리는 시한만 걸려 있으면 다른 두 조직의 확인은 끝났다.
  await owner.wait(
    owner.observe(
      clock.whenOnlyScheduled(stageTierMs.step, insideStepMs),
      "only the run that is left is waited for"
    ),
    "WEB_RUN_STATE"
  );
  clock.advance(insideStepMs);
  const failure = await owner.wait(finishing, "WEB_RUN_STATE");
  expect(failure).toContainFailureOf(SharedServerFailure, {
    detail: {
      code: "RUNS_LEFT",
      organizationId: left,
      stage: "stopped",
      runIds: [stuck.id],
    },
  });
  expect(failure).toContainFailureOf(SharedServerFailure, {
    detail: {
      code: "RUNS_UNREAD",
      organizationId: unread,
      stage: "stopped",
      runIds: [],
    },
  });
  expect(failure).toContainFailureOf(ReplyFailure, {
    detail: {
      code: "STATUS",
      expected: 200,
      status: 500,
      errorCode: "internal",
    },
  });
  expect(asked.toSorted()).toEqual(
    made
      .flatMap(({ id }) => [
        `POST /api/organizations/${id}/stop`,
        `GET /api/organizations/${id}/runs?status=running`,
      ])
      .toSorted()
  );
});

// Playwright에서 시한 0은 시한 없음이다.
test("a request sent when its share of the cleanup is spent still has a limit", async ({
  page,
  owner,
}) => {
  const made = await createSettledOrganization(owner, page, "늦게 멈춘 조직");
  const overview = await overviewOf(page.request);
  const clock = manualClock();
  const { request } = standIn(page.request, overview, [made], {
    stopped: () =>
      reply(200, organizationSchema, { ...made, stage: "stopped" }),
    running: () => reply(200, runSummaryListSchema, []),
    after: { stage: "stopped", running: 0 },
  });
  const limits: (number | undefined)[] = [];
  let reads = 0;
  const rounds = testedRoundsOn(owner, clock, "process");
  await keepServerIdle(
    rounds.owner,
    {
      async get(path, options) {
        const response = await request.get(path, options);
        // 둘째 읽기, 곧 멈출 조직을 찾는 데 몫을 모두 쓴다.
        if (reads++ === 1) clock.advance(insideStepMs);
        return response;
      },
      post(path, options) {
        limits.push(options.timeout);
        return request.post(path, options);
      },
    },
    clock
  );
  await rounds.finish("passed");
  expect(limits).toEqual([1]);
});

test("only the refusal that the organization is already closed counts as closed", async ({
  page,
  owner,
}) => {
  const made = [
    await createSettledOrganization(owner, page, "멈추기 전에 완료된 조직"),
  ];
  const overview = await overviewOf(page.request);
  const finishing = async (code: string) => {
    const rounds = testedRoundsOn(owner, realClock, "process");
    const { request } = standIn(page.request, overview, made, {
      stopped: () => refusal(409, code),
      running: () => reply(200, runSummaryListSchema, []),
      after: { stage: "completed", running: 0 },
    });
    await keepServerIdle(rounds.owner, request);
    await rounds.finish("passed");
  };
  await finishing("organization_closed");
  await expect(finishing("not_paused")).rejects.toContainFailureOf(
    ReplyFailure,
    {
      detail: {
        code: "ERROR_CODE",
        status: 409,
        expected: "organization_closed",
        errorCode: "not_paused",
      },
    }
  );
});

test("an organization still open after the stop fails the round that made it", async ({
  page,
  owner,
}) => {
  const made = await createSettledOrganization(
    owner,
    page,
    "멈춘 뒤에 다시 보이는 조직"
  );
  const { request } = standIn(
    page.request,
    await overviewOf(page.request),
    [made],
    {
      stopped: () =>
        reply(200, organizationSchema, { ...made, stage: "stopped" }),
      running: () => reply(200, runSummaryListSchema, []),
      after: { stage: "planning", running: 0 },
    }
  );
  const rounds = testedRoundsOn(owner, realClock, "process");
  await keepServerIdle(rounds.owner, request);
  await expect(rounds.finish("passed")).rejects.toContainFailureOf(
    SharedServerFailure,
    {
      detail: {
        code: "ORGANIZATIONS_LEFT",
        organizations: [
          {
            organizationId: made.id,
            name: made.name,
            stage: "planning",
            running: 0,
            createdAt: made.createdAt,
          },
        ],
      },
    }
  );
});
