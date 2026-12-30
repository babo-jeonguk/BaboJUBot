import { present } from "@babojubot/contracts/testing";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import {
  endAnswers,
  ControlMessageMalformed,
  encodeMessage,
  holdRefusals,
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
  failed: (fields) => fields === 2,
  hello: (fields) => fields === 3,
  "old-hello": (fields) => fields === 1,
  ended: (fields) => fields === 2,
  "supervisor-gone": (fields) => fields === 2,
  left: (fields) => fields === 2,
  "left-program": (fields) => fields === 4,
};
const transitionShape: Shape = {
  transition: (fields) => fields === 3,
  accept: (fields) => fields >= 1,
  reject: (fields) => fields >= 1,
};
/** 아래 시험들은 종류별로 줄을 골라 만들어지므로, 한 종류를 지우거나 이름을 틀리면 그 사례의 시험이 실패 없이 사라진다. 그래서 빈 것을 따로 본다. */
const offShape = (table: string[][], shape: Shape) => ({
  rows: table
    .filter(
      ([kind = "", ...fields]) =>
        !Object.hasOwn(shape, kind) || shape[kind]?.(fields.length) !== true
    )
    .map((row) => row.join(" ")),
  emptyKinds: Object.keys(shape).filter(
    (kind) => !table.some(([each]) => each === kind)
  ),
});

/** 그 종류의 줄마다, 자리로 칸을 읽는 함수. 없는 칸은 그 줄과 함께 알린다. */
const cellsOf = (table: string[][], kind: string) =>
  table
    .filter(([each]) => each === kind)
    .map(
      (row) => (place: number) =>
        present(row[place], `cell ${place} of the row "${row.join(" ")}"`)
    );
const textOf = (hex: string) => bytes(hex).toString("utf8");

