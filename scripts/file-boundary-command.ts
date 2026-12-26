import { parseArgs } from "node:util";
import { attemptEach } from "@babojubot/contracts";
import type { LaunchedTree, StartFailure, TreeExit } from "@babojubot/process";

/** 볼륨 하나를 도는 server 파일 시험 명령의 pnpm 인수. `file-boundary-run.mjs`가 띄우고 CI 시한 판정이 그 스위트를 읽는다. */
export const volumeTestArgs = [
  "--filter",
  "@babojubot/server",
  "exec",
  "vitest",
  "run",
  "--config",
  "vitest.files.config.ts",
] as const;

/** 볼륨 하나를 도는 실행의 인수(`file-boundary-run.mjs`의 argv). `expect`는 준비한 설정이고, 시험이 관찰한 동작과 다르면 실패한다. */
export type VolumeRun = {
  volume: string;
  fileSystem: string;
  dir: string;
  expect: { caseSensitive?: boolean; normalizationInsensitive?: boolean };
};

export const volumeRunUsage =
  "usage: --volume <name> --fs <type> --dir <folder> [--case sensitive|insensitive] [--nfd sensitive|insensitive]";

const setting = /^(?:sensitive|insensitive)$/;

/**
 * 실행기와 CI 시한 판정이 함께 쓰는 볼륨 인수 읽기. 모르는 옵션, 옵션 모양의 값, `--이름=값` 꼴, 되풀이, 빠진 필수, 모양이 다른 값은
 * 거절하고 그 까닭을 `refused`로 돌려준다.
 */
export function volumeRun(
  argv: readonly string[]
): VolumeRun | { refused: string } {
  const parsed = parsedVolumeArgs(argv);
  if ("refused" in parsed) return parsed;
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (token.inlineValue) return { refused: `write --${token.name} <value>` };
    if (seen.has(token.name))
      return { refused: `--${token.name} is given twice` };
    seen.add(token.name);
  }
  const { volume, fs, dir, case: caseSetting, nfd } = parsed.values;
  if (volume === undefined || fs === undefined || dir === undefined)
    return { refused: "--volume, --fs and --dir are required" };
  const shapes: [string, string | undefined, RegExp][] = [
    ["volume", volume, /^[\w.-]+$/],
    ["fs", fs, /./],
    ["dir", dir, /./],
    ["case", caseSetting, setting],
    ["nfd", nfd, setting],
  ];
  for (const [name, value, shape] of shapes)
    if (value !== undefined && !shape.test(value))
      return { refused: `--${name} ${JSON.stringify(value)} is not allowed` };
  return {
    volume,
    fileSystem: fs,
    dir,
    expect: {
      ...(caseSetting === undefined
        ? {}
        : { caseSensitive: caseSetting === "sensitive" }),
      ...(nfd === undefined
        ? {}
        : { normalizationInsensitive: nfd === "insensitive" }),
    },
  };
}

const stringOption = { type: "string" } as const;

/** `parseArgs`(strict)로 나눈 볼륨 인수. 모르는 옵션·옵션 모양의 값·위치 인수는 그 까닭으로 거절한다. */
function parsedVolumeArgs(argv: readonly string[]) {
  try {
    return parseArgs({
      args: [...argv],
      options: {
        volume: stringOption,
        fs: stringOption,
        dir: stringOption,
        case: stringOption,
        nfd: stringOption,
      },
      strict: true,
      allowPositionals: false,
      tokens: true,
    });
  } catch (error) {
    if (!(error instanceof TypeError && parseArgsRefusal(error))) throw error;
    return { refused: error.message };
  }
}

const parseArgsRefusal = (error: TypeError) =>
  "code" in error &&
  typeof error.code === "string" &&
  error.code.startsWith("ERR_PARSE_ARGS_");

/** 볼륨 시험 나무가 시작하지 못함. `failure`가 어느 단계에서 왜 못 띄웠는지 가린다. */
export class VolumeNotStarted extends Error {
  override readonly name = "VolumeNotStarted";
  readonly failure: StartFailure;
  constructor(reason: string, failure: StartFailure, cause: unknown) {
    super(reason, { cause });
    this.failure = failure;
  }
}

/** 볼륨 실행 하나의 끝. `failures`는 받은 실패 그대로다(cause·묶인 실패를 잃지 않게). */
export type VolumeRunEnd = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  failures: unknown[];
};

/**
 * 시작·끝 결과를 먼저 받고, 남은 자손 끄기는 어느 길에서나 부른다. 끄기의 실패는 앞 결과를 덮지 않고 함께 적는다.
 * 성공은 `failures`가 비고 `exitCode`가 0일 때뿐이다. 신호로 끝났으면 `exitCode`가 null이라 성공이 아니다.
 */
export async function volumeRunEnd(
  tree: Pick<LaunchedTree, "started" | "exited" | "stop">
): Promise<VolumeRunEnd> {
  let exit: TreeExit = { code: null, signal: null };
  const failures = await attemptEach([
    async () => {
      const start = await tree.started;
      exit = await tree.exited;
      if (start.kind !== "running")
        throw new VolumeNotStarted(start.reason, start.failure, start.error);
    },
    () => tree.stop(),
  ]);
  return { exitCode: exit.code, signal: exit.signal, failures };
}

/** 끝난 실행의 보고서를 옮긴다(`keep`). 옮기기의 실패는 실행의 실패를 덮지 않고 그 뒤에 더한다. */
export async function keptReport(
  end: VolumeRunEnd,
  keep: () => void
): Promise<VolumeRunEnd> {
  const failures = await attemptEach([keep]);
  return { ...end, failures: [...end.failures, ...failures] };
}
