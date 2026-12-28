import { spawn } from "node:child_process";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath, pathToFileURL } from "node:url";
import { testFolders } from "@babojubot/process/testing";
import { runnerTestMs, stageTierMs } from "@babojubot/process/test-support";
import { expect, it } from "vitest";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 설정을 읽는 Node 프로세스가 값을 내고 끝나기까지. */
    WEB_CONFIG_READ: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** Playwright를 읽는 설정이라 vitest 안이 아니라 새 Node 프로세스에서 읽고 `pick`이 고른 값을 받는다. */
async function readConfig(file: string, pick: string): Promise<unknown> {
  const config = fileURLToPath(new URL(`../${file}`, import.meta.url));
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { default: config } = await import(${JSON.stringify(pathToFileURL(config).href)});
         console.log(JSON.stringify((${pick})(config)));`,
      ],
      { cwd: path.dirname(config), stdio: ["ignore", "pipe", "pipe"] }
    )
  );
  const ended = Promise.all([
    owner.wait(owner.observe(child, "close"), "WEB_CONFIG_READ", {
      cap: stageTierMs.boot,
    }),
    text(child.stdout),
    text(child.stderr),
  ]);
  const [[code], stdout, stderr] = await ended;
  expect(code, stderr).toBe(0);
  return JSON.parse(stdout);
}

// Playwright의 webServer는 Windows에서 서버를 taskkill /F로 끝내 정리할 기회를 주지 않아, 공용 API 서버는 globalSetup이 띄우고 정리까지 기다린다.
it("leaves the API server to the global setup and only the web preview to webServer", async () => {
  expect(
    await readConfig(
      "playwright.config.ts",
      `(config) => ({
        globalSetup: config.globalSetup,
        servers: config.webServer.map(({ command, timeout }) => ({ command, timeout })),
      })`
    )
  ).toEqual({
    globalSetup: "./e2e/global-setup.ts",
    servers: [
      {
        command: expect.stringMatching(
          /^node (\S+\/vite\.js) build && node \1 preview /
        ),
        timeout: stageTierMs.boot,
      },
    ],
  });
});

it.each(["playwright.config.ts", "playwright.bench.config.ts"])(
  "bounds what a test waits for outside its owner by the tiers in %s",
  async (file) => {
    expect(
      await readConfig(
        file,
        `({ timeout, expect, use, metadata }) => ({
          timeout, expect, metadata,
          action: use.actionTimeout, navigation: use.navigationTimeout,
        })`
      )
    ).toEqual({
      timeout: runnerTestMs("process"),
      expect: { timeout: stageTierMs.step },
      action: stageTierMs.step,
      navigation: stageTierMs.step,
      metadata: {
        testSuite: {
          name: "e2e",
          tier: "process",
          owner: { test: true, suite: true },
        },
      },
    });
  }
);
