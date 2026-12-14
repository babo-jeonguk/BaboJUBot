import { writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { psField } from "./ps.ts";
import { testFolders } from "./test-folders.ts";
import { stageTierMs } from "./test-tiers.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 가짜 ps를 둘 폴더를 만드는 단계. */
    PS_FAKE_FOLDER: Record<string, never>;
    /** 가짜 ps 스크립트를 쓰는 단계. */
    PS_FAKE_WRITE: Record<string, never>;
  }
}

// 끝남을 정하는 가짜 ps를 PATH 앞에 둔다.
const owner = testFolders({ tier: "quick" });
beforeEach(() => {
  owner.own(async () => {
    vi.unstubAllEnvs();
  }, "restoring the environment");
});

async function fakePs(script: string) {
  const folder = await owner.within(
    owner.make("babojubot-fake-ps-"),
    "PS_FAKE_FOLDER"
  );
  await owner.step("PS_FAKE_WRITE", () =>
    writeFile(path.join(folder, "ps"), `#!${process.execPath}\n${script}\n`, {
      mode: 0o755,
    })
  );
  vi.stubEnv("PATH", `${folder}${path.delimiter}${process.env.PATH}`);
}

describe.skipIf(process.platform === "win32")("a ps field query", () => {
  it("reads the field of a running process", () => {
    expect(psField(process.pid, "pid", stageTierMs.step)).toBe(
      String(process.pid)
    );
  });

  it("takes an exit of 1 without output for a process that is gone", async () => {
    await fakePs("process.exit(1);");
    expect(psField(4242, "lstart", stageTierMs.step)).toBeUndefined();
  });

  it.each([
    [
      "exits 1 with an error message",
      `process.stderr.write("ps: illegal option -- o", () => process.exit(1));`,
      /4242.*exit 1.*illegal option/,
    ],
    ["exits with another code", "process.exit(2);", /4242.*exit 2/],
    ["succeeds without output", "process.exit(0);", /4242.*no output/],
  ])("fails with the cause when ps %s", async (_case, script, cause) => {
    await fakePs(script);
    expect(() => psField(4242, "lstart", stageTierMs.step)).toThrow(cause);
  });

  it("fails with the cause when ps cannot be started", () => {
    vi.stubEnv("PATH", "");
    expect(() => psField(4242, "lstart", stageTierMs.step)).toThrow(
      /4242.*ENOENT/
    );
  });
});
