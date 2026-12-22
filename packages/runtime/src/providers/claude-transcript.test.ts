import { closeSync, constants, openSync } from "node:fs";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hasErrorCode } from "@babojubot/contracts";
import { ownedTreeRun } from "@babojubot/process/test-cleanup";
import {
  fileLinks,
  insideFolder,
  realPlace,
  stageTierMs,
} from "@babojubot/process/test-support";
import { ownedSpy, testFolders } from "@babojubot/process/testing";
import { claudeSessionCost, claudeSessionFacts } from "./claude-transcript.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Claude 세션 기록 시험 폴더가 만들어지기까지. */
    CLAUDE_TRANSCRIPT_FOLDER: Record<string, never>;
    /** Claude 세션 기록 시험의 폴더·파일·링크 쓰기. */
    CLAUDE_TRANSCRIPT_WRITE: Record<string, never>;
    /** Claude 세션 기록 시험의 실제 경로 확인과 읽기. */
    CLAUDE_TRANSCRIPT_READ: Record<string, never>;
  }
}

/**
 * 그 시험의 세션 기록 파일(`at`, 실제 경로) 열기가 자리는 그대로인 채 "없음"으로 실패한다(여는 사이 바뀐 장면).
 * `missed`는 시험이 그 기록에서 실제로 실패시켰는지 보려고 남긴다.
 */
let missing: { at: string; missed: string[] } | undefined;
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open: typeof real.open = async (...args) => {
    // 결함은 불린 순간(첫 await 전) 읽는다. 제품은 확인한 폴더 handle을 거친 경로(`/proc/self/fd/<n>/…`)로 열기도 한다(`insideFolder`).
    const file = String(args[0]);
    if (missing && insideFolder(missing.at, file)) {
      missing.missed.push(realPlace(file));
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    }
    return real.open(...args);
  };
  return { ...real, open, default: { ...real, open } };
});
const folders = testFolders({ tier: "process" });
beforeEach(() => {
  folders.restore(() => {
    missing = undefined;
  }, "the missing transcript double reset");
});
const windows = process.platform === "win32";
const session = "3f8a2c1e-0000-4000-8000-000000000001";
const transcript = [
  JSON.stringify({
    type: "assistant",
    sessionId: session,
    timestamp: "2026-11-22T00:00:00.000Z",
    message: { usage: { input_tokens: 10 } },
  }),
  JSON.stringify({
    type: "cost-state",
    sessionId: session,
    totalCostUSD: 0.5,
    modelUsage: {},
  }),
].join("\n");
/** 두 함수는 같은 길로 기록을 찾고 열므로 같은 경우를 함께 본다. */
const readers = [
  ["claudeSessionFacts", claudeSessionFacts],
  ["claudeSessionCost", claudeSessionCost],
] as const;

