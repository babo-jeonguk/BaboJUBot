import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { entryState } from "./entry-state-support.ts";
import { fileLinks, unreadableByMode } from "./test-support.ts";
import { testFolders } from "./test-folders.ts";
import { needs } from "./vitest-needs-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 항목 상태 시험의 폴더를 만드는 단계. */
    ENTRY_STATE_FOLDER: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });
const readsDenied = await unreadableByMode();

const folder = () =>
  owner.within(owner.make("entry-state-"), "ENTRY_STATE_FOLDER");

it("tells a present entry from one that is not there", async () => {
  const root = await folder();
  const file = path.join(root, "file");
  writeFileSync(file, "");
  expect([entryState(root), entryState(file)]).toEqual(["present", "present"]);
  expect(entryState(path.join(root, "missing"))).toBe("absent");
});

it(
  "counts a link whose target is gone as present",
  needs(fileLinks()),
  async () => {
    const root = await folder();
    const link = path.join(root, "link");
    symlinkSync(path.join(root, "gone"), link);
    expect(entryState(link)).toBe("present");
  }
);

it(
  "throws the lookup failure instead of calling an unreadable entry absent",
  needs(readsDenied),
  async () => {
    const root = await folder();
    const closed = path.join(root, "closed");
    mkdirSync(closed);
    writeFileSync(path.join(closed, "inside"), "");
    owner.own(async () => {
      chmodSync(closed, 0o700);
    }, "restoring the folder permission");
    chmodSync(closed, 0o000);
    expect(() => entryState(path.join(closed, "inside"))).toThrow(
      expect.objectContaining({ code: "EACCES" })
    );
  }
);
