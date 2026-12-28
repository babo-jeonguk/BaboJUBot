import {
  attemptEach,
  combinedFailure,
  combinedParts,
  isClosedStage,
  organizationSchema,
  overviewSchema,
  runSummaryListSchema,
  type LifecycleStage,
  type OverviewOrganization,
} from "@babojubot/contracts";
import { realClock, type Clock } from "@babojubot/process";
import {
  boundedBy,
  type StageDeadline,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { insideStepMs, requestLimitMs } from "@babojubot/process/test-tiers";
import {
  stateOnEvent,
  type OrganizationRequest,
  type StateReader,
} from "./organization.ts";
import { answered, refused } from "./replies.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 공용 서버가 비어 있는지 읽기까지. */
    WEB_SERVER_IDLE: Record<string, never>;
    /** 열린 조직이 모두 멈춤을 받아들이기까지. */
    WEB_ORGANIZATIONS_STOPPED: Record<string, never>;
    /** 남은 실행이 모두 끝나 공용 서버가 비기까지. */
    WEB_RUNS_ENDED: Record<string, never>;
  }
}

/** 공용 서버를 비어 있지 않게 하는 조직: 단계가 열려 있거나 도는 실행이 있다. */
export type BusyOrganization = Pick<
  OverviewOrganization,
  "organizationId" | "name" | "stage" | "running" | "createdAt"
>;

/** `runIds`는 마지막으로 읽은 도는 실행이다. 한 번도 읽지 못했으면 비어 있다. */
type UnendedRuns = {
  organizationId: string;
  stage: LifecycleStage;
  runIds: string[];
};

type SharedServerDetail =
  | { code: "LEFT_BY_EARLIER_TEST"; organizations: BusyOrganization[] }
  | { code: "ORGANIZATIONS_LEFT"; organizations: BusyOrganization[] }
  | ({ code: "RUNS_LEFT" } & UnendedRuns)
  | ({ code: "RUNS_UNREAD" } & UnendedRuns);

function sharedServerMessage(detail: SharedServerDetail) {
  switch (detail.code) {
    case "LEFT_BY_EARLIER_TEST":
      return `앞 시험이 공용 서버에 남긴 조직이 있다: ${busyNames(detail.organizations)}`;
    case "ORGANIZATIONS_LEFT":
      return `정리 뒤에도 공용 서버에 끝나지 않은 조직이 있다: ${busyNames(detail.organizations)}`;
    case "RUNS_LEFT":
      return `조직 ${detail.organizationId}(${detail.stage})의 실행이 끝나지 않았다: ${detail.runIds.join(", ")}`;
    case "RUNS_UNREAD":
      return `조직 ${detail.organizationId}(${detail.stage})의 실행이 끝났는지 읽지 못했다`;
  }
}

const busyNames = (organizations: readonly BusyOrganization[]) =>
  organizations
    .map(
      ({ organizationId, name, stage, running, createdAt }) =>
        `${organizationId} "${name}"(${stage}, 도는 실행 ${running}, ${createdAt} 생성)`
    )
    .join(", ");

