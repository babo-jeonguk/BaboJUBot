import { stat } from "node:fs/promises";
import { sameEntry, type EntryIdentity } from "./regular-file.ts";

/**
 * Node에 openat이 없어(nodejs/node#31110) 별도 프로세스가 작업 폴더로 폴더 자체를 붙든다.
 * 들어간 폴더가 `expected`(들어가기 전에 `lstat`으로 본 항목)가 아니면 false다.
 */
export async function enterFolder(
  name: string,
  expected: EntryIdentity
): Promise<boolean> {
  process.chdir(name);
  return sameEntry(expected, await stat(".", { bigint: true }));
}
