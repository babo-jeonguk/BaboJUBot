import type {
  RunRequest,
  RunResult,
  RuntimeAdapter,
} from "@babojubot/contracts";
import { type AttemptFolder, startIn } from "./attempt-folder.ts";
import { codexUsage, failed, readTotals, savedTotals } from "./codex-usage.ts";
import type { ContainerLaunch } from "./container.ts";
import { saysLoginProblem } from "./process.ts";
import { record } from "./record.ts";
import { startProcess } from "./start-process.ts";
import { providerUsage } from "./usage.ts";
import { type CallUsers, usersEnded } from "./users-ended.ts";

const execKeys = {
  input: "input_tokens",
  cachedInput: "cached_input_tokens",
  cacheWrite: "cache_write_input_tokens",
  output: "output_tokens",
};

export async function executeExec(
  request: RunRequest,
  control: Parameters<RuntimeAdapter["execute"]>[1],
  launch: {
    provider: string;
    command: readonly [string, ...string[]];
    config: string[];
    home: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    container?: ContainerLaunch;
    attempt?: AttemptFolder;
    users: CallUsers;
  }
): Promise<RunResult> {
  const { command, config, home, cwd, env, container, attempt } = launch;
  let id: string | null = null,
    result = failed(),
    loginProblem = false;
  const before = readTotals(request.previousSession?.tokens, execKeys);
  const args = [
    "exec",
    ...config,
    "--json",
    "--skip-git-repo-check",
    "--dangerously-bypass-approvals-and-sandbox",
    "-c",
    `developer_instructions=${JSON.stringify(request.instructions.map((f) => f.content).join("\n\n"))}`,
  ];
  if (request.model) args.push("--model", request.model);
  if (typeof request.previousSession?.id === "string")
    args.push("resume", request.previousSession.id);
  args.push("-");
  if (control.signal.aborted)
    return { ...failed(), stopReason: "cancelled", error: null };
  const child = startIn(
    attempt,
    () =>
      startProcess({
        record: { home, folders: attempt ? [attempt.recorded] : [] },
        command,
        args,
        cwd,
        env,
        container,
        onFrame: async (raw) => {
          const frame = record(raw);
          if (
            (frame.type === "error" && saysLoginProblem(frame.message)) ||
            (frame.type === "turn.failed" &&
              saysLoginProblem(record(frame.error).message))
          )
            loginProblem = true;
          if (
            frame.type === "thread.started" &&
            typeof frame.thread_id === "string"
          ) {
            id = frame.thread_id;
            await control.emit({
              type: "progress",
              text: "프로바이더가 작업을 시작했습니다.",
            });
          }
          if (frame.type === "turn.completed") {
            const totals = readTotals(frame.usage, execKeys);
            result = {
              stopReason: "completed",
              error: null,
              summary: null,
              nextSession: id
                ? { id, tokens: savedTotals(totals, execKeys) }
                : null,
              usage: providerUsage(launch.provider, codexUsage(totals, before)),
            };
            child.end();
          }
        },
      }),
    (started) => started
  );
  launch.users.add(usersEnded(child));
  // 이어 갈 세션이 없으면 다시 열지 않으므로 이것이 마지막 실행 시도다.
  if (!request.previousSession) launch.users.close();
  const cancel = () => {
    child.interrupt();
    child.end();
  };
  control.signal.addEventListener("abort", cancel, { once: true });
  try {
    if (control.signal.aborted) cancel();
    else {
      child.write({
        identity: request.identity,
        context: request.context,
        wakeReasons: request.wakeReasons,
      });
      child.endInput();
    }
    await child.done;
    // 취소 전에 받은 결과의 사용량은 남긴다.
    if (control.signal.aborted)
      return {
        ...failed(),
        stopReason: "cancelled",
        error: null,
        usage: result.usage,
      };
    if (!id && request.previousSession && !loginProblem) {
      await control.emit({
        type: "progress",
        text: "이전 세션을 이어 갈 수 없어 새 세션으로 시작합니다.",
      });
      return executeExec(
        { ...request, previousSession: null },
        control,
        launch
      );
    }
    return result.stopReason === "failed" && loginProblem
      ? { ...result, errorCode: "login_required" as const }
      : result;
  } finally {
    control.signal.removeEventListener("abort", cancel);
  }
}