describe.each(readers)(
  "%s reading a session transcript in a folder an isolated agent can write",
  (_name, readTranscript) => {
    it("reads a transcript in the organization's own folders", async () => {
      const home = await folders.within(
        folders.make("babojubot-transcript-"),
        "CLAUDE_TRANSCRIPT_FOLDER"
      );
      const projects = path.join(home, "config", "projects", "project");
      await folders.step("CLAUDE_TRANSCRIPT_WRITE", async () => {
        await mkdir(projects, { recursive: true });
        await writeFile(path.join(projects, `${session}.jsonl`), transcript);
      });
      expect(
        await folders.step("CLAUDE_TRANSCRIPT_READ", () =>
          readTranscript(home, session)
        )
      ).toBeDefined();
    });

    // 에이전트가 쓸 수 있는 폴더라 기록 자리가 폴더나 링크로 바뀔 수 있고, 그것은 "기록 없음"이 아니라 확인하지 못한 것이다.
    // 사용량 사실 읽기라 건너뛰되 그 까닭을 남기고, 실제로 없는 기록만 말없이 넘긴다.
    it("skips a folder in place of the transcript, saying it is not a regular file", async () => {
      const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
      const home = await folders.within(
        folders.make("babojubot-transcript-"),
        "CLAUDE_TRANSCRIPT_FOLDER"
      );
      const projects = path.join(home, "config", "projects", "project");
      await folders.step("CLAUDE_TRANSCRIPT_WRITE", () =>
        mkdir(path.join(projects, `${session}.jsonl`), { recursive: true })
      );
      warned.mockClear().mockImplementation(() => {});
      expect(
        await folders.step("CLAUDE_TRANSCRIPT_READ", () =>
          readTranscript(home, session)
        )
      ).toBeUndefined();
      expect(warned.mock.calls.map(([line]) => String(line))).toEqual([
        "[provider] a Claude session transcript is not a regular file",
      ]);
    });

    // 파일 링크를 만들 권한이 없는 Windows에서는 이유와 함께 건너뛰고, CI는 `fileLinks`를 필수로 정한다.
    it.skipIf(!fileLinks())(
      "skips a link in place of the transcript, saying it is not a regular file",
      async () => {
        const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
        const home = await folders.within(
          folders.make("babojubot-transcript-"),
          "CLAUDE_TRANSCRIPT_FOLDER"
        );
        const projects = path.join(home, "config", "projects", "project");
        const elsewhere = path.join(home, "elsewhere.jsonl");
        await folders.step("CLAUDE_TRANSCRIPT_WRITE", async () => {
          await mkdir(projects, { recursive: true });
          await writeFile(elsewhere, transcript);
          await symlink(elsewhere, path.join(projects, `${session}.jsonl`));
        });
        warned.mockClear().mockImplementation(() => {});
        expect(
          await folders.step("CLAUDE_TRANSCRIPT_READ", () =>
            readTranscript(home, session)
          )
        ).toBeUndefined();
        expect(warned.mock.calls.map(([line]) => String(line))).toEqual([
          "[provider] a Claude session transcript is not a regular file",
        ]);
      }
    );

    it("says nothing when the transcript is simply missing", async () => {
      const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
      const home = await folders.within(
        folders.make("babojubot-transcript-"),
        "CLAUDE_TRANSCRIPT_FOLDER"
      );
      await folders.step("CLAUDE_TRANSCRIPT_WRITE", () =>
        mkdir(path.join(home, "config", "projects", "project"), {
          recursive: true,
        })
      );
      warned.mockClear().mockImplementation(() => {});
      expect(
        await folders.step("CLAUDE_TRANSCRIPT_READ", () =>
          readTranscript(home, session)
        )
      ).toBeUndefined();
      expect(warned).not.toHaveBeenCalled();
    });

    it("skips a transcript that changed while it was opened, saying so", async () => {
      const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
      const made = await folders.within(
        folders.make("babojubot-transcript-"),
        "CLAUDE_TRANSCRIPT_FOLDER"
      );
      const home = await folders.step("CLAUDE_TRANSCRIPT_READ", () =>
        realpath(made)
      );
      const projects = path.join(home, "config", "projects", "project");
      const file = path.join(projects, `${session}.jsonl`);
      await folders.step("CLAUDE_TRANSCRIPT_WRITE", async () => {
        await mkdir(projects, { recursive: true });
        await writeFile(file, transcript);
      });
      warned.mockClear().mockImplementation(() => {});
      const failing = { at: file, missed: [] as string[] };
      missing = failing;
      expect(
        await folders.step("CLAUDE_TRANSCRIPT_READ", () =>
          readTranscript(home, session)
        )
      ).toBeUndefined();
      expect(failing.missed).toEqual([file]);
      expect(warned.mock.calls.map(([line]) => String(line))).toEqual([
        "[provider] a Claude session transcript changed while it was opened",
      ]);
    });

    // 가는 길의 폴더 자리에 둔 링크는 모든 시스템에서 본다. Windows의 폴더 링크(junction)는 권한 없이 만들 수 있고, 다른
    // 시스템은 `"junction"`을 무시하고 폴더를 가리키는 링크를 만든다(Node `fs.symlink`). junction의 대상은 절대 경로여야 한다.
    it("does not follow a link in place of a folder on the way to the transcript", async () => {
      const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
      const home = await folders.within(
        folders.make("babojubot-transcript-"),
        "CLAUDE_TRANSCRIPT_FOLDER"
      );
      const elsewhere = path.join(home, "elsewhere");
      await folders.step("CLAUDE_TRANSCRIPT_WRITE", async () => {
        await mkdir(path.join(elsewhere, "projects", "project"), {
          recursive: true,
        });
        await writeFile(
          path.join(elsewhere, "projects", "project", `${session}.jsonl`),
          transcript
        );
        await symlink(elsewhere, path.join(home, "config"), "junction");
      });
      warned.mockClear().mockImplementation(() => {});
      expect(
        await folders.step("CLAUDE_TRANSCRIPT_READ", () =>
          readTranscript(home, session)
        )
      ).toBeUndefined();
      expect(warned.mock.calls.map(([line]) => String(line))).toEqual([
        "[provider] a Claude session transcript folder could not be checked (link)",
      ]);
    });

    // Windows에는 FIFO가 없다. FIFO 경우는 POSIX에서 본다.

    it.skipIf(windows)(
      "answers nothing for a FIFO in place of the transcript without waiting for a writer",
      async () => {
        const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
        const home = await folders.within(
          folders.make("babojubot-transcript-"),
          "CLAUDE_TRANSCRIPT_FOLDER"
        );
        const projects = path.join(home, "config", "projects", "project");
        await folders.step("CLAUDE_TRANSCRIPT_WRITE", () =>
          mkdir(projects, { recursive: true })
        );
        const fifo = path.join(projects, `${session}.jsonl`);
        const made = await ownedTreeRun(
          folders,
          {
            command: ["mkfifo"],
            args: [fifo],
            cwd: process.cwd(),
            env: process.env,
            limitMs: stageTierMs.step,
          },
          "the mkfifo command"
        );
        expect(made).toEqual({
          code: 0,
          signal: null,
          stdout: "",
          stderr: "",
        });
        warned.mockClear().mockImplementation(() => {});
        // 읽기는 그 일 자체를 정리에 등록한 뒤 시작한다. 열기가 멈춰 있으면 정리의 첫 단계가 쓰는 쪽으로 한 번 열어 풀어 주고(읽는
        // 쪽이 없으면, 이미 끝났으면 ENXIO), 그 읽기가 끝나기를 확인한 뒤에만 폴더를 지운다.
        folders.atClose(() => {
          try {
            closeSync(
              openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)
            );
          } catch (error) {
            if (!hasErrorCode("ENXIO")(error)) throw error;
          }
        });
        expect(
          await folders.step(
            "CLAUDE_TRANSCRIPT_READ",
            // 두 읽기 함수의 결과 형이 달라 시작의 결과를 하나의 Promise로 적는다(획득은 Promise를 돌려주는 시작만 받는다).
            (): Promise<unknown> => readTranscript(home, session)
          )
        ).toBeUndefined();
        expect(warned.mock.calls.map(([line]) => String(line))).toEqual([
          "[provider] a Claude session transcript is not a regular file",
        ]);
      }
    );
  }
);
