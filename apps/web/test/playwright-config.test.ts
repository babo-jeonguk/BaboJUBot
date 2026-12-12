import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { runToEnd, runToEndStopMs } from "../e2e/support/playwright-run.ts";

// Playwright의 webServer는 Windows에서 서버를 taskkill /F로 끝내 정리할 기회를 주지 않아, 공용 API 서버는 globalSetup이 띄우고 정리까지 기다린다.
// Playwright를 읽는 Node 프로세스를 새로 띄우므로 다른 패키지 검사와 함께 돌 때를 생각해 읽기 시한(`readMs`)을 넉넉히 둔다.
// 시험 시한은 runToEnd의 최악의 길(읽기 시한 + 끈 뒤 확인 둘)에 시험 정리의 여유(20초)를 더해, 그 길에서 모은 원인이 먼저 보고되게 한다.
const readMs = 50_000;
it(
  "leaves the API server to the global setup and only the web preview to webServer",
  async () => {
    const config = fileURLToPath(
      new URL("../playwright.config.ts", import.meta.url)
    );
    const script = `
    const { default: config } = await import(${JSON.stringify(pathToFileURL(config).href)});
    console.log(JSON.stringify({
      globalSetup: config.globalSetup,
      commands: [config.webServer].flat().map((server) => server.command),
    }));
  `;
    // runToEnd는 끝나지 않은 자식을 끄고 그 끝을 확인한 뒤에야 돌아오므로 따로 정리하지 않는다.
    const { code, stdout, output } = await runToEnd(
      spawn(process.execPath, ["--input-type=module", "-e", script], {
        cwd: path.dirname(config),
        stdio: ["ignore", "pipe", "pipe"],
      }),
      { timeoutMs: readMs, what: "the config reader" }
    );
    expect(code, output).toBe(0);

    const { globalSetup, commands } = JSON.parse(stdout) as {
      globalSetup: string;
      commands: string[];
    };
    expect(globalSetup).toBe("./e2e/global-setup.ts");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatch(/^vite build && vite preview /);
  },
  readMs + 2 * runToEndStopMs + 20_000
);
