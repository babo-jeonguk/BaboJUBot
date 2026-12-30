import { separateCleanup } from "@babojubot/process/separate-cleanup";
import {
  type Acquiring,
  type TieredOwner,
  reportAfter,
} from "@babojubot/process/test-cleanup";
import { realClock } from "@babojubot/process";
import {
  createDockerEnvironment,
  dockerCommandLimitMs,
  removeContainer,
  runDocker,
  type ContainerSettings,
} from "./container.ts";
import {
  containerRemoveMs,
  orphansRemoveMs,
  dockerCommandEndMs,
  probeEndMs,
} from "./end-limits-support.ts";

/** 지우기가 실패 한계까지 가는 길을 기다리는 보고 시한. */
const containerRemovalReportMs = reportAfter(containerRemoveMs);

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 남은 컨테이너 시험이 컨테이너 지우기의 끝을 기다리는 단계. */
    LEFTOVER_CONTAINER_REMOVE: Record<string, never>;
    /** 남은 컨테이너 시험의 컨테이너가 서기까지. */
    LEFTOVER_CONTAINER_START: Record<string, never>;
    /** 남은 컨테이너 시험이 표시마다 남은 컨테이너를 읽는 단계. */
    LEFTOVER_CONTAINER_LIST: Record<string, never>;
  }
}

type LeftoverContainerDetail =
  | {
      code: "NOT_STARTED";
      container: string;
      exitCode: number | null;
      signal: string | null;
      stderr: string;
    }
  | {
      code: "NOT_LISTED";
      container: string;
      exitCode: number | null;
      signal: string | null;
      stderr: string;
    }
  | { code: "NOT_REMOVED"; container: string };

type LeftoverContainerCode = LeftoverContainerDetail["code"];

function leftoverMessage(detail: LeftoverContainerDetail) {
  switch (detail.code) {
    case "NOT_STARTED":
      return `the container ${detail.container} did not start`;
    case "NOT_REMOVED":
      return `the container ${detail.container} was still there after removing it`;
    case "NOT_LISTED":
      return `the containers labelled ${detail.container} could not be listed`;
  }
}

export class LeftoverContainerFailure extends Error {
  override readonly name = "LeftoverContainerFailure";
  readonly code: LeftoverContainerCode;
  readonly container: string;
  readonly detail: LeftoverContainerDetail;
  constructor(detail: LeftoverContainerDetail) {
    super(leftoverMessage(detail));
    this.code = detail.code;
    this.container = detail.container;
    this.detail = detail;
  }
}

/** 이미 없으면 지운 것으로 끝난다. */
async function removedByName(settings: ContainerSettings, name: string) {
  if ((await removeContainer(settings, name, realClock)) !== "gone")
    throw new LeftoverContainerFailure({
      code: "NOT_REMOVED",
      container: name,
    });
}

/**
 * 남은 컨테이너 하나를 정한 이름으로 띄운다. 컨테이너마다 따로 정리하는 사슬이라 둘을 함께 띄운 시험의 정리도 하나의 길이로 끝난다.
 * 이 제품 폴더(`settings.owner`)의 것은 제품의 남은 컨테이너 지우기가 놓고, 다른 제품 폴더의 것은 그 이름으로 지운다.
 * 띄우기가 실패해도 그 이름이 남지 않았는지 지워 본다: 만든 응답만 잃었을 수 있다.
 */
export function leftoverContainer(
  folders: TieredOwner,
  settings: ContainerSettings,
  name: string,
  owned: "this folder" | "another folder"
): Acquiring<string> {
  const owner =
    owned === "this folder" ? settings.owner : `${settings.owner}-other`;
  return separateCleanup(folders, `the container ${name}`, () =>
    folders.acquire(
      async (signal: AbortSignal) => {
        const started = await runDocker(
          settings,
          [
            "run",
            "-d",
            "--name",
            name,
            "--network",
            "none",
            "--entrypoint",
            "sleep",
            "--label",
            `babojubot.owner=${owner}`,
            settings.image,
            "300",
          ],
          realClock,
          dockerCommandLimitMs,
          signal
        );
        if (started.code !== 0)
          throw new LeftoverContainerFailure({
            code: "NOT_STARTED",
            container: name,
            exitCode: started.code,
            signal: started.signal ?? null,
            stderr: started.stderr,
          });
        return started.stdout.trim();
      },
      (_id, deadline) =>
        deadline.within(
          owned === "this folder"
            ? createDockerEnvironment(settings, realClock).removeOrphans()
            : removedByName(settings, name),
          "LEFTOVER_CONTAINER_REMOVE"
        ),
      `the container ${name}`,
      {
        cap: dockerCommandEndMs(),
        // 멈춤 신호를 받은 docker 명령은 그 명령의 트리를 끄고 돌아온다.
        cancel: { endMs: probeEndMs },
        releaseCap:
          owned === "this folder"
            ? orphansRemoveMs(1)
            : containerRemovalReportMs,
        judgementCap: containerRemovalReportMs,
        failedStart: (_failure, deadline) =>
          deadline.within(
            removedByName(settings, name),
            "LEFTOVER_CONTAINER_REMOVE"
          ),
      }
    )
  );
}

/** 그 주인 표식(`owner`)이 붙은 컨테이너의 목록. 목록을 읽지 못하면 비었다고 하지 않는다. */
export const leftoverList = (
  folders: TieredOwner,
  settings: ContainerSettings,
  owner: string
) =>
  separateCleanup(folders, `the containers labelled ${owner}`, async () => {
    const result = await folders.step(
      "LEFTOVER_CONTAINER_LIST",
      (signal) =>
        runDocker(
          settings,
          ["ps", "-aq", "--filter", `label=babojubot.owner=${owner}`],
          realClock,
          dockerCommandLimitMs,
          signal
        ),
      { cap: dockerCommandEndMs(), cancel: { endMs: probeEndMs } }
    );
    if (result.code !== 0)
      throw new LeftoverContainerFailure({
        code: "NOT_LISTED",
        container: owner,
        exitCode: result.code,
        signal: result.signal ?? null,
        stderr: result.stderr,
      });
    return result.stdout.trim();
  });

/**
 * 남은 컨테이너 지우기 장면: 이 제품 폴더의 것과 다른 제품 폴더의 것을 함께 띄운다. 이 제품 폴더의 것을 놓는 길(`removeOurs`)이
 * 시험 대상이고, 그 뒤의 목록 확인도 따로 정리하는 사슬에서 돈다: 사슬 뒤에 얻은 공용 자원은 모든 사슬 뒤에 놓여 차례가 어긋난다.
 */
export async function leftoverContainers(
  folders: TieredOwner,
  settings: ContainerSettings
) {
  const named = (side: string) =>
    `babojubot-leftover-${crypto.randomUUID()}-${side}`;
  const ours = leftoverContainer(
    folders,
    settings,
    named("ours"),
    "this folder"
  );
  await folders.within(ours, "LEFTOVER_CONTAINER_START");
  const theirs = await folders.within(
    leftoverContainer(folders, settings, named("theirs"), "another folder"),
    "LEFTOVER_CONTAINER_START"
  );
  return {
    theirs,
    removeOurs: () => folders.end(ours),
    ours: () => leftoverList(folders, settings, settings.owner),
    others: () => leftoverList(folders, settings, `${settings.owner}-other`),
  };
}