// 위 모양 확인이 빠진 종류와 모양 밖의 줄을 실제로 짚는지 본다(Rust 시험도 같은 사례를 본다).
it("finds a kind with no rows and rows of an unknown kind or shape", () => {
  expect(
    offShape(
      parse(
        "ok - 303a2c\nfailed - 00\nhello - - 00\nold-hello 00\nended - 00\nsupervisor-gone - 00\nleft X 00\nleft-program group 1 - 00"
      ),
      vectorShape
    )
  ).toEqual({ rows: [], emptyKinds: ["bad"] });
  expect(
    offShape(
      parse(
        "ok - 303a2c\nbad NO_COLON 00\nbda 00\nfailed - 00\nhello 00\nold-hello 00\nended - 00\nsupervisor-gone - 00\nleft X 00\nleft-program group 1 - 00\nhello - - 00"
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

  for (const cell of cellsOf(vectors, "ok")) {
    const text = textOf(cell(1));
    const encoded = bytes(cell(2));
    it(`frames ${JSON.stringify(text)} and reads it back, whole or a byte at a time`, () => {
      expect(encodeMessage(text)).toEqual(encoded);
      expect(new MessageReader().push(encoded)).toEqual([text]);
      const reader = new MessageReader();
      const read: string[] = [];
      for (const byte of encoded)
        read.push(...reader.push(Buffer.from([byte])));
      expect(read).toEqual([text]);
    });
  }

  for (const cell of cellsOf(vectors, "bad")) {
    const code = cell(1);
    const encoded = bytes(cell(2));
    it(`refuses ${JSON.stringify(encoded.toString("latin1"))} with ${code}`, () => {
      const read = vi.fn(() => new MessageReader().push(encoded));
      expect(read).toThrow(ControlMessageMalformed);
      // 벡터의 코드가 틀리면 이 비교가 실패한다.
      expect(read.mock.results).toEqual([
        { type: "throw", value: expect.objectContaining({ code }) },
      ]);
    });
  }

  // 실행기의 첫 메시지: 시작 시각과 부팅 식별자의 칸은 반드시 있다(값, 그 체제에 없음 `-`, 읽지 못한 까닭 `-:CODE`).
  const told = (cell: string): Told => {
    if (cell === "-") return { kind: "nothing" };
    return cell.startsWith("-:")
      ? { kind: "unread", code: cell.slice(2) }
      : { kind: "value", value: cell };
  };
  for (const cell of cellsOf(vectors, "hello")) {
    const text = textOf(cell(3));
    it(`reads the first message ${JSON.stringify(text)}`, () => {
      expect(readSupervisorLine(text)).toEqual({
        kind: "hello",
        start: told(cell(1)),
        boot: told(cell(2)),
      });
    });
  }
  for (const cell of cellsOf(vectors, "old-hello")) {
    const text = textOf(cell(1));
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

  const failedRows = cellsOf(vectors, "failed");
  for (const cell of failedRows) {
    const refused = cell(1);
    const text = textOf(cell(2));
    it(`reads why nothing was started ${JSON.stringify(text)}`, () => {
      expect(readSupervisorLine(text)).toEqual({
        kind: "failed",
        reason: text.slice(text.indexOf(": ") + 2),
        ...(refused !== "-" && { refused }),
      });
    });
  }
  it("knows every refusal to hold a stream the supervisor writes, and only those", () => {
    expect(
      new Set(failedRows.map((cell) => cell(1)).filter((code) => code !== "-"))
    ).toEqual(new Set(holdRefusals));
  });
  it.each(["failed SOMETHING_NEW: x", "failed HOLD_FAILED", "failed : x"])(
    "refuses the start's answer %j",
    (line) => {
      expect(readSupervisorLine(line)).toBeUndefined();
    }
  );

  // 끄기의 답 `left`: 이유 코드는 두 쪽이 이 벡터로 맞춘다.
  const leftRows = cellsOf(vectors, "left");
  for (const cell of leftRows) {
    const reason = cell(1);
    const text = textOf(cell(2));
    it(`reads the stop's answer ${JSON.stringify(text)}`, () => {
      expect(readSupervisorLine(text)).toMatchObject({
        kind: "left",
        reason,
        detail: text.slice(text.indexOf(": ") + 2),
      });
    });
  }
  it("knows every reason the supervisor writes, and only those", () => {
    expect(new Set(leftRows.map((cell) => cell(1)))).toEqual(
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
  for (const cell of cellsOf(vectors, "left-program")) {
    const [place, pid, name] = [cell(1), cell(2), cell(3)];
    const text = textOf(cell(4));
    it(`reads the program left ${JSON.stringify(text)}`, () => {
      expect(readSupervisorLine(text)).toEqual({
        kind: "left-program",
        place,
        pid: Number(pid),
        ...(name !== "-" && { name: textOf(name) }),
      });
    });
  }
  const answerRows = endAnswers.flatMap((kind) =>
    cellsOf(vectors, kind).map((cell) => ({ kind, cell }))
  );
  for (const { kind, cell } of answerRows) {
    const steps = cell(1);
    const text = textOf(cell(2));
    it(`reads the supervisor's last answer ${JSON.stringify(text)}`, () => {
      expect(readSupervisorLine(text)).toEqual({
        kind,
        ...(steps !== "-" && {
          failed: {
            steps: steps.split(","),
            detail: text.slice(text.indexOf(": ") + 2),
          },
        }),
      });
    });
  }
  it("knows every failed step the supervisor writes, and only those", () => {
    expect(
      new Set(
        answerRows.flatMap(({ cell }) =>
          cell(1) === "-" ? [] : cell(1).split(",")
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
    "supervisor-gone: x",
    "supervisor-gone SOMETHING_NEW: x",
    "supervisor-lost",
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

  for (const cell of cellsOf(table, "transition")) {
    const [phase, event, next] = [cell(1), cell(2), cell(3)];
    it(`goes from ${phase} to ${next} on ${event}`, () => {
      expect(nextPhase(phase, event)).toBe(next);
    });
  }

  const run = (events: string[]) =>
    events.reduce<string | undefined>(
      (phase, event) =>
        phase === undefined ? undefined : nextPhase(phase, event),
      "hello"
    );
  for (const [kind, ...events] of table.filter(
    ([each]) => each === "accept" || each === "reject"
  ))
    it(`${kind}s ${events.join(" → ")}`, () => {
      if (kind === "accept") expect(run(events)).toBeDefined();
      else expect(run(events)).toBeUndefined();
    });
});
