import { expect, it } from "vitest";
import { statFields } from "./proc-stat-support.ts";

/** 그룹 100의 프로세스 200의 `/proc/<pid>/stat` 줄. 명령 이름에 구분자(`) `)가 들어 있다. */
const stat = (state: string, threads: number) =>
  `200 (node ) S x) ${state} 1 100 100 0 -1 4194304 92 0 0 0 0 0 0 0 20 0 ${threads} 0 148788766 5980160 392`;

it("reads the fields after the command name", () => {
  const fields = statFields(stat("S", 3));
  expect(fields[0]).toBe("S");
  expect(fields[2]).toBe("100");
  expect(fields[17]).toBe("3");
  expect(fields[19]).toBe("148788766");
});
