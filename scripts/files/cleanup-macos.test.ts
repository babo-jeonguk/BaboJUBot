import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ownedTest } from "@babojubot/process/owned-test";
import { entryState, stageTierMs } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 정리 스크립트 시험의 폴더를 만드는 단계. */
    CLEANUP_MACOS_FOLDER: Record<string, never>;
  }
}

const script = fileURLToPath(new URL("cleanup-macos.sh", import.meta.url));

ownedTest(
  "the macOS cleanup detaches every disk, removes the folder, and fails when one disk stayed attached",
  "process",
  async (owner) => {
    const root = await owner.within(
      owner.make("babojubot-cleanup-macos-"),
      "CLEANUP_MACOS_FOLDER"
    );
    const calls = path.join(root, "calls");
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    // `/dev/stuck`만 떼지 못하는 hdiutil.
    writeFileSync(
      path.join(bin, "hdiutil"),
      `#!/bin/sh\necho "$2" >> "${calls}"\n[ "$2" != /dev/stuck ]\n`
    );
    chmodSync(path.join(bin, "hdiutil"), 0o755);
    const cleaned = (first: string) => {
      const volumes = path.join(root, "file-volumes");
      mkdirSync(volumes);
      writeFileSync(calls, "");
      const { status, error } = spawnSync("bash", [script], {
        encoding: "utf8",
        timeout: stageTierMs.step,
        killSignal: "SIGKILL",
        env: {
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          RUNNER_TEMP: root,
          FILES_APFSX_DEVICE: first,
          FILES_HFS_DEVICE: "/dev/other",
        },
      });
      assert.ifError(error);
      return {
        status,
        detached: readFileSync(calls, "utf8").split("\n").filter(Boolean),
        folder: entryState(volumes),
      };
    };
    assert.deepEqual(
      { stuck: cleaned("/dev/stuck"), clean: cleaned("/dev/first") },
      {
        stuck: {
          status: 1,
          detached: ["/dev/stuck", "/dev/other"],
          folder: "absent",
        },
        clean: {
          status: 0,
          detached: ["/dev/first", "/dev/other"],
          folder: "absent",
        },
      }
    );
  }
);
