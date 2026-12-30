import { attemptEach } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import type { Clock } from "@babojubot/process";

/** 끄기를 시작한 때부터 프로세스가 끝날 때까지의 시한. 지난 뒤의 내장 Postgres: docs/current-implementation.md#server-shutdown-and-data-directory. */
export const defaultShutdownDeadlineMs = 30_000;

/** 서버는 시작 중에 멈추라고 했으면 없다. */
export type Started = {
  server?: { close(): Promise<void>; progress?(): string };
  handle: { close(): Promise<void>; progress?(): string };
};

/** 실패를 알린 단계: 시작, 또는 닫던 자원. */
export type FailedStep =
  { stage: "start" } | { stage: "close"; resource: "server" | "database" };

export function reportFailedStep(step: FailedStep, error: unknown): void {
  switch (step.stage) {
    case "start":
      diagnostic("error", "server.start-failed", "the start failed", {
        cause: error,
      });
      break;
    case "close":
      diagnostic("error", "server.close-failed", "closing a resource failed", {
        fields: { resource: step.resource },
        cause: error,
      });
      break;
  }
}

type Step = "start" | "server" | "database";
/** 닫는 중에 있는 곳: 지금 단계와 그 자원이 알린 진행, 지금 단계에 머문 시간, 앞 단계마다 걸린 시간. */
export type ClosingPlace = {
  step: Step;
  progress: string | undefined;
  ms: number;
  before: { step: Step; ms: number }[];
};

/** 하나가 실패해도 나머지를 닫는다. 시작이 실패했으면 열린 자원은 시작 쪽이 이미 닫았으므로 그 실패만 알린다. */
export async function closeStarted(
  startup: Promise<Started>,
  clock: Pick<Clock, "now">,
  report: (step: FailedStep, error: unknown) => void,
  onStep: (where: () => ClosingPlace) => void = () => {}
): Promise<boolean> {
  const before: ClosingPlace["before"] = [];
  let current: Step | undefined;
  let since = clock.now();
  const step = (name: Step, progress: () => string | undefined) => {
    const now = clock.now();
    if (current) before.push({ step: current, ms: now - since });
    current = name;
    since = now;
    onStep(() => ({
      step: name,
      progress: progress(),
      ms: clock.now() - since,
      before,
    }));
  };
  step("start", () => undefined);
  let started: Started;
  try {
    started = await startup;
  } catch (error) {
    report({ stage: "start" }, error);
    return false;
  }
  const { server, handle } = started;
  // 실패는 닫기가 끝나는 대로 알린다. 뒤 닫기가 정리 시한을 넘겨 멈춰도 앞 실패는 남는다. 진단에는 원인 코드만 남으므로(main.ts)
  // 어느 자원의 닫기가 실패했는지는 보고한 단계로 가른다.
  const close = async (
    name: "server" | "database",
    resource: { close(): Promise<void> }
  ) => {
    try {
      await resource.close();
    } catch (error) {
      report({ stage: "close", resource: name }, error);
      throw error;
    }
  };
  const failures = await attemptEach([
    async () => {
      if (!server) return;
      step("server", () => server.progress?.());
      await close("server", server);
    },
    async () => {
      step("database", () => handle.progress?.());
      await close("database", handle);
    },
  ]);
  return failures.length === 0;
}
