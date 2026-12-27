import { describe, expect, it, vi } from "vitest";
import {
  AsyncReadError,
  attemptAll,
  combinedFailure,
  combinedParts,
  continueAfterFailure,
  distinctParts,
  failureCode,
  failureMessage,
  hasErrorCode,
  invariantBroken,
  InvariantBroken,
  isDisconnect,
  orIfMissing,
  orIfProbeFailed,
  orIfUnreadable,
  settled,
  unreachable,
} from "./failure.ts";

const coded = (code: string) =>
  Object.assign(new Error(`${code}: failed`), { code });
const missing = (error: unknown) => hasErrorCode("ENOENT", "ESRCH")(error);

describe("hasErrorCode", () => {
  it("matches only errors whose code is one of the given codes", () => {
    expect(missing(coded("ENOENT"))).toBe(true);
    expect(missing(coded("ESRCH"))).toBe(true);
    expect(missing(coded("EACCES"))).toBe(false);
    expect(missing(new Error("ENOENT"))).toBe(false);
    expect(missing({ code: 2 })).toBe(false);
    expect(missing("ENOENT")).toBe(false);
    expect(missing(undefined)).toBe(false);
  });
});

describe("isDisconnect", () => {
  it("matches only errors left by a peer that closed the connection or pipe", () => {
    for (const code of ["EPIPE", "ECONNRESET", "ECONNABORTED", "EOF"])
      expect(isDisconnect(coded(code))).toBe(true);
    for (const code of ["EACCES", "ETIMEDOUT", "ECONNREFUSED", "EMFILE"])
      expect(isDisconnect(coded(code))).toBe(false);
    expect(isDisconnect(new Error("EPIPE"))).toBe(false);
    expect(isDisconnect(undefined)).toBe(false);
  });
});

describe("orIfMissing", () => {
  it("returns the value read when nothing fails", async () => {
    expect(orIfMissing(() => "text", missing, "")).toBe("text");
    await expect(
      orIfMissing(() => Promise.resolve("text"), missing, "")
    ).resolves.toBe("text");
  });

  it("returns the fallback only for the missing error", async () => {
    expect(
      orIfMissing(
        () => {
          throw coded("ENOENT");
        },
        missing,
        "none"
      )
    ).toBe("none");
    await expect(
      orIfMissing(() => Promise.reject(coded("ESRCH")), missing, "none")
    ).resolves.toBe("none");
  });

  it("throws every other error unchanged", async () => {
    const denied = coded("EACCES");
    expect(() =>
      orIfMissing(
        () => {
          throw denied;
        },
        missing,
        "none"
      )
    ).toThrow(denied);
    await expect(
      orIfMissing(() => Promise.reject(denied), missing, "none")
    ).rejects.toBe(denied);
    // 비동기 함수가 기다리기 전에 던져도 같은 판정을 거친다.
    await expect(
      orIfMissing(
        async () => {
          throw denied;
        },
        missing,
        "none"
      )
    ).rejects.toBe(denied);
  });
});

describe("continueAfterFailure", () => {
  it("returns the result and reports nothing when the work succeeds", async () => {
    const report = vi.fn();
    expect(continueAfterFailure(() => 3, report)).toBe(3);
    await expect(
      continueAfterFailure(() => Promise.resolve(4), report)
    ).resolves.toBe(4);
    expect(report).not.toHaveBeenCalled();
  });

  it("reports the failure and goes on without a value", async () => {
    const report = vi.fn();
    const first = coded("EBUSY");
    const second = coded("EPERM");
    expect(
      continueAfterFailure(() => {
        throw first;
      }, report)
    ).toBeUndefined();
    await expect(
      continueAfterFailure(() => Promise.reject(second), report)
    ).resolves.toBeUndefined();
    expect(report.mock.calls).toEqual([[first], [second]]);
  });

  it("lets a failing report surface instead of hiding it", async () => {
    const broken = new Error("report failed");
    expect(() =>
      continueAfterFailure(
        () => {
          throw coded("EBUSY");
        },
        () => {
          throw broken;
        }
      )
    ).toThrow(broken);
    await expect(
      continueAfterFailure(
        () => Promise.reject(coded("EBUSY")),
        () => {
          throw broken;
        }
      )
    ).rejects.toBe(broken);
  });
});

