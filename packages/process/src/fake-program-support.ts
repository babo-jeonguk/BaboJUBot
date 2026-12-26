import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { combinedFailure } from "@babojubot/contracts";
import {
  isFakeBreakage,
  type FakeBreakage,
} from "../test-fixtures/fake-record.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";

type FakeProgramBrokenDetail = {
  code: "FAKE_PROGRAM_BROKEN";
  program: string;
  args: readonly string[];
  exitCode: number;
  /** 처리하지 않은 예외로 끝났을 때만 있다. */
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

/** 가짜가 적은 예외를 원래의 이름·code·stack을 가진 오류로 되살린다. */
function revived(thrown: NonNullable<FakeBreakage["thrown"]>): Error {
  const { origin: _origin, message, ...fields } = thrown;
  return Object.assign(new Error(message), fields);
}

function readBreakage(file: string): FakeProgramBroken {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isFakeBreakage(value))
    throw new TypeError(`${file} is not a record of a broken fake program`);
  const { program, args, exitCode, thrown } = value;
  return new FakeProgramBroken(
    {
      code: "FAKE_PROGRAM_BROKEN",
      program,
      args,
      exitCode,
      ...(thrown && { origin: thrown.origin }),
    },
    thrown && revived(thrown)
  );
}

/** 가짜 프로그램 파일을 띄우는 명령을 돌려준다. 인자는 부르는 쪽이 뒤에 붙인다. */
export type FakePrograms = (file: string) => [string, ...string[]];

/**
 * 가짜 프로그램을 띄우는 하나뿐인 입구. 가짜가 고장 나면 소유자의 정리가 그 시험을 실패시킨다. 정리는 늦게 얻은 것부터 놓으므로,
 * 명령은 가짜를 쓰는 설비를 얻기 전에 받는다.
 */
export function fakePrograms(
  owner: Pick<TieredOwner, "acquire" | "restore">
): FakePrograms {
  /** 지금 열린 회차가 쓰는 기록 폴더. 그 회차의 정리가 지운다. */
  let open: string | undefined;
  const recordFolder = () => {
    if (open !== undefined) return open;
    const folder = owner.acquire(
      () => mkdtempSync(path.join(tmpdir(), "babojubot-fake-programs-")),
      "remove folder",
      "the record folder of the fake programs"
    );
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
