import { type RunStatus } from "@babojubot/contracts";
import { realClock } from "@babojubot/process";
import {
  readUntil,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { expect } from "./failure-of.ts";
import {
  createSettledOrganization,
  HeldRunsFailure,
  heldRuns,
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
  const statuses = async () =>
    (
      await readState<{ status: RunStatus }[]>(
        page.request,
        `/api/organizations/${id}/runs`
      )
    ).map((run) => run.status);
  await readUntil(owner, "WEB_RUN_STATE", statuses, (all) =>
    all.includes("running")
  );
  await rounds.finish("failed");
  expect((await statuses()).toSorted()).toEqual(["cancelled", "completed"]);
});

test("a held run that outlives the stop is the cleanup's failure, naming the run", async ({
  owner,
}) => {
  const rounds = testedRoundsOn(owner, realClock, "process");
  // 멈춤은 받아들이지만 실행이 끝나지 않는 서버.
  const answer = (status: number, body: unknown) =>
    Promise.resolve({ status: () => status, json: async () => body });
  const refused = (request: string) =>
    Promise.reject(new Error(`대역이 받지 않는 요청: ${request}`));
  let stopped = false;
  heldRuns(
    rounds.owner,
    {
      post: (path) => {
        if (path !== "/api/organizations/org/stop")
          return refused(`POST ${path}`);
        stopped = true;
        return answer(200, {});
      },
      get: (path) =>
        stopped && path === "/api/organizations/org/runs"
          ? answer(200, [{ id: "stuck", status: "running" }])
          : refused(`GET ${path}`),
    },
    "org"
  );
  await expect(rounds.finish("passed")).rejects.toContainFailureOf(
    HeldRunsFailure,
    {
      detail: {
        organizationId: "org",
        runIds: ["stuck"],
        ms: stageTierMs.step / 4,
      },
    }
  );
});
