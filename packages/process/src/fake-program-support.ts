import { readJson } from "./json-read-support.ts";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { combinedFailure } from "@babojubot/contracts";
import { FakeFault } from "../test-fixtures/fake-fault.ts";
import {
  isFakeBreakage,
  type ThrownError,
} from "../test-fixtures/fake-record.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";

// 서버와 실행기 사이에 서는 시험 프로그램이 둘의 말을 같은 틀로 읽고 쓴다.
export { encodeMessage, MessageReader } from "./supervised.ts";

type FakeProgramBrokenDetail = {
  code: "FAKE_PROGRAM_BROKEN";
  program: string;
  args: readonly string[];
  exitCode: number;
  /** 처리하지 않은 예외가 있었거나 가짜가 스스로 고장을 알렸을 때만 있다. */
  origin?: string;
};

function brokenMessage(detail: FakeProgramBrokenDetail, cause?: Error) {
  const { program, exitCode } = detail;
  return cause === undefined
    ? `the fake program ${program} ended with code ${exitCode}, an end it did not act`
    : `the fake program ${program} broke (code ${exitCode}): ${cause.name}: ${cause.message}`;
}

/** 외부 프로그램을 연기하는 가짜가 스스로 고장 났다. 제품이 그 끝을 어떻게 다뤘든 시험의 전제가 깨진 것이다. */
export class FakeProgramBroken extends Error {
  override readonly name = "FakeProgramBroken";
  readonly code: FakeProgramBrokenDetail["code"];
  readonly detail: FakeProgramBrokenDetail;
  constructor(detail: FakeProgramBrokenDetail, cause?: Error) {
    super(
      brokenMessage(detail, cause),
      cause === undefined ? undefined : { cause }
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 가짜가 적은 예외를 원래의 이름·code·stack·원인을 가진 오류로 되살린다. `FakeFault`는 그 class로 되살린다. */
function revived({ message, detail, cause, ...fields }: ThrownError): Error {
  const options = cause && { cause: revived(cause) };
  if (detail !== undefined)
    return Object.assign(new FakeFault(detail, options), {
      stack: fields.stack,
    });
  return Object.assign(new Error(message, options), fields);
}

function readBreakage(file: string): FakeProgramBroken {
  const { program, args, exitCode, thrown } = readJson(
    readFileSync(file, "utf8"),
    isFakeBreakage,
    file
  );
  return new FakeProgramBroken(
    {
      code: "FAKE_PROGRAM_BROKEN",
      program,
      args,
      exitCode,
      ...(thrown && { origin: thrown.origin }),
    },
    thrown && revived(thrown.error)
  );
}

/** 가짜 프로그램 파일을 띄우는 명령을 돌려준다. 인자는 부르는 쪽이 뒤에 붙인다. */
export type FakePrograms = (file: string) => [string, ...string[]];

/** 명령을 파일 하나로만 받는 쪽에 줄 셸 스크립트. 받은 인자를 그 명령 뒤에 붙여 띄운다. */
export const shellLauncher = (command: readonly string[]): string =>
  `#!/bin/sh\nexec ${command.map((part) => `'${part.replaceAll("'", `'\\''`)}'`).join(" ")} "$@"\n`;

/**
 * 가짜 프로그램을 띄우는 하나뿐인 입구. 가짜가 고장 나면 소유자의 정리가 그 시험을 실패시킨다. 정리는 늦게 얻은 것부터 놓으므로,
 * 명령은 가짜를 쓰는 설비를 얻기 전에 받는다. `parent`는 여러 시험이 함께 쥔 폴더다. 주면 기록 폴더를 그 아래에 두고 지우지 않는다.
 */
export function fakePrograms(
  owner: Pick<TieredOwner, "acquire" | "restore">,
  parent?: () => string
): FakePrograms {
  const prefix = "babojubot-fake-programs-";
  /** 지금 열린 회차가 쓰는 기록 폴더. */
  let open: string | undefined;
  const recordFolder = () => {
    if (open !== undefined) return open;
    const folder =
      parent === undefined
        ? owner.acquire(
            () => mkdtempSync(path.join(tmpdir(), prefix)),
            "remove folder",
            "the record folder of the fake programs"
          )
        : mkdtempSync(path.join(parent(), prefix));
    owner.restore(() => {
      open = undefined;
      const broken = readdirSync(folder).map((name) =>
        readBreakage(path.join(folder, name))
      );
      if (broken.length > 0)
        throw combinedFailure(broken, "fake programs broke in this test");
    }, "the check of the fake programs");
    open = folder;
    return folder;
  };
  return (file) => {
    const witness = new URL(
      "../test-fixtures/fake-witness.ts",
      import.meta.url
    );
    witness.searchParams.set("to", recordFolder());
    return [process.execPath, "--import", witness.href, file];
  };
}
