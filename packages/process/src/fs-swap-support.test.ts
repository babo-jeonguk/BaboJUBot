import { failureOf } from "./failure-of-support.ts";
import * as fsPromises from "node:fs/promises";
import { open, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { SwapAlreadyArmed, armSwap, swapAfter } from "./fs-swap-support.ts";
import { neverAborted, testFolders } from "./test-folders.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 바꾸기를 무장할 시험 폴더를 만드는 단계. */
    FS_SWAP_FOLDER: Record<string, never>;
    /** 시험 장면의 파일 둘을 쓰는 단계. */
    FS_SWAP_SCENE_WRITE: Record<string, never>;
    /** 파일을 읽는 단계. */
    FS_SWAP_READ: Record<string, never>;
    /** 바꾸기가 실패한 열기를 받는 단계. */
    FS_SWAP_OPEN: Record<string, never>;
    /** 바꾸기 전의 진짜 열기를 기다리는 단계. */
    FS_SWAP_REAL_OPEN: Record<string, never>;
    /** 닫힌 handle의 조회를 받는 단계. */
    FS_SWAP_HANDLE_STAT: Record<string, never>;
    /** 나중에 무장할 파일을 쓰는 단계. */
    FS_SWAP_LATER_WRITE: Record<string, never>;
    /** 붙잡힌 읽기가 무장에 닿기까지. */
    FS_SWAP_HELD_READ: Record<string, never>;
    /** 붙잡힌 읽기가 풀린 뒤 끝나기까지. */
    FS_SWAP_HELD_READ_END: Record<string, never>;
  }
}

// 시험 파일의 vi.mock factory처럼 진짜 모듈을 넘긴다.
const owner = testFolders({ tier: "quick" });

async function scene() {
  const root = await owner.within(
    owner.make("babojubot-fs-swap-"),
    "FS_SWAP_FOLDER"
  );
  const file = path.join(root, "mark.json");
  const replacement = path.join(root, "replacement.json");
  await owner.step("FS_SWAP_SCENE_WRITE", () => writeFile(file, "opened"));
  await owner.step("FS_SWAP_SCENE_WRITE", () =>
    writeFile(replacement, "replaced")
  );
  return { root, file, replacement };
}

// 바꾸는 호출은 handle을 남기지 않는 `readFile`로 본다. 연 handle을 쥔 채 그 경로에 다른 파일을 옮겨 넣는 것은 Windows가 거절한다(EPERM:
// 열린 파일은 지우기 공유 없이 바꿀 수 없다). 그 장면을 쓰는 시험(regular-file 둘, workspace-identity-swap)은 이유와 함께 Windows에서
// 건너뛴다.
it("swaps the armed path right after the first call on it, once", async () => {
  const { file, replacement } = await scene();
  const swapped = { readFile: swapAfter(fsPromises, "readFile") };
  const arming = armSwap(owner, { path: file, replacement });
  // 읽은 것은 바꾸기 전의 파일이고, 경로에는 바꾼 파일이 있다.
  expect(
    await owner.step("FS_SWAP_READ", () => swapped.readFile(file, "utf8"))
  ).toBe("opened");
  expect(arming.used).toBe(true);
  expect(await owner.step("FS_SWAP_READ", () => readFile(file, "utf8"))).toBe(
    "replaced"
  );
  // 두 번째 호출은 바꾸지 않는다(옮길 파일이 이미 없지만 실패하지 않는다).
  expect(
    await owner.step("FS_SWAP_READ", () => swapped.readFile(file, "utf8"))
  ).toBe("replaced");
});

it("leaves a path that is not armed as the real call does", async () => {
  const { file, replacement } = await scene();
  const swapped = { readFile: swapAfter(fsPromises, "readFile") };
  const arming = armSwap(owner, { path: replacement, replacement: file });
  expect(
    await owner.step("FS_SWAP_READ", () => swapped.readFile(file, "utf8"))
  ).toBe("opened");
  expect(arming.used).toBe(false);
  expect(
    await owner.step("FS_SWAP_READ", () => readFile(replacement, "utf8"))
  ).toBe("replaced");
});

it("refuses to arm the same path twice", async () => {
  const { file, replacement } = await scene();
  armSwap(owner, { path: file, replacement });
  expect(() => armSwap(owner, { path: file, replacement })).toThrow(
    failureOf(SwapAlreadyArmed, { path: file })
  );
});

