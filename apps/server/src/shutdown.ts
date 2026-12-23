import { attemptEach } from "@babojubot/contracts";

/** 서버는 시작 중에 멈추라고 했으면 없다. */
export type Started = {
  server?: { close(): Promise<void>; progress?(): string };
  handle: { close(): Promise<void>; progress?(): string };
};

/** 실패를 알린 단계: 시작, 또는 닫던 자원. */
export type FailedStep =
  { stage: "start" } | { stage: "close"; resource: "server" | "database" };

/** 진입점이 남기는 그 단계의 진단 머리말. */
export function failedStepText(step: FailedStep): string {
  switch (step.stage) {
    case "start":
      return "[server] start failed";
    case "close":
      return `[server] closing the ${step.resource} failed`;
  }
}

/** 하나가 실패해도 나머지를 닫는다. 시작이 실패했으면 열린 자원은 시작 쪽이 이미 닫았으므로 그 실패만 알린다. */
export async function closeStarted(
  startup: Promise<Started>,
  report: (step: FailedStep, error: unknown) => void,
  onStep: (where: () => string) => void = () => {}
): Promise<boolean> {
  const took: string[] = [];
  let current: string | undefined;
  let since = Date.now();
  const step = (name: string, detail: () => string | undefined) => {
    const now = Date.now();
    if (current) took.push(`${current} ${seconds(now - since)}`);
    current = name;
    since = now;
    onStep(() => {
      const shown = detail();
      return `${name}${shown ? ` (${shown})` : ""} for ${seconds(Date.now() - since)}${took.length ? `, after ${took.join(", ")}` : ""}`;
    });
  };
  step("the start", () => undefined);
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
      step("the server", () => server.progress?.());
      await close("server", server);
    },
    async () => {
      step("the database", () => handle.progress?.());
      await close("database", handle);
    },
  ]);
  return failures.length === 0;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