describe("orIfProbeFailed", () => {
  it("returns what the probe found and reports nothing when it succeeds", async () => {
    const reported: unknown[] = [];
    expect(
      orIfProbeFailed(
        () => 7,
        "unknown",
        (e) => reported.push(e)
      )
    ).toBe(7);
    await expect(
      orIfProbeFailed(
        () => Promise.resolve(8),
        "unknown",
        (e) => reported.push(e)
      )
    ).resolves.toBe(8);
    expect(reported).toEqual([]);
  });

  it("reports why the probe failed and returns the safe result the caller chose", async () => {
    const reported: unknown[] = [];
    const denied = coded("EACCES");
    const refused = coded("ECONNREFUSED");
    const early = coded("ENOTFOUND");
    expect(
      orIfProbeFailed(
        () => {
          throw denied;
        },
        "unknown",
        (e) => reported.push(e)
      )
    ).toBe("unknown");
    await expect(
      orIfProbeFailed(
        () => Promise.reject(refused),
        false,
        (e) => reported.push(e)
      )
    ).resolves.toBe(false);
    // 비동기 확인이 기다리기 전에 던져도 같은 길로 남긴다.
    await expect(
      orIfProbeFailed(
        async () => {
          throw early;
        },
        undefined,
        (e) => reported.push(e)
      )
    ).resolves.toBeUndefined();
    expect(reported).toEqual([denied, refused, early]);
  });

  it("lets a failing report surface instead of hiding it", async () => {
    const broken = new Error("report failed");
    expect(() =>
      orIfProbeFailed(
        () => {
          throw coded("EACCES");
        },
        false,
        () => {
          throw broken;
        }
      )
    ).toThrow(broken);
    await expect(
      orIfProbeFailed(
        () => Promise.reject(coded("EACCES")),
        false,
        () => {
          throw broken;
        }
      )
    ).rejects.toBe(broken);
  });
});

describe("orIfUnreadable", () => {
  it("returns what was read, or the fixed negative result when reading fails", () => {
    expect(
      orIfUnreadable(() => JSON.parse("[1]") as unknown, undefined)
    ).toEqual([1]);
    expect(orIfUnreadable(() => JSON.parse("{") as unknown, undefined)).toBe(
      undefined
    );
    expect(orIfUnreadable(() => new URL("not a url").host, false)).toBe(false);
  });

  it("refuses an asynchronous read instead of hiding its failure", async () => {
    // @ts-expect-error promise를 돌려주는 읽기는 타입 검사에서 거부된다.
    expect(() => orIfUnreadable(() => Promise.resolve(true), false)).toThrow(
      AsyncReadError
    );
    const closed = new Error("closed");
    const rejected = Promise.reject(closed);
    // 타입을 우회해 넘겨도 거절을 부정 결과로 바꾸지 않는다. 거절은 그 promise를 가진 쪽에 그대로 남는다.
    expect(() => orIfUnreadable((): unknown => rejected, false)).toThrow(
      /orIfProbeFailed/
    );
    await expect(rejected).rejects.toBe(closed);
  });
});

describe("settled", () => {
  it("resolves once the promise is fulfilled or rejected, without its value", async () => {
    await expect(settled(Promise.resolve(5))).resolves.toBeUndefined();
    await expect(
      settled(Promise.reject(new Error("failed")))
    ).resolves.toBeUndefined();
  });

  it("waits for the promise before resolving", async () => {
    let finish!: () => void;
    const work = new Promise<void>((resolve) => (finish = resolve));
    let done = false;
    const waiting = settled(work).then(() => (done = true));
    await Promise.all([
      waiting,
      (async () => {
        // 이미 끝난 작업을 기다린 settled가 풀린 것을 신호로 쓴다. 작업을 보지 않고 풀리는 구현이라면 먼저 만든 쪽이 이때 이미 풀렸다.
        await settled(Promise.resolve());
        expect(done).toBe(false);
        finish();
      })(),
    ]);
    expect(done).toBe(true);
  });

  it("keeps the failure for whoever holds the original promise", async () => {
    const failure = new Error("failed");
    const work = Promise.reject(failure);
    // 순서 고리는 앞선 실패를 넘기지 않고, 원래 promise를 가진 쪽은 그 실패를 그대로 받는다.
    const next = settled(work).then(() => "next");
    await expect(next).resolves.toBe("next");
    await expect(work).rejects.toBe(failure);
  });
});

describe("failureCode", () => {
  it("names a failure by its code, then by its kind", () => {
    expect(failureCode(coded("EACCES"))).toBe("EACCES");
    expect(failureCode(new TypeError("secret text"))).toBe("TypeError");
    expect(failureCode(Object.assign(new Error("x"), { code: 7 }))).toBe(
      "Error"
    );
    expect(failureCode("plain")).toBe("unknown");
    expect(failureCode(undefined)).toBe("unknown");
  });
});