/** 공용 서버가 시험 사이에 비어 있지 않거나, 비었는지 알 수 없다. */
export class SharedServerFailure extends Error {
  override readonly name = "SharedServerFailure";
  readonly code: SharedServerDetail["code"];
  readonly detail: SharedServerDetail;
  constructor(detail: SharedServerDetail, options?: ErrorOptions) {
    super(sharedServerMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 요청과 기다림이 나눠 쓰는 남은 시간. 놓기의 시한보다 먼저 끝나 원인을 알린다. */
type Limit = ReturnType<StageDeadline["part"]>;

const byId = (a: BusyOrganization, b: BusyOrganization) =>
  a.organizationId < b.organizationId ? -1 : 1;

/** 공용 서버를 비어 있지 않게 하는 조직 모두. 단계와 도는 실행은 서버가 한 transaction으로 읽는다. */
async function busyOrganizations(request: StateReader, limit: Limit) {
  const { organizations } = await answered(
    request.get("/api/overview", { timeout: requestLimitMs(limit) }),
    200,
    overviewSchema
  );
  return organizations
    .filter(({ stage, running }) => !isClosedStage(stage) || running > 0)
    .map(
      ({
        organizationId,
        name,
        stage,
        running,
        createdAt,
      }): BusyOrganization => ({
        organizationId,
        name,
        stage,
        running,
        createdAt,
      })
    )
    .toSorted(byId);
}

/** 조직마다 `work`를 함께 하고, 모두 끝난 뒤 실패를 조직 ID 차례로 모아 던진다. */
async function forEachOrganization(
  organizations: readonly BusyOrganization[],
  work: (organization: BusyOrganization) => Promise<void>,
  message: string
) {
  const failures = await Promise.all(
    organizations.map((organization) => attemptEach([() => work(organization)]))
  );
  if (failures.flat().length > 0)
    throw combinedFailure(failures.flat(), message);
}

/** 열린 조직을 모두 멈춘다. 답은 취소를 부탁한 것까지이고 실행의 끝이 아니다. */
const stopped = (
  request: OrganizationRequest,
  organizations: readonly BusyOrganization[],
  limit: Limit
) =>
  forEachOrganization(
    organizations.filter(({ stage }) => !isClosedStage(stage)),
    async ({ organizationId }) => {
      const response = await request.post(
        `/api/organizations/${organizationId}/stop`,
        { data: {}, timeout: requestLimitMs(limit) }
      );
      // 목록을 읽은 뒤 최종 완료된 조직은 이미 닫혔다.
      if (response.status() === 409)
        await refused(response, 409, "organization_closed");
      else await answered(response, 200, organizationSchema);
    },
    "열린 조직을 모두 멈추지 못했다"
  );

/** 조직의 도는 실행이 `limit` 안에 모두 끝나기를 그 조직의 Event마다 읽어 확인한다. */
async function runsEnded(
  request: OrganizationRequest,
  { organizationId, stage }: BusyOrganization,
  limit: Limit,
  clock: Clock
) {
  let runIds: string[] | undefined;
  const unended = (): SharedServerFailure =>
    new SharedServerFailure({
      code: runIds === undefined ? "RUNS_UNREAD" : "RUNS_LEFT",
      organizationId,
      stage,
      runIds: runIds ?? [],
    });
  try {
    await boundedBy(
      (signal) =>
        stateOnEvent(
          (path) => request.get(path, { timeout: requestLimitMs(limit) }),
          organizationId,
          async (get) => {
            const running = await get(
              "/runs?status=running",
              runSummaryListSchema
            );
            return (runIds = running.map(({ id }) => id));
          },
          (running) => running.length === 0,
          signal
        ),
      { ms: limit.remainingMs(), timers: clock, expired: unended }
    );
  } catch (failure) {
    if (combinedParts(failure).some((f) => f instanceof SharedServerFailure))
      throw failure;
    throw new SharedServerFailure(
      { code: "RUNS_UNREAD", organizationId, stage, runIds: runIds ?? [] },
      { cause: failure }
    );
  }
}

/**
 * 시험 사이에 공용 서버는 비어 있다: 모든 조직이 닫혔고 도는 실행이 없다. 비어 있지 않으면 본문을 시작하지 않고, 비어 있으면 회차의 끝에
 * 열린 조직을 멈추고 다시 비었는지 확인하는 일을 소유자에 맡긴다. 가장 먼저 맡겨야 시험이 맡긴 것이 모두 놓인 뒤에 돈다.
 */
export async function keepServerIdle(
  owner: Pick<TieredOwner, "own" | "step">,
  request: OrganizationRequest,
  clock: Clock = realClock
): Promise<void> {
  const starting: Limit = { remainingMs: () => insideStepMs };
  const left = await owner.step("WEB_SERVER_IDLE", () =>
    busyOrganizations(request, starting)
  );
  if (left.length > 0) {
    // 실행의 끝은 기다리지 않는다: 끝나지 않는 실행 하나가 남은 시험마다 시간을 쓰지 않는다.
    const failures = await attemptEach([
      () =>
        owner.step("WEB_ORGANIZATIONS_STOPPED", () =>
          stopped(request, left, starting)
        ),
    ]);
    throw combinedFailure(
      [
        new SharedServerFailure({
          code: "LEFT_BY_EARLIER_TEST",
          organizations: left,
        }),
        ...failures,
      ],
      "비어 있지 않은 공용 서버에서 시험을 시작하지 않는다"
    );
  }
  owner.own(async (deadline) => {
    const limit = deadline.part(insideStepMs);
    const ending = async () => {
      const busy = await busyOrganizations(request, limit);
      await forEachOrganization(
        busy.filter(({ running }) => running > 0),
        (organization) => runsEnded(request, organization, limit, clock),
        "실행이 모두 끝나지 않았다"
      );
      const organizations = await busyOrganizations(request, limit);
      if (organizations.length > 0)
        throw new SharedServerFailure({
          code: "ORGANIZATIONS_LEFT",
          organizations,
        });
    };
    await deadline.within(ending(), "WEB_RUNS_ENDED");
  }, "confirming that the shared server is idle");
  owner.own(async (deadline) => {
    const limit = deadline.part(insideStepMs);
    const stopping = async () =>
      stopped(request, await busyOrganizations(request, limit), limit);
    await deadline.within(stopping(), "WEB_ORGANIZATIONS_STOPPED");
  }, "stopping the organizations left open");
}
