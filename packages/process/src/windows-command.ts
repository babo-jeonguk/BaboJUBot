// cross-spawn 7.0.6(MIT)의 `lib/parse.js`가 Windows에서 하는 일을 옮겼다. 결과가 같은지는 runtime의
// `process-windows.test.ts`가 그 `spawn`과 나란히 견준다.
import { closeSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { orIfProbeFailed } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import which from "which";

export type WindowsCommand = { application: string; commandLine: string };
type Place = { env: NodeJS.ProcessEnv; cwd: string };

/** 확장자를 보지 않고 그 이름의 파일만 찾게 하는 PATHEXT. */
const exactName = ";";

/**
 * `which`는 이 프로세스의 현재 폴더를 먼저 보는데 볼 곳은 자식의 폴더다. 그래서 볼 폴더를 여기서 정하고 온 길로 묻는다.
 * 온 길에는 폴더의 점이 섞여 `which`가 "확장자를 적은 명령"으로 볼 수 있어, 빈 확장자가 든 PATHEXT는 그 차례대로 하나씩 묻는다.
 */
function lookups(command: string): string[] {
  const asked = process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM";
  const extensions = asked.split(";");
  if (!extensions.includes("")) return [asked];
  const inOrder =
    command.includes(".") && extensions[0] !== ""
      ? ["", ...extensions]
      : extensions;
  return inOrder.map((extension) => extension || exactName);
}

/** 자식의 PATH. 이름의 대소문자가 다른 것이 여럿이면 마지막 것이고, 비었으면 이 프로세스의 것이다. */
function searchPath(env: NodeJS.ProcessEnv): string[] {
  const name = Object.keys(env).findLast((key) => key.toUpperCase() === "PATH");
  const value = (name !== undefined && env[name]) || process.env.PATH || "";
  return value.split(";").map((part) => part.replace(/^"(.*)"$/, "$1"));
}

function findProgram(command: string, { env, cwd }: Place): string | undefined {
  const candidates = /[\\/]/.test(command)
    ? [path.resolve(cwd, command) + (/[\\/]$/.test(command) ? path.sep : "")]
    : [cwd, ...searchPath(env)].map((folder) =>
        path.join(path.resolve(cwd, folder), command)
      );
  // 확장자를 붙여 어디에도 없을 때만 적은 이름 그대로 다시 본다.
  for (const pathExts of [lookups(command), [exactName]])
    for (const candidate of candidates)
      for (const pathExt of pathExts) {
        const found = which.sync(candidate, { pathExt, nothrow: true });
        if (found !== null) return found;
      }
  return undefined;
}

/** `#!` 줄이 부르는 프로그램. 읽지 못한 파일은 `#!`가 없는 것과 같이 그대로 띄운다. */
function interpreterOf(file: string): string | undefined {
  const start = orIfProbeFailed(
    () => readStart(file),
    "",
    (cause) =>
      diagnostic(
        "warn",
        "process.program-start-unread",
        "the start of a program could not be read; it is launched as if it named no interpreter",
        { cause }
      )
  );
  const [, line] = /^#!(.*)/.exec(start) ?? [];
  if (line === undefined) return undefined;
  const [program = "", argument] = line.replace(/^ /, "").split(" ");
  const name = program.slice(program.lastIndexOf("/") + 1);
  if (name === "env") return argument;
  return argument ? `${name} ${argument}` : name;
}

function readStart(file: string): string {
  const buffer = Buffer.alloc(150);
  const handle = openSync(file, "r");
  try {
    return buffer.toString("utf8", 0, readSync(handle, buffer));
  } finally {
    closeSync(handle);
  }
}

const metaCharacters = /([()\][%!^"`<>&|;, *?])/g;
const escapeForShell = (text: string) => text.replace(metaCharacters, "^$1");

/** cmd.exe가 한 번 푼 뒤에도 프로그램이 받는 인수가 그대로이게 한다(https://qntm.org/cmd). */
function shellArgument(argument: string, twice: boolean): string {
  const quoted = `"${argument
    .replace(/(?=(\\+?)?)\1"/g, '$1$1\\"')
    .replace(/(?=(\\+?)?)\1$/, "$1$1")}"`;
  const once = escapeForShell(quoted);
  return twice ? escapeForShell(once) : once;
}

/** Windows 명령줄 한 인수를 MSVCRT 규칙으로 감싼다. Node.js(libuv)가 인수를 넘길 때와 같은 결과로 풀린다. */
function quoteArgument(argument: string): string {
  if (argument === "") return '""';
  if (!/[ \t"]/.test(argument)) return argument;
  if (!/["\\]/.test(argument)) return `"${argument}"`;
  let quoted = '"',
    slashes = 0;
  for (const char of argument) {
    if (char === "\\") {
      slashes++;
      continue;
    }
    quoted += "\\".repeat(char === '"' ? slashes * 2 + 1 : slashes) + char;
    slashes = 0;
  }
  return quoted + "\\".repeat(slashes * 2) + '"';
}

/** 실제로 띄울 프로그램과 그 명령줄. 찾지 못하면 `undefined`다. `.exe`·`.com` 말고는 cmd.exe를 거친다. */
export function windowsCommand(
  command: string,
  args: readonly string[],
  place: Place
): WindowsCommand | undefined {
  const file = findProgram(command, place);
  if (file === undefined) return undefined;
  const interpreter = interpreterOf(file);
  const program = interpreter
    ? {
        name: interpreter,
        args: [file, ...args],
        file: findProgram(interpreter, place),
      }
    : { name: command, args, file };
  if (program.file !== undefined && /\.(?:com|exe)$/i.test(program.file))
    return {
      application: program.file,
      commandLine: [program.name, ...program.args].map(quoteArgument).join(" "),
    };
  // npm의 `.bin` 시작 파일은 받은 인수를 cmd.exe에 한 번 더 넘긴다.
  const twice = /node_modules[\\/].bin[\\/][^\\/]+\.cmd$/i.test(
    program.file ?? ""
  );
  const shellLine = [
    escapeForShell(path.normalize(program.name)),
    ...program.args.map((argument) => shellArgument(argument, twice)),
  ].join(" ");
  const shell = process.env.comspec || "cmd.exe";
  const application = findProgram(shell, place);
  return application === undefined
    ? undefined
    : { application, commandLine: `${shell} /d /s /c "${shellLine}"` };
}
