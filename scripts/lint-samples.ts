// 규칙 시험 파일 둘 이상이 함께 쓰는 표본의 자리와 글.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { repositoryPath } from "./eslint-imports.mjs";
import { diagnostic } from "./lint-rule-testing.mjs";

// 부르는 쪽이 `new URL(…, import.meta.url)`로 주어야 `verify:changed`가 그 파일을 그 시험의 입력으로 안다.
export const sourceOf = async (owner: TieredOwner, url: URL) => ({
  file: repositoryPath(fileURLToPath(url)),
  code: await owner.step("SCRIPT_SOURCE_READ", () => readFile(url, "utf8")),
});

export const testPlaces = Object.freeze([
  "apps/server/test/lint-sample.test.ts",
  "apps/server/test/lint-sample-support.ts",
  // src 안과 E2E는 타입 정보로 검사하므로(TypeScript 프로젝트에 든 파일만) 있는 파일 자리를 빌린다.
  "apps/web/e2e/support/organization.ts",
  "packages/db/src/client.test.ts",
  "scripts/lint-sample.test.mjs",
]);

/** 형 정보로 검사하는 제품 파일. 패키지마다, 화면은 TSX로 하나씩이다. */
export const productPlaces = Object.freeze([
  "apps/server/src/web-files.ts",
  "apps/web/src/agents.tsx",
  "packages/db/src/embedded.ts",
  "packages/process/src/supervisor.ts",
  "packages/runtime/src/providers/login.ts",
]);

// E2E는 타입 정보로 페이지를 가리므로 있는 E2E 파일 자리를 빌린다.
export const e2ePlaces = Object.freeze([
  "apps/web/e2e/home.spec.ts",
  "apps/web/e2e/support/organization.ts",
]);
export const e2eHead = `import type { BrowserContext, Locator, Page } from "@playwright/test";\ndeclare const page: Page;\ndeclare const context: BrowserContext;\ndeclare const area: Locator;\nconst other = await context.newPage();\nexport {};\n`;

/** 형으로 판정하는 규칙은 디스크에 있는 시험 파일 자리에서만 돈다. */
export const onDiskTypeScript = Object.freeze([
  "apps/server/test/main.test.ts",
  "apps/web/e2e/support/organization.ts",
  "packages/db/src/client.test.ts",
]);
export const onDiskPlaces = Object.freeze([
  ...onDiskTypeScript,
  "scripts/ci-job-failures.test.mjs",
]);
export const registration = Object.freeze(
  diagnostic("tests/no-skipped-cleanup", "registration")
);

export const fixtureOf = (body: string) =>
  `import { test as base } from "@playwright/test";\nexport const test = base.extend({\n  servers: async ({ page }, use) => {\n    await use(page);\n${body}  },\n});\n`;
export const e2eOnly = `import type { Locator } from "@playwright/test";\ndeclare const status: Locator;\n`;

export const droppedRules = Object.freeze(["tests/no-dropped-rejection"]);

export const laterRules = Object.freeze(["tests/no-unawaited-later"]);
export const laterImport = `import { awaitedLater } from "@babojubot/process/test-cleanup";\n`;
export const laterHead = `const p = Promise.resolve(1);\nconst use = (value) => value;\nconst child = {};\n`;

/** 거절만 할 수 있는 Promise(시한). race·any에서 표시한 Promise보다 먼저 이행할 수 없다. */
export const rejectsLate =
  'new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 1000))';
