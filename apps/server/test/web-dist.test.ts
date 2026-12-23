import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { stageTierMs } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { serveTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 빌드한 화면을 담을 시험 폴더를 만들기까지. */
    WEB_DIST_FOLDER: Record<string, never>;
    /** 빌드한 화면의 파일을 폴더에 쓰기까지. */
    WEB_DIST_SETUP: Record<string, never>;
    /** 화면 경로 하나의 응답을 다 읽기까지. */
    WEB_DIST_PAGE: Record<string, never>;
  }
}

// 빌드한 화면(SPA)을 API 밖의 경로에 낸다. 설치 경로에 점으로 시작하는 폴더(`~/.local`, git worktree의 `.worktrees`)가
// 있어도 화면 주소가 index.html을 받아야 한다.

const owner = testFolders({ tier: "process" });

it("serves the built dashboard for screen paths even when it is installed under a dot folder", async () => {
  const root = await owner.within(
    owner.make("babojubot-web-dist-"),
    "WEB_DIST_FOLDER"
  );
  const webDistDir = path.join(root, ".hidden", "dist");
  await owner.step("WEB_DIST_SETUP", async () => {
    await mkdir(webDistDir, { recursive: true });
    await writeFile(path.join(webDistDir, "index.html"), "<!doctype html>앱");
  });
  const t = await serveTest(owner, { webDistDir });
  const page = (screen: string) =>
    owner.step(
      "WEB_DIST_PAGE",
      async (signal) => {
        const res = await fetch(`${t.baseUrl}${screen}`, { signal });
        return { status: res.status, text: await res.text() };
      },
      { cancel: { endMs: stageTierMs.step } }
    );

  for (const screen of ["/", "/orgs/abc/dashboard"]) {
    const res = await page(screen);
    expect(res.status, screen).toBe(200);
    expect(res.text, screen).toBe("<!doctype html>앱");
  }
  const api = await t.request("GET", "/api/nothing");
  expect(api).toMatchObject({
    status: 404,
    body: { error: { code: "not_found" } },
  });
});
