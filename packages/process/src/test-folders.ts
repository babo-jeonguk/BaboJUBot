import type { ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";
import { callAttribution } from "./call-arming-support.ts";
import { removeFolderWithin } from "./test-cleanup.ts";
import {
  settledWithin,
  withinDeadline,
  type Deadline,
} from "./within-support.ts";
import { attemptAll, attemptEach, combinedFailure } from "@babojubot/contracts";

type Hook = (cleanup: () => Promise<void>) => void;

/**
 * 획득한 것을 놓는 방법. 함수는 쓰는 것(프로그램·트리·제품 호출·소켓·서버·DB·handle)을 멈추고 끝을 확인한다. 함수는 소유자가 준
 * 기한(`Deadline`) 하나 안에서 끝나야 하고, 안에서 차례로 기다리는 대기는 저마다 상한을 두지 않고 그 기한을 나눠 쓴다
 * (`deadline.within(대기, 단계)`): 그래야 그 합이 정리의 상한을 넘지 못하고, 시한이 지나면 그때 기다리던 단계가 실패에 남는다.
 * `"remove folder"`는 얻은 값이 폴더 경로(문자열)일 때만 쓸 수 있고(형이 막는다), 정리가 쓰는 것을 모두 놓은 것을 확인한 뒤에만 지운다는 뜻이다. `"ends by itself"`는 놓을 것이 없고 끝나기만
 * 하면 되는 획득(멈춤 신호가 없는 제품 호출 등)이다: 정리는 그 끝을 확인하는 첫 단계에서 기다린다. `{ removeFolders }`는 얻은 값이
 * 담은 폴더들(임시 cluster의 dataDir과 주인 기록 폴더 등)을 `"remove folder"`와 같이 맨 나중에, 모두 확인했을 때만 지운다. 폴더를
 * 함수 놓기로 지우지 않는다: 함수 놓기는 확인하지 못한 것이 있어도 돈다.
 */
export type Release<R> =
  | ((acquired: R, deadline: Deadline) => Promise<unknown>)
  | ([R] extends [string] ? "remove folder" : never)
  | "ends by itself"
  | { removeFolders: (acquired: R) => readonly string[] };

/**
 * 자원 소유자의 획득 입구. 등록이 먼저(동기)이고, 닫혔으면 `start`를 부르지 않고 던진다. `start`가 돌려준 것을 그대로 돌려준다:
 * 동기로 얻는 것(제품이 동기로 받는 트리·프로그램)은 값을, 비동기로 얻는 것은 그 Promise를. 놓기는 얻은 값(이행 값)을 받는다.
 */
export type Acquire = <R>(
  start: () => R,
  release: Release<Awaited<R>>,
  what?: string
) => R;

/**
 * 시험 자원의 소유자. 시험 폴더를 만들고, 시험이 얻는 자원(폴더 안에서 도는 프로그램, 제품 호출, 소켓·서버, 호출 무장이 만든 폴더)을
 * 모두 같은 입구(`acquire(start, release)`)로 받아 정리까지 맡는다. 정리는 hook(기본: 시험마다) 하나 안의 사슬이며, 시험이 성공했든
 * 중간에 실패했든 같은 순서다.
 * 0. 첫 동기 단계에서 자기를 닫고(그 뒤의 `acquire`·`make`·`adopt`·`ownChild`·`own`·`atClose`는 시작하지 않고 던진다) 맡은 호출
 *    무장을 끝낸다(끝난 무장의 늦은 일은 무장을 찾지 못하고, 그 문맥의 획득은 시작하지 않고 던진다).
 * 1. 진행 중인 획득이 끝나기를 시한 안에서 확인한다. 확인하지 못하면 얻은 것으로 확인된 쓰는 것만 놓고, 폴더는 하나도 지우지 않고
 *    실패한다. 시한 뒤에 끝난 획득은 어느 정리도 가져가지 않고 남긴다: 폴더도, 그 뒤에 뜬 서버·프로그램도 남는다(언제 끝날지 모르는
 *    획득을 놓을 정리가 없다. 그 실패는 이미 알렸고 시험 실행은 실패로 끝난다).
 * 2. 얻은 쓰는 것을 늦게 얻은 것부터 놓고, 끝나기를 시한 안에서 기다린다(하나가 실패해도 나머지를 놓는다). 놓기 하나에 기한 하나를
 *    주고(`Deadline`), 놓기 안의 차례 대기는 그 기한을 나눠 쓴다. 시한이 지나면 그때 기다리던 단계를 밝혀 실패한다.
 * 3. 모두 확인했을 때만 폴더를 지운다(`removeFolderWithin`: Windows의 일시적인 잠김만 정해진 횟수 다시 시도. 지운 항목이 잠시 남는
 *    볼륨(SMB 등)은 `retries`·`retryDelayMs`로 늘린다). 끝나지 않은 것이 있으면 폴더는 지우지 않는다. 지우기가 그 탓에 실패해 원인을
 *    가리지 않도록, 그 실패만 알린다.
 * 시험마다 정리하면(hook이 `afterEach`) 닫힌 정리 뒤 다음 시험이 시작할 때(`reopen`, 기본 `beforeEach`) 새로 연다. 다른 hook은 한 번
 * 닫으면 닫힌 채다.
 */
export function testFolders(
  hook: Hook = afterEach,
  // 정리에서 기다리는 시한. 넘으면 그것이 끝나지 않은 채로 시험이 실패한다. `retries`·`retryDelayMs`는 폴더 지우기의 다시 시도다.
  // `removeTimeoutMs`는 폴더 하나를 지우기를 기다리는 시한이다(`removeFolderWithin`, 기본은 정리 단계의 시한).
  {
    stopTimeoutMs = 10_000,
    retries,
    retryDelayMs,
    removeTimeoutMs = stopTimeoutMs,
    reopen = hook === afterEach ? beforeEach : undefined,
  }: {
    stopTimeoutMs?: number;
    retries?: number;
    retryDelayMs?: number;
    removeTimeoutMs?: number;
    // 닫힌 정리 뒤 새 회차를 여는 hook. 정리 hook을 바꿔 끼우는 시험이 다시 열기도 직접 부를 때 넘긴다.
    reopen?: (open: () => void) => void;
  } = {}
) {
  /** 등록한 획득 하나. `outcome`은 획득이 끝난 때 선다(정리가 시한을 넘긴 뒤에 끝난 것은 놓지 않는다). */
  type Entry = {
    acquiring: Promise<unknown>;
    // 획득마다 값의 형이 다르다. 등록할 때 형이 맞춘 놓기를 값의 형을 지우고 담는다(`"remove folder"`는 문자열 값만 받았다).
    release:
      | ((acquired: unknown, deadline: Deadline) => Promise<unknown>)
      | "remove folder"
      | "ends by itself"
      | { removeFolders: (acquired: unknown) => readonly string[] };
    what: string;
    outcome?: { acquired: true; value: unknown } | { acquired: false };
  };
  /** 정리 한 회차가 맡은 것. `closed`는 그 정리가 시작됐다는 표시다. */
  type Round = {
    closed: boolean;
    entries: Entry[];
    armings: (() => void)[];
  };
  const opened = (): Round => ({ closed: false, entries: [], armings: [] });
  let round = opened();
  // 획득의 시작은 그 회차의 문맥에서 돈다. 그 시작이 일으킨 늦은 일(제품이 늦게 띄운 트리 등)은 다음 회차가 열렸어도 자기 회차를 찾아,
  // 닫혔으면 시작하지 않고 던진다. 문맥 밖(시험 본문)은 지금 회차다.
  const rounds = callAttribution<Round>();
  const open = () => {
    const owning = rounds.current() ?? round;
    if (owning.closed)
      throw new Error("the test folders were already cleaned up");
    return owning;
  };
  reopen?.(() => {
    if (round.closed) round = opened();
  });
  /** 획득을 시작 전에 등록한다. 돌려준 `settle`이 시작한 획득(동기 값이나 Promise)을 받는다. */
  const register = <R>(release: Release<R>, what: string) => {
    const owning = open();
    const acquired = Promise.withResolvers<R>();
    const entry: Entry = {
      acquiring: acquired.promise,
      release: release as Entry["release"],
      what,
    };
    acquired.promise.then(
      (value) => {
        entry.outcome = { acquired: true, value };
      },
      () => {
        entry.outcome = { acquired: false };
      }
    );
    owning.entries.push(entry);
    return { acquired, owning };
  };
  const acquire: Acquire = (start, release, what = "a test resource") => {
    const { acquired, owning } = register(release, what);
    let started: ReturnType<typeof start>;
    try {
      started = rounds.run(owning, start);
    } catch (error) {
      acquired.reject(error);
      throw error;
    }
    acquired.resolve(Promise.resolve(started));
    return started;
  };
  hook(async () => {
    const ending = round;
    ending.closed = true;
    // 닫는 순간 부를 끝(호출 무장의 끝, 붙잡은 것 풀기)을 무엇을 기다리기 전에 모두 부른다. 하나가 던져도 나머지를 부르고, 그 실패는
    // 정리의 실패로 알린다(폴더는 남긴다).
    const endFailures = ending.armings.splice(0).flatMap((end) => {
      try {
        end();
        return [];
      } catch (error) {
        return [error];
      }
    });
    const entries = ending.entries.splice(0);
    // 진행 중인 획득의 끝을 상한 안에서 확인한다. 이 때까지 끝난 것만 정리가 가져간다.
    const unconfirmed = await settledWithin(
      entries.map(({ acquiring }) => acquiring),
      stopTimeoutMs,
      "a test resource being acquired did not end"
    ).then(
      () => undefined,
      (error: unknown) => error
    );
    const taken = entries.flatMap((entry) =>
      entry.outcome?.acquired ? [{ ...entry, value: entry.outcome.value }] : []
    );
    // 쓰는 것을 늦게 얻은 것부터 놓는다. 하나가 실패해도 나머지를 놓는다.
    const failures = [
      ...endFailures,
      ...(unconfirmed === undefined ? [] : [unconfirmed]),
      ...(await attemptEach(
        taken
          .flatMap(({ release, value, what }) =>
            typeof release === "function"
              ? [
                  () =>
                    withinDeadline(
                      stopTimeoutMs,
                      `${what} did not stop`,
                      (deadline) => release(value, deadline)
                    ),
                ]
              : []
          )
          .reverse()
      )),
    ];
    // 끝나지 않은 것이 있으면 폴더는 지우지 않고 남긴다.
    if (failures.length) throw combinedFailure(failures, "test cleanup failed");
    // 한 폴더를 지우지 못해도 나머지를 지우고, 지우지 못한 폴더를 모두 알린다.
    await attemptAll(
      taken
        .flatMap(({ release, value, what }) =>
          release === "remove folder"
            ? [{ folder: value, what }]
            : typeof release === "object"
              ? release.removeFolders(value).map((folder) => ({ folder, what }))
              : []
        )
        .map(({ folder, what }) => async () => {
          // 형이 막는 것을 우회한 값은 경로로 바꿔 지우지 않는다.
          if (typeof folder !== "string")
            throw new TypeError(
              `${what} was acquired as ${typeof folder}, not a folder path; it is not removed`
            );
          await removeFolderWithin(folder, {
            retries,
            retryDelayMs,
            removeTimeoutMs,
          });
        })
    );
  });
  return {
    /**
     * 시험 자원 하나를 얻는다: 소유자에 먼저 등록하고 그 뒤에 `start`를 부른다(닫혔으면 부르지 않고 던진다). 정리는 그 획득의 끝을
     * 확인한 뒤 얻었을 때만 `release`로 놓는다. `start`의 결과를 돌려준다.
     */
    acquire,
    /** 새 임시 폴더(`base` 아래, 기본은 이 컴퓨터의 임시 폴더). 정리가 쓰는 것을 모두 놓은 뒤에 지운다. */
    make(prefix: string, base = tmpdir()) {
      return acquire(
        () => mkdtemp(path.join(base, prefix)),
        "remove folder",
        "a test folder being made"
      );
    },
    /** 다른 곳(다른 기준 폴더·realpath)에서 이미 만든 폴더의 지우기를 맡는다. */
    adopt(folder: string) {
      return acquire(() => folder, "remove folder", "an adopted test folder");
    },
    /**
     * 얻는 것이 없는 정리 단계(판정·기록 확인 등). 이미 얻은 자원을 맡기는 데 쓰지 않는다: 자원은 `acquire`로 얻는다. 쓰는 것을 놓는
     * 단계에서 늦게 맡긴 것부터 돈다. 함수 놓기와 같이 기한(`Deadline`) 하나를 받아 안의 차례 대기가 그것을 나눠 쓴다.
     */
    own(
      step: (deadline: Deadline) => Promise<unknown>,
      what = "a test cleanup step"
    ) {
      acquire(
        () => undefined,
        (_, deadline) => step(deadline),
        what
      );
    },
    /**
     * 정리의 첫 동기 단계(닫는 순간, 무엇을 기다리기 전)에 부를 끝. 호출 무장의 끝(`callArming().run`이 넘긴다)과, 정리가 기다리기
     * 전에 풀어야 하는 것(대역이 붙잡은 것 풀기, gate 끄기)에 쓴다. 무장의 문맥에서 얻는 것은 이 소유자의 `acquire`로 온다
     * (`callArming().acquire`).
     */
    atClose(end: () => void) {
      open().armings.push(end);
    },
    /**
     * 시험이 띄우는 프로그램. `launch`는 등록한 뒤에 부르고(닫혔으면 부르지 않고 던진다), 띄운 직후부터 끝을 듣는다. 정리 때 아직
     * 돌면 SIGKILL을 보내고, 종료와 stdio 닫힘(`close`)을 기다린다. 출력을 물려받은 자손이 남으면 `close`가 오지 않으므로, 그런
     * 자손은 시험이 따로 끝낸다.
     */
    ownChild<T extends ChildProcess>(launch: () => T): T {
      const ending: { closed?: Promise<void> } = {};
      return acquire(
        () => {
          const child = launch();
          // 띄운 직후부터 듣는다. 정리 전에 이미 닫혔어도 놓치지 않는다. spawn이 실패하면 close 없이 error만 온다.
          ending.closed = new Promise<void>((resolve) => {
            child.once("close", () => resolve());
            child.once("error", () => {
              if (child.pid === undefined) resolve();
            });
          });
          return child;
        },
        async (child) => {
          if (child.exitCode === null && child.signalCode === null)
            child.kill("SIGKILL");
          await ending.closed;
        },
        "a test program"
      );
    },
  };
}
