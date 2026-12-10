import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ProviderConnection } from "@babojubot/contracts";
import {
  awaitedLater,
  childCommandMs,
  folderMakeMs,
  ownedTreeRun,
  ownedTreeRunMs,
  ownedTreeRunOwner,
} from "@babojubot/process/test-cleanup";
import { testFolders } from "@babojubot/process/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createClaudeProvider as unownedClaudeProvider } from "./claude.ts";
import { runLogin } from "./login.ts";
import {
  commandFailure,
  probeEnvironment,
} from "@babojubot/process/test-support";
import { runnerMs, waitMs, claudeCallLimits } from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

const folders = testFolders();
const providers = providerOwnership(folders);
const createClaudeProvider = providers.owning(
  unownedClaudeProvider,
  claudeCallLimits
);

async function tempDir() {
  const dir = await folders.within(
    folders.make("babojubot-login-"),
    folderMakeMs,
    "the login folder was not made"
  );
  return dir;
}

it(
  "runs the login with the connection's environment and saves a pasted token privately",
  async () => {
    const dataDir = await tempDir();
    const seen = path.join(dataDir, "seen-home");
    const provider = createClaudeProvider({
      dataDir,
      command: [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.HOME)`,
      ],
    });
    const input = new PassThrough();
    const { output, text } = recordedOutput(false);
    // 로그인 실행에는 제품 상한이 없다(가짜 로그인 프로그램은 곧 끝난다)
    // 정리는 입력을 먼저 끝낸다: 본문이 붙여 넣기 전에 실패해도 토큰을 기다리는 로그인이 빈 입력으로 돌아온다.
    folders.atClose(() => input.destroy());
    const done = awaitedLater(
      folders.acquire(
        () => runLogin(provider, { input, output, stdio: "ignore" }),
        "ends by itself",
        "the login program",
        { startMs: waitMs }
      )
    );
    await typeAfterPrompt(input, text, ["pasted-token\n"]);
    input.end();
    await folders.within(done, waitMs, "the login program did not end");
    const home = path.join(dataDir, "providers/claude");
    expect(await readFile(seen, "utf8")).toBe(home);
    const token = path.join(home, "setup-token");
    expect((await readFile(token, "utf8")).trim()).toBe("pasted-token");
    if (process.platform !== "win32")
      expect((await stat(token)).mode & 0o777).toBe(0o600);
  },
  runnerMs([folderMakeMs, waitMs])
);

// 터미널 echo는 입력 쪽 드라이버가 하므로 출력 스트림만 봐서는 보이지 않는다.
// 그래서 입력이 raw mode로 바뀌었다가 원래대로 돌아오는지와 출력에 토큰이 없는지를 함께 본다.

function stubConnection(dir: string): Pick<ProviderConnection, "id" | "login"> {
  return {
    id: "stub-login",
    login: {
      command: [process.execPath, "-e", ""],
      args: [],
      env: { ...process.env, HOME: path.join(dir, "home") },
      tokenFile: path.join(dir, "home", "token"),
    },
  };
}

function fakeTerminalInput() {
  const modes: boolean[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(mode: boolean) {
      modes.push(mode);
      input.isRaw = mode;
      return input;
    },
  });
  return { input, modes };
}

/** 프롬프트가 보이면 바로 붙여 넣을 수 있으므로, 프롬프트를 쓰는 순간 입력이 이미 raw였는지를 남긴다. */
function recordedOutput(isTTY: boolean, input?: { isRaw: boolean }) {
  const output = Object.assign(new PassThrough(), { isTTY, columns: 80 });
  let text = "";
  let rawAtPrompt: boolean | undefined;
  const write = output.write.bind(output) as (chunk: unknown) => boolean;
  output.write = ((chunk: unknown) => {
    const piece = String(chunk);
    if (piece.includes("empty to skip")) rawAtPrompt = input?.isRaw;
    text += piece;
    return write(chunk);
  }) as typeof output.write;
  return { output, text: () => text, rawAtPrompt: () => rawAtPrompt };
}

/** 프롬프트 전 입력은 실제 터미널에서도 echo되므로 계약 밖이다. */
async function typeAfterPrompt(
  input: PassThrough,
  text: () => string,
  chunks: Array<string | Error>
) {
  await vi.waitUntil(() => text().includes("empty to skip"), {
    timeout: 5_000,
    interval: 10,
  });
  // 조각마다 입력을 읽는 쪽이 받은 뒤에 다음 조각을 보낸다. 읽기 전에 입력이 끊기면 받지 못한 조각이 버려진다.
  for (const chunk of chunks) {
    if (chunk instanceof Error) {
      input.destroy(chunk);
      continue;
    }
    const read = once(input, "data");
    input.write(chunk);
    await read;
  }
}

it.each([
  ["terminal output", true],
  ["redirected output", false],
])(
  "hides a pasted token on a terminal input with %s and restores the terminal",
  async (_name, outputIsTTY) => {
    const dir = await tempDir();
    const connection = stubConnection(dir);
    const { input, modes } = fakeTerminalInput();
    const { output, text, rawAtPrompt } = recordedOutput(outputIsTTY, input);
    // 정리는 입력을 먼저 끝낸다: 본문이 붙여 넣기 전에 실패해도 토큰을 기다리는 로그인이 빈 입력으로 돌아온다.
    folders.atClose(() => input.destroy());
    const done = awaitedLater(
      folders.acquire(
        () => runLogin(connection, { input, output, stdio: "ignore" }),
        "ends by itself",
        "the login program",
        { startMs: waitMs }
      )
    );
    await typeAfterPrompt(input, text, ["  synthetic-", "token-123  \r"]);
    await folders.within(done, waitMs, "the login program did not end");
    expect(text()).toContain("Paste the token");
    expect(rawAtPrompt()).toBe(true);
    expect(text()).not.toContain("synthetic");
    expect(modes[0]).toBe(true);
    expect(modes.at(-1)).toBe(false);
    expect(input.isRaw).toBe(false);
    const tokenFile = connection.login!.tokenFile!;
    expect(await readFile(tokenFile, "utf8")).toBe("synthetic-token-123\n");
    if (process.platform !== "win32")
      expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
  },
  runnerMs([folderMakeMs, waitMs])
);

it(
  "skips on an empty terminal line and restores the terminal",
  async () => {
    const dir = await tempDir();
    const connection = stubConnection(dir);
    const { input, modes } = fakeTerminalInput();
    const { output, text } = recordedOutput(true);
    // 정리는 입력을 먼저 끝낸다: 본문이 붙여 넣기 전에 실패해도 토큰을 기다리는 로그인이 빈 입력으로 돌아온다.
    folders.atClose(() => input.destroy());
    const done = awaitedLater(
      folders.acquire(
        () => runLogin(connection, { input, output, stdio: "ignore" }),
        "ends by itself",
        "the login program",
        { startMs: waitMs }
      )
    );
    await typeAfterPrompt(input, text, ["\r"]);
    await folders.within(done, waitMs, "the login program did not end");
    expect(modes).toContain(true);
    expect(input.isRaw).toBe(false);
    await expect(stat(connection.login!.tokenFile!)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
  runnerMs([folderMakeMs, waitMs])
);

it(
  "cancels on Ctrl-C without saving and restores the terminal",
  async () => {
    const dir = await tempDir();
    const connection = stubConnection(dir);
    const { input, modes } = fakeTerminalInput();
    const { output, text } = recordedOutput(true);
    // 정리는 입력을 먼저 끝낸다: 본문이 붙여 넣기 전에 실패해도 토큰을 기다리는 로그인이 빈 입력으로 돌아온다.
    folders.atClose(() => input.destroy());
    const done = awaitedLater(
      folders.acquire(
        () => runLogin(connection, { input, output, stdio: "ignore" }),
        "ends by itself",
        "the login program",
        { startMs: waitMs }
      )
    );
    await typeAfterPrompt(input, text, ["partial-secret", "\x03"]);
    expect(
      await folders.rejection(done, waitMs, "the login program was not refused")
    ).toMatchObject({ name: "AbortError" });
    expect(text()).not.toContain("partial-secret");
    expect(modes).toContain(true);
    expect(input.isRaw).toBe(false);
    await expect(stat(connection.login!.tokenFile!)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
  runnerMs([folderMakeMs, waitMs])
);

it(
  "restores the terminal when the input fails",
  async () => {
    const dir = await tempDir();
    const connection = stubConnection(dir);
    const { input, modes } = fakeTerminalInput();
    const { output, text } = recordedOutput(true);
    // 정리는 입력을 먼저 끝낸다: 본문이 붙여 넣기 전에 실패해도 토큰을 기다리는 로그인이 빈 입력으로 돌아온다.
    folders.atClose(() => input.destroy());
    const done = awaitedLater(
      folders.acquire(
        () => runLogin(connection, { input, output, stdio: "ignore" }),
        "ends by itself",
        "the login program",
        { startMs: waitMs }
      )
    );
    await typeAfterPrompt(input, text, [
      "partial-secret",
      new Error("input broke"),
    ]);
    expect(
      await folders.rejection(done, waitMs, "the login program was not refused")
    ).toMatchObject({ message: "input broke" });
    expect(modes).toContain(true);
    expect(input.isRaw).toBe(false);
    await expect(stat(connection.login!.tokenFile!)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
  runnerMs([folderMakeMs, waitMs])
);

it(
  "leaves a terminal that was already in raw mode in raw mode",
  async () => {
    const dir = await tempDir();
    const connection = stubConnection(dir);
    const { input, modes } = fakeTerminalInput();
    input.isRaw = true;
    const { output, text } = recordedOutput(true);
    // 정리는 입력을 먼저 끝낸다: 본문이 붙여 넣기 전에 실패해도 토큰을 기다리는 로그인이 빈 입력으로 돌아온다.
    folders.atClose(() => input.destroy());
    const done = awaitedLater(
      folders.acquire(
        () => runLogin(connection, { input, output, stdio: "ignore" }),
        "ends by itself",
        "the login program",
        { startMs: waitMs }
      )
    );
    await typeAfterPrompt(input, text, ["synthetic-token\r"]);
    await folders.within(done, waitMs, "the login program did not end");
    expect(modes.at(-1)).toBe(true);
    expect(input.isRaw).toBe(true);
  },
  runnerMs([folderMakeMs, waitMs])
);

// POSIX에서 python3 pty로 실제 터미널을 만들어 커널 line discipline의 echo까지 본다.
// Windows ConPTY는 범위 밖이며 위의 크로스플랫폼 검사가 같은 계약을 본다.

const fixture = fileURLToPath(
  new URL("../../test-fixtures/login-pty.mjs", import.meta.url)
);
// CI(Linux·macOS)는 BABOJUBOT_REQUIRE_PYTHON_PTY=1로 이 검사를 필수로 정한다. 그때 python pty가 없으면 원인과 함께 실패한다.
const python = probeEnvironment({
  variable: "BABOJUBOT_REQUIRE_PYTHON_PTY",
  what: "python pty 실제 터미널",
  ...(process.platform === "win32" && {
    unsupported: "Windows에는 POSIX pty가 없다(ConPTY는 범위 밖)",
  }),
  probe: () => {
    const failures: string[] = [];
    for (const name of ["python3", "python"]) {
      const missing = commandFailure(
        name,
        ["-c", "import pty"],
        childCommandMs
      );
      if (missing === undefined) return { value: name };
      failures.push(missing);
    }
    return { missing: failures.join(" / ") };
  },
});

const driver = String.raw`
import json, os, pty, select, sys, time
argv, sends, marker_seconds = json.loads(sys.argv[1]), json.loads(sys.argv[2]), float(sys.argv[3])
pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)
out = b""
# 표식 하나를 기다리는 상한(시험의 ptyMarkerMs). 읽을 것이 올 때까지 막히지 않게 남은 시간만큼만 기다린다.
def read_until(marker):
    global out
    end = time.time() + marker_seconds
    while marker.encode() not in out:
        left = end - time.time()
        if left <= 0 or not select.select([fd], [], [], left)[0]:
            return
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            return
        if not chunk:
            return
        out += chunk
# 프롬프트를 본 즉시 보낸다. 사람·자동화가 프롬프트를 보자마자 붙여 넣는 경우다.
for marker, text in sends:
    read_until(marker)
    os.write(fd, text.encode())
read_until("\0never\0")
_, status = os.waitpid(pid, 0)
print(json.dumps({"transcript": out.decode("utf8", "replace"), "code": os.waitstatus_to_exitcode(status)}))
`;

/** 드라이버가 표식 하나(프롬프트, 프로그램의 끝)를 기다리는 상한이다. */
const ptyMarkerMs = 20_000;
/**
 * 보낼 입력마다 프롬프트를, 마지막에 끝을 표식 하나씩 기다리고 드라이버 자기 몫(`childCommandMs`)을 더한다.
 * 로그인 프로그램과 그 하위 프로그램은 표식을 기다리는 동안 돌고 그 출력이 표식이라 따로 더할 몫이 없다.
 */
const ptyLimitMs = (sends: number) =>
  (sends + 1) * ptyMarkerMs + childCommandMs;
const ptyRunMs = (sends: number) => ownedTreeRunMs(ptyLimitMs(sends));
/** 프롬프트와 echo 끄기 사이에 틈이 있으면 토큰이 대부분(재현 30번 중 27번) 보인다. */
const pasteAttempts = 10;
const pastedSends: Array<[string, string]> = [
  ["empty to skip", "synthetic-pty-token-7f3a\r"],
  ["after: ", "visible-after\r"],
];
const raceSends: Array<[string, string]> = [
  ["empty to skip", "synthetic-race-token-9c1e\r"],
  ["after: ", "visible-after\r"],
];
const cancelSends: Array<[string, string]> = [
  ["empty to skip", "partial-pty-secret"],
  ["empty to skip", "\x03"],
  ["after: ", "visible-after\r"],
];
const ptyFolders = testFolders(
  afterEach,
  ownedTreeRunOwner(
    Math.max(
      ...[pastedSends, raceSends, cancelSends].map((sends) =>
        ptyLimitMs(sends.length)
      )
    )
  )
);
async function ptyDir() {
  return ptyFolders.within(
    ptyFolders.make("babojubot-login-pty-"),
    folderMakeMs,
    "the login PTY folder was not made"
  );
}
async function runInPty(dir: string, sends: Array<[string, string]>) {
  const run = await ownedTreeRun(
    ptyFolders,
    {
      command: [
        python!,
        "-c",
        driver,
        JSON.stringify([
          process.execPath,
          fixture,
          path.join(dir, "home"),
          path.join(dir, "home", "token"),
        ]),
        JSON.stringify(sends),
        String(ptyMarkerMs / 1000),
      ],
      args: [],
      cwd: dir,
      env: process.env,
      limitMs: ptyLimitMs(sends.length),
    },
    "the login PTY run"
  );
  expect(run.code, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as { transcript: string; code: number };
}

it.skipIf(!python)(
  "does not echo a pasted token on a real terminal and echoes again afterwards",
  async () => {
    const dir = await ptyDir();
    const { transcript, code } = await runInPty(dir, pastedSends);
    expect(code, transcript).toBe(0);
    expect(transcript).not.toContain("synthetic-pty-token-7f3a");
    expect(transcript).toContain("raw:false");
    expect(transcript.match(/visible-after/g)?.length, transcript).toBe(2);
    expect(await readFile(path.join(dir, "home", "token"), "utf8")).toBe(
      "synthetic-pty-token-7f3a\n"
    );
  },
  runnerMs([folderMakeMs, ptyRunMs(pastedSends.length)])
);

// 프롬프트와 echo 끄기 사이에 틈이 있으면 바로 붙여 넣은 토큰이 대부분 보이므로, 여러 번 돌려 틈이 없음을 본다.
it.skipIf(!python)(
  "does not echo a token pasted the moment the prompt appears on a real terminal",
  async () => {
    const root = await ptyDir();
    for (let attempt = 0; attempt < pasteAttempts; attempt++) {
      const dir = path.join(root, `attempt-${attempt}`);
      mkdirSync(dir);
      const { transcript, code } = await runInPty(dir, raceSends);
      expect(code, transcript).toBe(0);
      expect(transcript, `attempt ${attempt}`).not.toContain(
        "synthetic-race-token-9c1e"
      );
    }
  },
  runnerMs([
    folderMakeMs,
    ...Array.from({ length: pasteAttempts }, () => ptyRunMs(raceSends.length)),
  ])
);

it.skipIf(!python)(
  "restores echo on a real terminal after Ctrl-C",
  async () => {
    const dir = await ptyDir();
    const { transcript, code } = await runInPty(dir, cancelSends);
    expect(code, transcript).toBe(0);
    expect(transcript).not.toContain("partial-pty-secret");
    expect(transcript).toContain("cancelled:AbortError");
    expect(transcript.match(/visible-after/g)?.length, transcript).toBe(2);
    await expect(stat(path.join(dir, "home", "token"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
  runnerMs([folderMakeMs, ptyRunMs(cancelSends.length)])
);
