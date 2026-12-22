import path from "node:path";
import { inject } from "vitest";
import type { TestProject } from "vitest/node";
import { TestResourceMisuse } from "./resource-owner-failure.ts";
import { runSuiteSetup } from "./runner-adapter-support.ts";
import { separateCleanup, type TieredOwner } from "./tiered-owner-support.ts";

declare module "vitest" {
  interface ProvidedContext {
    /** 테스트 실행 단위 임시 폴더. globalSetup이 만들고 실행이 끝나면 지운다. 시험은 `testRunFolder()`로 받는다. */
    testRunFolder: string;
  }
}

/**
 * 테스트 실행 단위 폴더를 소유자의 폴더로 얻는다. 따로 정리하는 사슬이라 스위트의 다른 자원을 놓지 못해도 이 폴더는 그 사슬의
 * 폴더 단계로 지운다(사슬은 공유 획득 뒤에 오므로 스위트의 다른 자원을 다 얻은 뒤에 부른다). 이 폴더를 쓰는 시험 파일은 모두 스위트
 * 정리(globalSetup의 teardown)보다 먼저 끝난다.
 */
export function acquireRunFolder(owner: TieredOwner): Promise<string> {
  return separateCleanup(owner, "the test run folder", () =>
    owner.within(owner.make("babojubot-test-run-"), "RUN_FOLDER")
  );
}

/** vitest globalSetup의 `setup`: 실행 단위 폴더 하나를 만들어 시험에 넘기고, 실행이 끝나면 지운다. */
export function setup(
  project: Pick<TestProject, "provide">
): Promise<() => Promise<void>> {
  return runSuiteSetup(async (owner) => {
    project.provide("testRunFolder", await acquireRunFolder(owner));
  });
}

/**
 * 테스트 실행 단위 폴더. 대역만 쓰는 폴더의 끝을 일부러 확인할 수 없게 한 시험은 그 폴더를 이 아래에 만든다
 * (`make(prefix, testRunFolder())`): 소유자가 남긴 폴더는 실행이 끝날 때 이 폴더와 함께 지워진다. 실제 프로세스가 쓰는 폴더는
 * 두지 않는다(`refuseRealUserInRunFolder`).
 */
export function testRunFolder(): string {
  const folder = inject("testRunFolder");
  if (!folder)
    throw new Error(
      "테스트 실행 폴더가 없습니다. vitest 설정의 globalSetup에 @babojubot/process/run-folder(db는 @babojubot/db/test-cluster)를 넣으세요."
    );
  return folder;
}

/**
 * 실제 프로세스가 쓸 폴더가 실행 단위 폴더 아래면 시작 전에 거절한다. 실행 단위 폴더는 끝을 확인하지 않고 통째로 지우므로 대역만
 * 쓰는 폴더만 담는다. 실제 프로세스가 쓰는 폴더는 그 프로세스를 맡은 소유자의 폴더 단계가 지우고, 끝을 확인하지 못하면 남긴다.
 */
export function refuseRealUserInRunFolder(
  folder: string,
  what: string,
  runFolder = testRunFolder()
): void {
  const relative = path.relative(runFolder, folder);
  const outside =
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative);
  if (!outside)
    throw new TestResourceMisuse({
      code: "RUN_FOLDER_REAL_USER",
      what,
      folder,
    });
}
