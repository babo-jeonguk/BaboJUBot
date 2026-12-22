import { TestResourceFailure } from "./resource-owner-failure.ts";
import { failureOf } from "./failure-of-support.ts";
import { describe, expect, it, vi } from "vitest";
import {
  ownedSpy,
  withOwner,
  type ResourceOwner,
} from "./resource-owner-support.ts";
import { folderMakeMs } from "./test-cleanup.ts";
import { testFolders } from "./test-folders.ts";
import { entryState } from "./test-support.ts";

const folders = testFolders();

describe("withOwner", () => {
  it("returns what the body returns after releasing what it acquired, latest first, and removing its folder", async () => {
    const ran: string[] = [];
    let folder = "";
    const value = await withOwner(async (owner) => {
      folder = await owner.within(
        owner.make("with-owner-"),
        folderMakeMs,
        "the folder was not made"
      );
      owner.own(async () => {
        ran.push("first");
      });
      owner.own(async () => {
        ran.push("second");
      });
      return "result";
    });
    expect(value).toBe("result");
    expect(ran).toEqual(["second", "first"]);
    expect(entryState(folder)).toBe("absent");
  });

  it("rethrows the body's failure as it is once the cleanup succeeded", async () => {
    const failure = new Error("assertion");
    let cleaned = false;
    const outcome = withOwner(async (owner) => {
      owner.own(async () => {
        cleaned = true;
      });
      throw failure;
    });
    await expect(outcome).rejects.toBe(failure);
    expect(cleaned).toBe(true);
  });

  it("reports the body's failure first and the cleanup failure after it", async () => {
    const failure = new Error("assertion");
    const server = new Error("server did not close");
    const outcome = await withOwner(async (owner) => {
      owner.own(async () => {
        throw server;
      });
      throw failure;
    }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(AggregateError);
    const { errors, cause, message } = outcome as AggregateError;
    expect(errors).toEqual([failure, server]);
    expect(cause).toBe(failure);
    // 오류 목록을 펼치지 않는 출력(node:test의 TAP)에서도 모든 실패가 보인다.
    expect(message).toBe(
      "시험이 실패했고 정리도 실패했다: assertion — 그리고 server did not close"
    );
  });

  it("fails with the cleanup failure when only the cleanup fails, keeping the folder", async () => {
    const server = new Error("server did not close");
    let folder = "";
    const outcome = withOwner(async (owner) => {
      folder = await owner.within(
        owner.make("with-owner-"),
        folderMakeMs,
        "the folder was not made"
      );
      // 놓기가 실패하면 정리는 폴더를 지우지 않는다. 남긴 폴더는 이 시험의 소유자가 지운다.
      folders.adopt(folder);
      owner.own(async () => {
        throw server;
      });
    });
    await expect(outcome).rejects.toBe(server);
    expect(entryState(folder)).toBe("present");
  });

  it("keeps a body failure that is not an Error", async () => {
    const server = new Error("server did not close");
    const outcome = await withOwner(async (owner) => {
      owner.own(async () => {
        throw server;
      });
      throw undefined;
    }).catch((error: unknown) => error);
    expect((outcome as AggregateError).errors).toEqual([undefined, server]);
  });

  it("closes the owner once the body ended, so a late acquisition is refused", async () => {
    let kept: ResourceOwner | undefined;
    await withOwner((owner) => {
      kept = owner;
    });
    expect(() => kept?.make("with-owner-")).toThrow(
      failureOf(TestResourceFailure, { code: "CLOSED" })
    );
  });
});

describe("ownedSpy", () => {
  it("restores the spied method after what was acquired later is released", async () => {
    const target = { greet: () => "real" };
    const seen: string[] = [];
    await withOwner((owner) => {
      ownedSpy(owner, () => vi.spyOn(target, "greet")).mockReturnValue("spied");
      owner.own(async () => {
        seen.push(target.greet());
      });
    });
    expect(seen).toEqual(["spied"]);
    expect(target.greet()).toBe("real");
  });

  it("leaves nothing to restore when making the spy throws", async () => {
    const failure = new Error("cannot spy");
    await expect(
      withOwner((owner) =>
        ownedSpy(owner, () => {
          throw failure;
        })
      )
    ).rejects.toBe(failure);
  });
});
