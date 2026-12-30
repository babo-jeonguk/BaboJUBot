import { expect, it } from "vitest";
import { removeFolder } from "./remove-folder.ts";

// 오류는 삭제 함수를 바꿔 끼워 만든다.

const failure = (code: string) =>
  Object.assign(new Error(`${code}: injected`), { code });
/** 앞의 오류들을 차례로 내고, 그 뒤로는 성공하는 삭제. */
function failing(...codes: string[]) {
  let calls = 0;
  return {
    calls: () => calls,
    rm: async () => {
      const code = codes[calls++];
      if (code) throw failure(code);
    },
  };
}
/** 건 타이머를 곧바로 돌리고 그 길이를 적는 시계. */
function instantClock() {
  const waits: number[] = [];
  return {
    waits,
    setTimeout: (run: () => void, ms: number) => {
      waits.push(ms);
      queueMicrotask(run);
    },
    clearTimeout: () => {},
  };
}

it("removes the folder after two busy failures", async () => {
  const rm = failing("EBUSY", "EBUSY");
  await removeFolder("root", { rm: rm.rm, clock: instantClock() });
  expect(rm.calls()).toBe(3);
});

it("fails with the original error once the retries run out", async () => {
  const busy = failure("EBUSY");
  let calls = 0;
  const clock = instantClock();
  await expect(
    removeFolder("root", {
      rm: async () => {
        calls++;
        throw busy;
      },
      clock,
    })
  ).rejects.toBe(busy);
  // 처음 한 번과 다시 시도 세 번. 기다림은 Node `fs.rm`처럼 시도마다 100ms씩 늘어난다.
  expect(calls).toBe(4);
  expect(clock.waits).toEqual([100, 200, 300]);
});

it("retries as many times as asked, waiting longer each time, for a slow volume", async () => {
  const busy = failure("ENOTEMPTY");
  const clock = instantClock();
  await expect(
    removeFolder("root", {
      retries: 5,
      retryDelayMs: 200,
      rm: async () => {
        throw busy;
      },
      clock,
    })
  ).rejects.toBe(busy);
  expect(clock.waits).toEqual([200, 400, 600, 800, 1000]);
});

it("fails at once on an error that waiting does not fix", async () => {
  const rm = failing("EACCES");
  await expect(
    removeFolder("root", { rm: rm.rm, clock: instantClock() })
  ).rejects.toMatchObject({ code: "EACCES" });
  expect(rm.calls()).toBe(1);
});

it("counts a folder that is already gone as removed", async () => {
  const rm = failing("ENOENT");
  await removeFolder("root", { rm: rm.rm, clock: instantClock() });
  expect(rm.calls()).toBe(1);
});

it.each(["EPERM", "ENOTEMPTY", "EMFILE", "ENFILE"])(
  "retries %s like a busy folder",
  async (code) => {
    const rm = failing(code);
    await removeFolder("root", { rm: rm.rm, clock: instantClock() });
    expect(rm.calls()).toBe(2);
  }
);
