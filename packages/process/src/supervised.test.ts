import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import {
  ControlMessageMalformed,
  encodeMessage,
  knownProgramsEnded,
  leftReasons,
  MessageReader,
  nextPhase,
  readSupervisorLine,
  readTransitions,
  stepFailures,
  supervisorProtocol,
  SupervisorProtocolDefinitionError,
  TreeStopFailure,
  type Told,
} from "./supervised.ts";

// 실행기의 Rust 시험과 같은 자료(`supervisor/protocol-*.txt`)를 읽어 두 쪽이 같은 인코딩과 전이 표를 지키는지 본다.
const parse = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("#"))
    .map((line) => line.trim().split(/\s+/));
const rows = (file: string) =>
  parse(
    readFileSync(new URL(`../supervisor/${file}`, import.meta.url), "utf8")
  );
const bytes = (hex: string) => Buffer.from(hex === "-" ? "" : hex, "hex");

/** 공용 자료의 줄 종류와 그 줄이 받는 칸 수(종류 이름 뒤). Rust 시험도 같은 모양을 확인한다. */
type Shape = Record<string, (fields: number) => boolean>;
const vectorShape: Shape = {
  ok: (fields) => fields === 2,
  bad: (fields) => fields === 2,
  hello: (fields) => fields === 3,
  "old-hello": (fields) => fields === 1,
  ended: (fields) => fields === 2,
  left: (fields) => fields === 2,
  "left-program": (fields) => fields === 4,
};
const transitionShape: Shape = {
  transition: (fields) => fields === 3,
  accept: (fields) => fields >= 1,
  reject: (fields) => fields >= 1,
};
/** 아래 시험들은 종류별로 줄을 골라 만들어지므로, 한 종류를 지우거나 이름을 틀리면 그 사례의 시험이 실패 없이 사라진다. 그래서 빈 것을 따로 본다. */
const offShape = (rows: string[][], shape: Shape) => ({
  rows: rows
    .filter(
      ([kind, ...fields]) =>
        kind === undefined ||
        !Object.hasOwn(shape, kind) ||
        !shape[kind]!(fields.length)
    )
    .map((row) => row.join(" ")),
  emptyKinds: Object.keys(shape).filter(
    (kind) => !rows.some(([each]) => each === kind)
  ),
});

// 위 모양 확인이 빠진 종류와 모양 밖의 줄을 실제로 짚는지 본다(Rust 시험도 같은 사례를 본다).
it("finds a kind with no rows and rows of an unknown kind or shape", () => {
  expect(
    offShape(
      parse(
        "ok - 303a2c\nhello - - 00\nold-hello 00\nended - 00\nleft X 00\nleft-program group 1 - 00"
      ),
      vectorShape
    )
  ).toEqual({ rows: [], emptyKinds: ["bad"] });
  expect(
    offShape(
      parse(
        "ok - 303a2c\nbad NO_COLON 00\nbda 00\nhello 00\nold-hello 00\nended - 00\nleft X 00\nleft-program group 1 - 00\nhello - - 00"
      ),
      vectorShape
    )
  ).toEqual({ rows: ["bda 00", "hello 00"], emptyKinds: [] });
  expect(
    offShape(
      parse("transition hello hello\naccept hello\nreject"),
      transitionShape
    )
  ).toEqual({ rows: ["transition hello hello", "reject"], emptyKinds: [] });
});

