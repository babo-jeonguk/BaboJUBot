import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import {
  eventuallyMs,
  ownedStep,
  serveTest,
  serverTestMs,
  workspaceFolderMs,
} from "./support.ts";

// 빌드한 화면(SPA)을 API 밖의 경로에 낸다. 설치 경로에 점으로 시작하는 폴더(`~/.local`, git worktree의 `.worktrees`)가
// 있어도 화면 주소가 index.html을 받아야 한다.

/** 이 파일의 시험 자원(DB·작업 폴더·서버) 소유자. 시험마다 정리한다. */
const owner = testFolders();

it(
  "serves the built dashboard for screen paths even when it is installed under a dot folder",
  async () => {
    const root = await owner.within(
      owner.make("babojubot-web-dist-"),
      workspaceFolderMs,
      "the web dist folder was not made"
    );
    const webDistDir = path.join(root, ".hidden", "dist");
    await mkdir(webDistDir, { recursive: true });
    await writeFile(path.join(webDistDir, "index.html"), "<!doctype html>앱");
    const t = await serveTest(owner, { webDistDir });
    const page = (screen: string) =>
      ownedStep(
        owner,
        `GET ${screen}`,
        async () => {
          const res = await fetch(`${t.baseUrl}${screen}`);
          return { status: res.status, text: await res.text() };
        },
        eventuallyMs
      );

    for (const screen of ["/", "/orgs/abc/dashboard"]) {
      const res = await page(screen);
      expect(res.status, screen).toBe(200);
      expect(res.text, screen).toBe("<!doctype html>앱");
    }
    // API 경로는 화면이 아니라 JSON 404다.
    const api = await t.request("GET", "/api/nothing");
    expect(api.status).toBe(404);
  },
  serverTestMs(3) + workspaceFolderMs
);
