import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolvedCommand,
  superviseTree,
  stopGraceMs,
  supervisorStopLimitMs,
  TreeStopFailure,
  windowsLaunch,
  type SupervisorCommand,
} from "./supervised.ts";

export { supervisorProtocol } from "./supervised.ts";

export const trialLimitMs = 15_000;
const windows = () => process.platform === "win32";

function buildTarget() {
  const targets: unknown = JSON.parse(
    readFileSync(new URL("../supervisor/targets.json", import.meta.url), "utf8")
  );
  if (typeof targets !== "object" || targets === null) return undefined;
  const target: unknown = Reflect.get(
    targets,
    `${process.platform} ${process.arch}`
  );
  return typeof target === "string" ? target : undefined;
}

function builtFile() {
  const target = buildTarget();
  if (target === undefined) return undefined;
  const name = windows() ? "babojubot-supervisor.exe" : "babojubot-supervisor";
  return fileURLToPath(
    new URL(`../supervisor/target/${target}/release/${name}`, import.meta.url)
  );
}

export type Supervisor =
  { ok: true; file: string } | { ok: false; reason: string };
let supervisor: Supervisor | undefined;

export type SupervisorLaunch =
  | { kind: "launch"; launch: SupervisorCommand }
  | { kind: "unavailable"; reason: string }
  /** Windows에서 프로그램을 찾지 못했다(cross-spawn처럼 ENOENT 시작 실패로 알린다). */
  | { kind: "not-found" };

export function supervisorProblem() {
  if (!supervisor)
    return "the supervisor was not prepared in this process (prepareSupervisor)";
  return supervisor.ok ? undefined : supervisor.reason;
}

export const cleanupAnswerMs = stopGraceMs + supervisorStopLimitMs;

export async function cleanThroughSupervisor({
  lease,
  since,
  recorded,
}: {
  lease?: string;
  since?: string;
  recorded?: { pid: number; start: string };
}) {
  if (windows() && lease !== undefined)
    throw new TreeStopFailure(
      "MARKER_CLEANUP_UNSUPPORTED",
      "Windows has no marker cleanup; the job object ends a run's tree"
    );
  if (!supervisor?.ok)
    throw new TreeStopFailure(
      "SUPERVISOR_UNAVAILABLE",
      `the supervisor cannot clean up: ${supervisorProblem()}`
    );
  const { answered } = superviseTree(
    { file: supervisor.file, args: [], options: {} },
    {
      command: [supervisor.file],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "ignore"],
    },
    lease ?? "",
    { inherited: {}, clean: { since, recorded } }
  );
  await answered(cleanupAnswerMs);
}

export function supervisorLaunch(
  command: readonly [string, ...string[]],
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd: string }
): SupervisorLaunch {
  // Windows에서 찾지 못한 프로그램은 준비와 상관없이 먼저 가려 둔다(cross-spawn과 같은 시작 오류로 알린다).
  const resolved = windows()
    ? resolvedCommand(command[0], [...command.slice(1), ...args], options)
    : undefined;
  if (windows() && !resolved) return { kind: "not-found" };
  if (!supervisor?.ok)
    return { kind: "unavailable", reason: supervisorProblem() ?? "unknown" };
  return {
    kind: "launch",
    launch: resolved
      ? windowsLaunch(
          supervisor.file,
          resolved.application,
          resolved.commandLine
        )
      : { file: supervisor.file, args: [...command, ...args], options: {} },
  };
}

const windowsFolder = () =>
  process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";

async function trial(file: string): Promise<Supervisor> {
  const command = windows()
    ? windowsLaunch(
        file,
        path.join(windowsFolder(), "System32", "cmd.exe"),
        "cmd.exe /d /c exit 7"
      )
    : { file, args: ["/bin/sh", "-c", "exit 7"], options: {} };
  const { tree, abandon } = superviseTree(
    command,
    {
      command: windows() ? ["cmd.exe"] : ["/bin/sh"],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      stdio: ["ignore", "ignore", "ignore"],
    },
    randomUUID(),
    // 시험 프로그램에는 이 프로세스가 물려받은 바깥 표식을 넘기지 않는다. 표식의 모양은 실제 실행이 확인한다.
    { inherited: {} }
  );
  const run = async (): Promise<Supervisor> => {
    const start = await tree.started;
    if (start.kind === "failed") {
      await tree.stop();
      return { ok: false, reason: start.reason };
    }
    const exit = await tree.exited;
    if (exit.code !== 7) {
      await tree.stop();
      return {
        ok: false,
        reason: `the supervisor's trial program ended with ${exit.signal ?? `code ${exit.code}`}, not code 7`,
      };
    }
    await tree.stop({ graceMs: 0 });
    return { ok: true, file };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run().catch((error: unknown) => ({
        ok: false as const,
        reason: `the supervisor's trial did not end as it should: ${error instanceof Error ? error.message : String(error)}`,
      })),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, trialLimitMs);
      }).then(async (): Promise<Supervisor> => {
        const unconfirmed = await abandon().then(
          () => undefined,
          (error: unknown) => error
        );
        return {
          ok: false,
          reason: `the supervisor's trial did not finish within ${trialLimitMs} ms; ${
            unconfirmed === undefined
              ? "the supervisor was ended"
              : `and the supervisor's end could not be confirmed: ${unconfirmed instanceof Error ? unconfirmed.message : String(unconfirmed)}`
          }`,
        };
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function prepareSupervisor(
  options: { file?: string } = {}
): Promise<Supervisor> {
  const file = options.file ?? builtFile();
  try {
    supervisor =
      file === undefined
        ? {
            ok: false,
            reason: `this system (${process.platform} ${process.arch}) has no supervisor build`,
          }
        : !existsSync(file)
          ? {
              ok: false,
              reason: `the supervisor program was not found at ${file}; build it with "pnpm --filter @babojubot/process run build"`,
            }
          : await trial(file);
  } catch (error) {
    supervisor = {
      ok: false,
      reason: `the supervisor could not be prepared: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!supervisor.ok)
    console.warn(
      `[provider] the supervisor is not available, so runs are refused until it is: ${supervisor.reason}`
    );
  return supervisor;
}