describe("control channel framing", () => {
  const vectors = rows("protocol-vectors.txt");

  it("has cases of every kind, and only rows of a known kind and shape", () => {
    expect(offShape(vectors, vectorShape)).toEqual({
      rows: [],
      emptyKinds: [],
    });
  });

  for (const [, message, encoded] of vectors.filter(
    ([kind]) => kind === "ok"
  )) {
    const text = bytes(message!).toString("utf8");
    it(`frames ${JSON.stringify(text)} and reads it back, whole or a byte at a time`, () => {
      expect(encodeMessage(text)).toEqual(bytes(encoded!));
      expect(new MessageReader().push(bytes(encoded!))).toEqual([text]);
      const reader = new MessageReader();
      const read: string[] = [];
      for (const byte of bytes(encoded!))
        read.push(...reader.push(Buffer.from([byte])));
      expect(read).toEqual([text]);
    });
  }

  for (const [, code, encoded] of vectors.filter(([kind]) => kind === "bad"))
    it(`refuses ${JSON.stringify(bytes(encoded!).toString("latin1"))} with ${code}`, () => {
      expect(() => new MessageReader().push(bytes(encoded!))).toThrow(
        // 벡터의 코드가 틀리면 이 비교가 실패한다.
        failureOf(ControlMessageMalformed, {
          code: code as ControlMessageMalformed["code"],
        })
      );
    });

  // 실행기의 첫 메시지: 시작 시각과 부팅 식별자의 칸은 반드시 있다(값, 그 체제에 없음 `-`, 읽지 못한 까닭 `-:CODE`).
  const told = (cell: string): Told => {
    if (cell === "-") return { kind: "nothing" };
    return cell.startsWith("-:")
      ? { kind: "unread", code: cell.slice(2) }
      : { kind: "value", value: cell };
  };
  for (const [, start, boot, line] of vectors.filter(
    ([kind]) => kind === "hello"
  )) {
    const text = bytes(line!).toString("utf8");
    it(`reads the first message ${JSON.stringify(text)}`, () => {
      expect(readSupervisorLine(text)).toEqual({
        kind: "hello",
        start: told(start!),
        boot: told(boot!),
      });
    });
  }
  for (const [, line] of vectors.filter(([kind]) => kind === "old-hello")) {
    const text = bytes(line!).toString("utf8");
    it(`reads ${JSON.stringify(text)} as another protocol's first message`, () => {
      expect(readSupervisorLine(text)).toEqual({
        kind: "other-protocol",
        protocol: Number(text.split(" ")[1]),
      });
    });
  }
  it.each(["", " 5", " soon -", " 5 not-a-boot", " 5 - more"])(
    "refuses a first message of this protocol that goes on with %j",
    (rest) => {
      expect(
        readSupervisorLine(`babojubot-supervisor ${supervisorProtocol}${rest}`)
      ).toBeUndefined();
    }
  );

  // 끄기의 답 `left`: 이유 코드는 두 쪽이 이 벡터로 맞춘다.
  const leftRows = vectors.filter(([kind]) => kind === "left");
  for (const [, reason, line] of leftRows) {
    const text = bytes(line!).toString("utf8");
    it(`reads the stop's answer ${JSON.stringify(text)}`, () => {
      expect(readSupervisorLine(text)).toMatchObject({
        kind: "left",
        reason,
        detail: text.slice(text.indexOf(": ") + 2),
      });
    });
  }
  it("knows every reason the supervisor writes, and only those", () => {
    expect(new Set(leftRows.map(([, reason]) => reason))).toEqual(
      new Set(leftReasons)
    );
  });
  it("reads how many programs are left, and how many could not be checked", () => {
    expect(readSupervisorLine("left TREE_NOT_ENDED 1 2 3: 3 (x)")).toEqual({
      kind: "left",
      reason: "TREE_NOT_ENDED",
      group: 1,
      outside: 2,
      unchecked: 3,
      detail: "3 (x)",
    });
    expect(readSupervisorLine("left UNCHECKED 2: 2 (x)")).toEqual({
      kind: "left",
      reason: "UNCHECKED",
      unchecked: 2,
      detail: "2 (x)",
    });
  });
  for (const [, place, pid, name, line] of vectors.filter(
    ([kind]) => kind === "left-program"
  )) {
    const text = bytes(line!).toString("utf8");
    it(`reads the program left ${JSON.stringify(text)}`, () => {
      expect(readSupervisorLine(text)).toEqual({
        kind: "left-program",
        place,
        pid: Number(pid),
        ...(name !== "-" && { name: bytes(name!).toString("utf8") }),
      });
    });
  }
  const endedRows = vectors.filter(([kind]) => kind === "ended");
  for (const [, steps, line] of endedRows) {
    const text = bytes(line!).toString("utf8");
    it(`reads the stop's answer ${JSON.stringify(text)}`, () => {
      expect(readSupervisorLine(text)).toEqual({
        kind: "ended",
        ...(steps !== "-" && {
          failed: {
            steps: steps!.split(","),
            detail: text.slice(text.indexOf(": ") + 2),
          },
        }),
      });
    });
  }
  it("knows every failed step the supervisor writes, and only those", () => {
    expect(
      new Set(
        endedRows.flatMap(([, steps]) =>
          steps === "-" ? [] : steps!.split(",")
        )
      )
    ).toEqual(new Set(stepFailures));
  });
  // 모르는 이유·모양의 답은 읽지 않는다: 읽지 못한 메시지는 규약 위반이다.
  it.each([
    "left: 1 (x)",
    "left SOMETHING_NEW: 1 (x)",
    "left UNCHECKED: 1 (x)",
    "left TREE_NOT_ENDED: 1 (x)",
    "left TREE_NOT_ENDED 1 0: 1 (x)",
    "left TREE_NOT_ENDED 1 0 0 0: 1 (x)",
    "left UNCHECKED 1 1: 1 (x)",
    "left UNCOUNTED 1: unknown (x)",
    "left-program group",
    "left-program elsewhere 41",
    "ended SOMETHING_NEW: x",
    "ended LOOK_FAILED,SOMETHING_NEW: x",
    "ended LOOK_FAILED",
    "ended: x",
    "left UNCHECKED 9007199254740993: 1 (x)",
  ])("refuses the stop's answer %j", (line) => {
    expect(readSupervisorLine(line)).toBeUndefined();
  });

  it("reads several messages that arrive together", () => {
    const together = Buffer.concat([
      encodeMessage("env A=a\nstart"),
      encodeMessage("start"),
    ]);
    expect(new MessageReader().push(together)).toEqual([
      "env A=a\nstart",
      "start",
    ]);
  });
});

