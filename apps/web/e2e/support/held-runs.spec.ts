import { organizationSchema, runSummaryListSchema } from "@babojubot/contracts";
import { realClock } from "@babojubot/process";
import { stageTierMs, testedRoundsOn } from "@babojubot/process/test-support";
import type { z } from "zod";
import { expect } from "./failure-of.ts";
import {
  createSettledOrganization,
  HeldRunsFailure,
  heldRuns,
  organizationState,
  readState,
} from "./organization.ts";
import { test } from "./owner.ts";

test("a body that fails while it holds a run leaves no run on the shared server", async ({
  page,
  owner,
}) => {
  const { id } = await createSettledOrganization(
    owner,
    page,
    "붙잡은 실행 정리 조직"
  );
  const rounds = testedRoundsOn(owner, realClock, "process");
  await heldRuns(rounds.owner, page.request, id).holdLead();
  await organizationState(
    owner,
    "WEB_RUN_STATE",
    { request: page.request, organizationId: id },
    (get) => get("/runs", runSummaryListSchema),
    (runs) => runs.some(({ status }) => status === "running")
  );
  await rounds.finish("failed");
  const runs = await readState(
    page.request,
    `/api/organizations/${id}/runs`,
    runSummaryListSchema
  );
  expect(runs.map(({ status }) => status).toSorted()).toEqual([
    "cancelled",
    "completed",
  ]);
});

test("a held run that outlives the stop is the cleanup's failure, naming the run", async ({
  page,
  owner,
}) => {
  const { id, ...organization } = await createSettledOrganization(
    owner,
    page,
    "멈춘 뒤에도 실행이 남는 조직"
  );
  const [ended] = await readState(
    page.request,
    `/api/organizations/${id}/runs`,
    runSummaryListSchema
  );
  const stuck = { ...ended!, status: "running", finishedAt: null } as const;
  const rounds = testedRoundsOn(owner, realClock, "process");
  // 멈춤은 받아들이지만 실행이 끝나지 않는 서버. 구독은 실제 서버에 한다.
  const answer = <S extends z.ZodType>(schema: S, body: z.input<NoInfer<S>>) =>
    Promise.resolve({
      status: () => 200,
      text: async () => JSON.stringify(schema.parse(body)),
      url: () => "",
    });
  const refused = (request: string) =>
    Promise.reject(new Error(`대역이 받지 않는 요청: ${request}`));
  let stopped = false;
  heldRuns(
    rounds.owner,
    {
      post: (path) => {
        if (path !== `/api/organizations/${id}/stop`)
          return refused(`POST ${path}`);
        stopped = true;
        return answer(organizationSchema, {
          ...organization,
          id,
          stage: "stopped",
        });
      },
      get: (path, options) => {
        if (stopped && path === "/api/health")
          return page.request.get(path, options);
        return stopped && path === `/api/organizations/${id}/runs`
          ? answer(runSummaryListSchema, [stuck])
          : refused(`GET ${path}`);
      },
    },
    id
  );
  await expect(rounds.finish("passed")).rejects.toContainFailureOf(
    HeldRunsFailure,
    {
      detail: {
        code: "RUNS_LEFT",
        organizationId: id,
        runIds: [stuck.id],
        ms: stageTierMs.step / 4,
      },
    }
  );
});