it("closes what open returned and throws the swap's failure when the swap fails", async () => {
  const { root, file } = await scene();
  const handles: fsPromises.FileHandle[] = [];
  const recording = {
    ...fsPromises,
    open: async (...args: Parameters<typeof open>) => {
      // 열기를 시작하기 전에 정리에 맡긴다. 대역이 닫지 못하거나 바꾸기가 뜻밖에 성공해도 시험이 끝날 때, 열기의 끝을 상한 안에서 확인한 뒤 연
      // handle을 닫는다(이미 닫힌 handle의 close는 이행한다. 열기가 실패했으면 닫을 것이 없다).
      const handle = await owner.within(
        owner.acquire(
          () => open(...args),
          (opened) => opened.close(),
          "the handle the swap should close"
        ),
        "FS_SWAP_REAL_OPEN"
      );
      handles.push(handle);
      return handle;
    },
  };
  const swapped = { open: swapAfter(recording, "open") };
  // 옮길 파일이 없어 바꾸기가 ENOENT로 실패한다.
  armSwap(owner, {
    path: file,
    replacement: path.join(root, "missing.json"),
  });
  const refused = await owner.rejection(
    owner.acquire(
      () => swapped.open(file),
      "ends by itself",
      "the open the swap should fail"
    ),
    "FS_SWAP_OPEN"
  );
  expect(refused).toMatchObject({ code: "ENOENT", syscall: "rename" });
  expect(handles).toHaveLength(1);
  // 닫힌 handle의 조회는 EBADF로 거절된다.
  for (const handle of handles) {
    const failed = await owner.rejection(
      owner.acquire(
        () => handle.stat(),
        "ends by itself",
        "the stat of the closed handle"
      ),
      "FS_SWAP_HANDLE_STAT"
    );
    expect(failed).toMatchObject({ code: "EBADF" });
  }
});

// 호출이 도는 사이 그 무장이 끝나고(소유자의 정리) 같은 경로에 새로 무장해도, 그 호출은 불린 순간 찾은 무장만 쓴다. 진짜 `readFile`을
// 붙잡는 의존성을 넘겨 호출 도중의 순간을 만든다(시간 대기·폴링 없이 붙잡기를 시험이 푼다).
it("uses the arming it found when called, even after that arming ended and a new arming began while the call runs", async () => {
  const { root, file, replacement } = await scene();
  const later = path.join(root, "later.json");
  await owner.step("FS_SWAP_LATER_WRITE", () =>
    writeFile(later, "armed later")
  );
  const reached = owner.signal();
  const release = owner.gate();
  const held = {
    rename: fsPromises.rename,
    readFile: async (...args: Parameters<typeof readFile>) => {
      reached.fire();
      await release.wait(neverAborted);
      return readFile(...args);
    },
  };
  const swapped = { readFile: swapAfter(held, "readFile") };
  // 첫 무장의 끝은 시험이 부르는 소유자에 맡긴다(앞 시험의 정리 자리).
  const ending: { end?: () => void } = {};
  const first = armSwap(
    {
      atClose: (end) => {
        ending.end = end;
      },
    },
    { path: file, replacement }
  );
  // 붙잡힌 읽기는 시험이 시작한 일이라 소유자가 얻는다: 본문이 풀기 전에 실패해도 정리가 gate를 연 뒤 그 끝을 확인하고 나서 폴더를 지운다.
  const reading = owner.acquire(
    () => swapped.readFile(file, "utf8"),
    "ends by itself",
    "the held read"
  );
  await owner.wait(reached.arrived, "FS_SWAP_HELD_READ", { unless: reading });
  ending.end?.();
  const second = armSwap(owner, { path: file, replacement: later });
  release.open();
  expect(await owner.within(reading, "FS_SWAP_HELD_READ_END")).toBe("opened");
  expect(first.used).toBe(true);
  expect(second.used).toBe(false);
  expect(await owner.step("FS_SWAP_READ", () => readFile(file, "utf8"))).toBe(
    "replaced"
  );
  expect(await owner.step("FS_SWAP_READ", () => readFile(later, "utf8"))).toBe(
    "armed later"
  );
});

// 바꾸기도 실패하고 연 것의 닫기도 실패하면, 바꾸기의 실패를 첫 원인으로 닫기의 실패를 그 뒤에 함께 던진다(어느 것도 버리지 않는다).
// 진짜 handle의 닫기를 실패시킬 안전한 길이 없어(바탕 번호를 먼저 닫으면 그 번호가 다른 파일에 다시 쓰일 수 있다) 닫기가 실패하는
// handle을 돌려주는 의존성을 넘긴다.
it("throws the swap's failure first and the close failure after it when both fail", async () => {
  const { root, file } = await scene();
  const closeFailure = Object.assign(new Error("close failed"), {
    code: "EIO",
  });
  const opened: unknown[] = [];
  const failing = {
    rename: fsPromises.rename,
    open: async (target: string) => {
      opened.push(target);
      return {
        close: async () => {
          throw closeFailure;
        },
      };
    },
  };
  const swapped = { open: swapAfter(failing, "open") };
  // 옮길 파일이 없어 바꾸기가 ENOENT로 실패한다.
  armSwap(owner, {
    path: file,
    replacement: path.join(root, "missing.json"),
  });
  const failure = await owner.rejection(
    owner.acquire(
      () => swapped.open(file),
      "ends by itself",
      "the open that fails with the swap"
    ),
    "FS_SWAP_OPEN"
  );
  expect(opened).toEqual([file]);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure).toMatchObject({
    errors: [{ code: "ENOENT", syscall: "rename" }, closeFailure],
  });
});
