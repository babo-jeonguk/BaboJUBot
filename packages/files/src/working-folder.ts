import { stat } from "node:fs/promises";
import { chdir } from "node:process";
import { sameEntry, type EntryIdentity } from "./regular-file.ts";

/**
 * Node에 openat이 없어(nodejs/node#31110) 별도 프로세스가 작업 폴더로 폴더를 붙든다.
 * Windows는 작업 폴더를 경로로 붙들어 이 길로 막지 못한다(docs/providers.md).
 * 들어간 폴더가 `expected`(들어가기 전에 `lstat`으로 본 항목)가 아니면 false다.
 */
export async function enterFolder(
  name: string,
  expected: EntryIdentity
): Promise<boolean> {
  chdir(name);
  return sameEntry(expected, await stat(".", { bigint: true }));
}