it("takes the programs known to be a tree's as ended only when those left could not be checked", () => {
  const ended = [undefined, ...leftReasons].filter((leftReason) =>
    knownProgramsEnded(new TreeStopFailure("TREE_LEFT", "left", { leftReason }))
  );
  expect(ended).toEqual(["UNCHECKED"]);
});

describe("the end of a program by a signal", () => {
  // `SIGUNKNOWN`은 실행기가 이름을 모르는 신호(Linux의 SIGPWR 등)에 적는 이름이다.
  it.each(["SIGTERM", "SIGUNKNOWN", "SIGSOMETHING2"])(
    "keeps the name %s as it was reported",
    (signal) => {
      expect(readSupervisorLine(`exit-signal ${signal}`)).toEqual({
        kind: "exit",
        code: null,
        signal,
      });
    }
  );

  it.each(["exit-signal ", "exit-signal TERM", "exit-signal SIG"])(
    "refuses %j",
    (line) => {
      expect(readSupervisorLine(line)).toBeUndefined();
    }
  );
});

describe("the protocol's own table", () => {
  it.each(["transition hello hello", "transition a b c d", "transition"])(
    "refuses %j and names its line",
    (row) => {
      expect(() =>
        readTransitions(`# order\ntransition a b c\n${row}`)
      ).toThrow(
        failureOf(SupervisorProtocolDefinitionError, {
          code: "SUPERVISOR_PROTOCOL_INVALID",
          line: 3,
        })
      );
    }
  );
});

describe("control channel order", () => {
  const table = rows("protocol-transitions.txt");

  it("has rows of every kind, and only rows of a known kind and shape", () => {
    expect(offShape(table, transitionShape)).toEqual({
      rows: [],
      emptyKinds: [],
    });
  });

  for (const [, phase, event, next] of table.filter(
    ([kind]) => kind === "transition"
  ))
    it(`goes from ${phase} to ${next} on ${event}`, () => {
      expect(nextPhase(phase!, event!)).toBe(next);
    });

  const run = (events: string[]) =>
    events.reduce<string | undefined>(
      (phase, event) =>
        phase === undefined ? undefined : nextPhase(phase, event),
      "hello"
    );
  for (const [kind, ...events] of table.filter(
    ([kind]) => kind === "accept" || kind === "reject"
  ))
    it(`${kind}s ${events.join(" → ")}`, () => {
      if (kind === "accept") expect(run(events)).toBeDefined();
      else expect(run(events)).toBeUndefined();
    });
});
