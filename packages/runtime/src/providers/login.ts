import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import spawn from "cross-spawn";
import type { ProviderConnection } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { RuntimeFailure } from "./runtime-failure.ts";

export class LoginInputCancelled extends Error {
  override readonly name = "LoginInputCancelled";
  readonly code = "LOGIN_INPUT_CANCELLED";
}

/** raw mode를 바꿀 수 있는 터미널이면 그 길을 준다. */
function rawModeOf(input: Readable) {
  if (!("isTTY" in input) || input.isTTY !== true) return undefined;
  if (!("setRawMode" in input)) return undefined;
  const { setRawMode } = input;
  if (typeof setRawMode !== "function") return undefined;
  return {
    was: "isRaw" in input && input.isRaw === true,
    set(mode: boolean) {
      Reflect.apply(setRawMode, input, [mode]);
    },
  };
}

/**
 * 프롬프트를 쓰기 전에 raw mode로 바꿔야 프롬프트가 보이는 순간 붙여 넣은 토큰도 echo되지 않는다.
 * readline에 출력 스트림을 주지 않는 것도 echo할 곳을 없애려는 것이다.
 */
async function readHiddenLine(
  input: Readable,
  output: Writable,
  prompt: string
): Promise<string> {
  const rawMode = rawModeOf(input);
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let rl: Interface | undefined;

    const cleanup = () => {
      rl?.off("line", onLine);
      rl?.off("close", onClose);
      rl?.off("SIGINT", onSigint);
      rl?.off("error", onError);
      input.off("error", onError);
      rl?.close();
      rawMode?.set(rawMode.was);
      output.write("\n");
    };

    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };

    const onLine = (line: string) => finish(() => resolve(line.trim()));
    const onClose = () => finish(() => resolve(""));
    const onSigint = () =>
      finish(() =>
        reject(new LoginInputCancelled("Token input was cancelled"))
      );
    const onError = (error: Error) => finish(() => reject(error));

    try {
      rawMode?.set(true);
      rl = rawMode
        ? createInterface({ input, terminal: true, historySize: 0 })
        : createInterface({ input, terminal: false });
      rl.on("line", onLine);
      rl.on("close", onClose);
      rl.on("SIGINT", onSigint);
      rl.on("error", onError);
      input.once("error", onError);
      output.write(prompt);
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

export async function runLogin(
  connection: Pick<ProviderConnection, "id" | "login">,
  {
    input = process.stdin,
    output = process.stdout,
    stdio = "inherit",
  }: {
    input?: Readable;
    output?: Writable;
    stdio?: "inherit" | "ignore";
  } = {}
) {
  const { login } = connection;
  if (!login)
    throw new RuntimeFailure(
      "CONNECTION_HAS_NO_LOGIN",
      `${connection.id} has no login`
    );
  const home = String(login.env.HOME);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(
      login.command[0],
      [...login.command.slice(1), ...login.args],
      { env: login.env, cwd: home, stdio }
    );
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (code !== 0)
    diagnostic(
      "warn",
      "login.program-exited",
      "the login program did not end with 0",
      { fields: { exitCode: code } }
    );
  if (!login.tokenFile) return;
  const token = await readHiddenLine(
    input,
    output,
    "Paste the token shown above (hidden, empty to skip): "
  );
  if (!token) return;
  await mkdir(path.dirname(login.tokenFile), { recursive: true, mode: 0o700 });
  await writeFile(login.tokenFile, token + "\n", { mode: 0o600 });
  await chmod(login.tokenFile, 0o600);
}