describe("failureMessage", () => {
  it("takes an Error's message and the text of any other value", () => {
    expect(failureMessage(new TypeError("broken"))).toBe("broken");
    expect(failureMessage("plain")).toBe("plain");
    expect(failureMessage(undefined)).toBe("undefined");
    expect(failureMessage(7)).toBe("7");
  });
});

describe("combinedParts", () => {
  it("gives back each failure that combinedFailure joined, nested or not, and a single failure as itself", () => {
    const [first, second, third] = ["EBUSY", "EPERM", "EACCES"].map(coded);
    const parts = combinedParts(
      combinedFailure(
        [first, combinedFailure([second, third], "inner")],
        "outer"
      )
    );
    expect(parts).toHaveLength(3);
    [first, second, third].forEach((failure, index) =>
      expect(parts[index]).toBe(failure)
    );
    const [alone] = combinedParts(first);
    expect(alone).toBe(first);
  });
});

describe("distinctParts", () => {
  it("spreads combined failures and keeps each failure once in first-seen order", () => {
    const [a, b, c] = ["EA", "EB", "EC"].map(coded);
    const parts = distinctParts([a, combinedFailure([a, b], "nested"), b, c]);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe(a);
    expect(parts[1]).toBe(b);
    expect(parts[2]).toBe(c);
    expect(distinctParts([])).toEqual([]);
    const first = coded("EBUSY");
    const second = coded("EBUSY");
    const sameMessage = distinctParts([first, second]);
    expect(sameMessage).toHaveLength(2);
    expect(sameMessage[0]).toBe(first);
    expect(sameMessage[1]).toBe(second);
  });
});

describe("attemptAll", () => {
  // 서로 독립인 정리(끄기·닫기·지우기)를 차례로 기다리면 앞 정리가 실패한 곳에서 뒤 정리를 건너뛴다.
  it("does every step though an earlier one fails, and throws the failures together", async () => {
    const done: string[] = [];
    const first = new Error("first failed");
    const third = new Error("third failed");
    const attempt = attemptAll(
      [
        async () => {
          done.push("first");
          throw first;
        },
        () => {
          done.push("second");
        },
        async () => {
          done.push("third");
          throw third;
        },
      ],
      "cleanup failed"
    );
    await expect(attempt).rejects.toMatchObject({
      name: "AggregateError",
      message: "cleanup failed: first failed — 그리고 third failed",
      errors: [first, third],
    });
    expect(done).toEqual(["first", "second", "third"]);
  });

  it("does the steps in order, one after another", async () => {
    const done: string[] = [];
    let releaseFirst!: () => void;
    const attempt = attemptAll(
      [
        () =>
          new Promise<void>((resolve) => {
            releaseFirst = () => {
              done.push("first");
              resolve();
            };
          }),
        () => {
          done.push("second");
        },
      ],
      "cleanup failed"
    );
    await Promise.all([
      attempt,
      (async () => {
        await settled(Promise.resolve());
        expect(done).toEqual([]);
        releaseFirst();
      })(),
    ]);
    expect(done).toEqual(["first", "second"]);
  });

  it("throws a single failure as it is", async () => {
    const only = new Error("only");
    await expect(
      attemptAll([() => Promise.reject(only), () => undefined], "x")
    ).rejects.toBe(only);
  });
});

describe("invariantBroken and unreachable", () => {
  const thrownBy = (work: () => unknown): unknown => {
    try {
      return work();
    } catch (error) {
      return error;
    }
  };
  const read = (state: "known") => {
    switch (state) {
      case "known":
        return "read";
      default:
        return unreachable(state, "an unhandled state");
    }
  };

  // 형이 모르는 값이 밖에서 들어온 상황.
  const outside: "known" = JSON.parse('"from-outside"');

  it("throw one kind of failure that is told apart by its code", () => {
    expect(read("known")).toBe("read");
    for (const thrown of [
      thrownBy(() => invariantBroken("the row changed under the lock")),
      thrownBy(() => read(outside)),
    ]) {
      expect(thrown).toBeInstanceOf(InvariantBroken);
      expect(failureCode(thrown)).toBe("INVARIANT_BROKEN");
    }
  });

  it("leaves the unhandled value out of the text", () => {
    expect(failureMessage(thrownBy(() => read(outside)))).toBe(
      "an unhandled state"
    );
  });
});
