import comments from "@eslint-community/eslint-plugin-eslint-comments/configs";
import js from "@eslint/js";
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import { defineConfig, globalIgnores } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";
import productRules from "./scripts/eslint-product-rules.mjs";
import { setupFilesIn, targetOf } from "./scripts/eslint-imports.mjs";
import testRules from "./scripts/eslint-test-rules.mjs";
import { githubRepository } from "./scripts/comment-judgment.ts";
import {
  codeFormatPattern,
  codeFormats,
  fakePrograms,
  fakeProgramsAmongTests,
  testFiles,
  typeScriptFormatNames,
} from "./scripts/test-files.mjs";

// 이 저장소 자신의 이슈 표기도 주석·시험 제목 속 작업 이력이다.
const ownRepository = githubRepository(
  JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
    .repository
);

const framework = [
  "express",
  "ws",
  "pg",
  "drizzle-orm",
  "drizzle-orm/*",
  "embedded-postgres",
  "react",
  "react-dom",
  "@tanstack/*",
  "@radix-ui/*",
];

/**
 * 같은 규칙은 뒤 블록의 설정이 앞 블록의 것을 통째로 바꾸므로, import 제한은 모두 이것으로 만들어 어느 폴더에서도 console 제한이 남게 한다.
 * @param {{ group: string[]; message: string }[]} [patterns]
 * @returns {import("eslint").Linter.RulesRecord}
 */
const importLimits = (patterns = []) => ({
  "no-restricted-imports": [
    "error",
    {
      paths: ["node:console", "console"].map((name) => ({
        name,
        message:
          "진단 줄은 @babojubot/contracts/diagnostic의 diagnostic으로 남깁니다.",
      })),
      patterns,
    },
  ],
});

// 제품 코드는 이 범위에서 시험 코드를 뺀 곳이다(쓰는 블록이 `ignores`로 뺀다).
const productFiles = [
  `apps/*/src/**/*.${codeFormats}`,
  `packages/*/src/**/*.${codeFormats}`,
];
const scriptFiles = [
  `scripts/**/*.${codeFormats}`,
  `.agents/scripts/*.${codeFormats}`,
  `.agents/skills/*/scripts/*.${codeFormats}`,
  // 제품과 시험 폴더 밖에서 빌드·러너·lint를 정하는 파일.
  `*.${codeFormats}`,
  `{apps,packages}/*/*.${codeFormats}`,
  `packages/process/supervisor/*.${codeFormats}`,
  `docker/**/*.${codeFormats}`,
];
const scriptIgnores = [...testFiles, ...fakePrograms];
// 가짜 프로그램은 시험이 아니라 프로그램이라 스크립트의 규칙을 받는다.
const programFiles = [
  ...scriptFiles,
  ...fakePrograms,
  ...fakeProgramsAmongTests,
];
// 타입 정보는 디스크에 있는 파일에만 생긴다. lint 시험이 lintText로 넣는 없는 경로는 타입 정보 없는 규칙만 받는다.
const programsOnDisk = globSync(programFiles, {
  cwd: import.meta.dirname,
  exclude: (entry) => /(^|[\\/])node_modules$/.test(entry),
});
const programIgnores = [
  ...testFiles,
  ...fakeProgramsAmongTests.map((pattern) => `!${pattern}`),
];

// 타입 정보로 검사하는 시험 코드: 디스크에 있는 시험 파일(폴더 glob이 잡는 폴더는 뺀다). 모든 형식이 그 폴더의 가장 가까운
// tsconfig.json(JS는 tsconfig.base.json의 allowJs) 프로그램에 들어 타입 정보를 얻는다(scripts/lint-scope.test.mjs가 형식마다 확인).
// globSync는 점으로 시작하는 폴더를 `**`로 찾지 않아 .agents를 따로 적는다.
const codeFile = new RegExp(`\\.${codeFormatPattern}$`);
/** 이름이 `.test`·`.spec`·`.check`·`.bench`인 web의 시험과 그것이 쓰는 지원 모듈·Playwright 설정. */
const webTests = [
  `apps/web/{src,test}/**/*.{test,spec}.${codeFormats}`,
  `apps/web/{e2e,bench}/**/*.{spec,test,check,bench}.${codeFormats}`,
];
const webSupport = [
  `apps/web/{e2e,bench}/**/!(*.spec|*.test|*.check|*.bench).${codeFormats}`,
  `apps/web/playwright*.config.${codeFormats}`,
];
/** 러너 시한을 바꾼 시험을 소유자가 거절하는지 보는 안쪽 시험. */
const refusedOnPurpose = [
  "apps/web/e2e/support/tiered-owner-run/refused-timeout/**",
];
const typedTestFiles = globSync(
  [...testFiles, `.agents/**/*.{test,spec}.${codeFormats}`],
  {
    cwd: import.meta.dirname,
    exclude: (entry) => /(^|[\\/])node_modules$/.test(entry),
  }
).filter((file) => codeFile.test(file));
/** 형과 실패를 확인한 만큼만 말하게 하는 규칙을 모두 받는 시험의 폴더. */
const checkedTestFolders = [
  "packages/{contracts,core,db,files,process,runtime}/**",
  "scripts/**",
  ".agents/**",
  "apps/server/**",
  "apps/web/{src,test}/**",
];
const checkedTestFiles = typedTestFiles.filter((file) =>
  checkedTestFolders.some((folder) => path.matchesGlob(file, folder))
);
/** 이름에 이 끝이 붙으면 지원 모듈·설정이 아니라 시험 그 자신이다. */
const testSuffixes = ["test", "spec", "check", "bench"];
const testProgram = new RegExp(
  `\\.(?:${testSuffixes.join("|")})\\.${codeFormatPattern}$`
);
const testPrograms = typedTestFiles.filter((file) => testProgram.test(file));
class SetupFileMissing extends Error {
  name = "SetupFileMissing";
  code = "SETUP_FILE_MISSING";
  /** @param {string} config @param {string} file */
  constructor(config, file) {
    super(`${config}: setup file ${file} could not be found`);
    this.config = config;
    this.file = file;
  }
}
/** 설정을 실행하지 않고 구문 트리로 읽는다(설정은 CI의 보고 환경 변수를 읽어 lint에서 던질 수 있다). */
function runnerSetupFiles() {
  const configs = globSync(`**/vitest*.config.${codeFormats}`, {
    cwd: import.meta.dirname,
    exclude: (entry) => /(^|[\\/])node_modules$/.test(entry),
  });
  return configs.flatMap((config) => {
    const file = path.join(import.meta.dirname, config);
    const values = setupFilesIn(
      tseslint.parser.parseForESLint(readFileSync(file, "utf8")).ast,
      config
    );
    return values.map((value) => {
      const local = path.join(path.dirname(config), value);
      if (existsSync(path.join(import.meta.dirname, local)))
        return local.replaceAll("\\", "/");
      const target = targetOf(file, value)?.file;
      const found = target
        ? codeFormats
            .slice(1, -1)
            .split(",")
            .map((format) => `${target}.${format}`)
            .find((each) => existsSync(path.join(import.meta.dirname, each)))
        : undefined;
      if (!found) throw new SetupFileMissing(config, value);
      return found;
    });
  });
}
const setupFiles = [...new Set(runnerSetupFiles())];

// 타입 정보를 만드는 project service는 lint 실행 하나에 하나뿐이어서 처음 만든 설정을 모두 같이 쓴다. 그래서 타입 정보를 쓰는
// 설정은 모두 이 값을 넘긴다. 어느 프로젝트에도 들지 않는 파일을 받아 줄 기본 프로젝트 목록은 두지 않는다.
const projectService = true;

// switch의 default를 빠짐없음으로 쳐도, 이름 없는 둘 이상의 갈래를 받아 일을 하는 default·비교는 no-folded-union-branch가 짚는다.
/** @satisfies {import("eslint").Linter.RulesRecord} */
const unionRules = {
  "product/no-folded-union-branch": "error",
  "@typescript-eslint/switch-exhaustiveness-check": [
    "error",
    { considerDefaultExhaustiveForUnions: true },
  ],
};

// 확인하지 않은 것을 확인한 것처럼 읽게 하는 길(형 단언·`!`·확정 할당)과, 한 이름이 자리마다 다른 것을 뜻하는 일을 막는다.
/** @satisfies {import("eslint").Linter.RulesRecord} */
const assertedTypeRules = {
  "@typescript-eslint/no-unsafe-type-assertion": "error",
  "@typescript-eslint/no-unnecessary-type-assertion": "error",
  "@typescript-eslint/no-non-null-assertion": "error",
  "product/no-definite-assignment": "error",
  // 기본 설정은 바깥 이름을 뒤에서 선언하거나 하나가 형이면 놓친다.
  "@typescript-eslint/no-shadow": [
    "error",
    { hoist: "all", ignoreTypeValueShadow: false },
  ],
};

const processOwners = [
  "container.ts", // docker 클라이언트 호출과 격리 확인
  "recovery.ts", // 서버 재시작 뒤 남은 프로그램 조회·정리
  "login.ts", // 사용자 터미널을 그대로 넘기는 대화형 로그인
].map((name) => `packages/runtime/src/providers/${name}`);
// JSON-RPC로 말하는 프로그램은 모두 공용 연결을 거친다. 나머지는 저마다 다른 줄 출력을 읽는다.
const startProcessCallers = [
  "json-rpc-connection.ts",
  "claude.ts",
  "opencode.ts",
].map((name) => `packages/runtime/src/providers/${name}`);
const processPackageOwners = [
  "supervised.ts", // 감독 실행기 아래의 트리: 실행 시도(launch.ts)와 준비의 시험 실행(supervisor.ts)이 같이 띄우고 끈다
  "bounded-command.ts", // 공용 실행 위에 놓을 수 없는 짧은 명령: 시한에 SIGKILL과 끝 보장
].map((name) => `packages/process/src/${name}`);
const launchOwners = [
  ...processOwners,
  ...processPackageOwners,
  // 컨테이너 안에서 자식 하나를 띄우고 그 끝으로 끝난다. 트리는 컨테이너를 없애는 쪽이 끄고, 이미지에는 이 파일만 들어가 공용 실행이 없다.
  "docker/runner/relay.mjs",
];
const runtimeLaunchMessage =
  "runtime의 프로그램 실행은 JSON-RPC 프로그램이면 providers/json-rpc-connection.ts의 openJsonRpcConnection(ACP는 acp-connection.ts)으로, 확인 명령이면 process.ts의 runProbe로 합니다. 다른 규약을 말하는 실행 시도만 start-process.ts의 startProcess를 쓰고, 그 파일은 eslint.config.js의 startProcessCallers에 이유와 함께 올립니다. 호출자는 providerEnvironment로 격리 실행의 환경을 만들고, 이 함수들이 공용 실행(@babojubot/process의 launchTree·runTree)으로 띄워 입력·시작 오류와 종료를 처리하고 트리 전체를 끈 것을 확인합니다. 전용 실행이 꼭 필요하면 eslint.config.js의 processOwners에 이유와 함께 올립니다.";
const processPackageLaunchMessage =
  "@babojubot/process 안의 프로그램 실행은 launch.ts의 launchTree·runTree(띄우기와 그 트리의 끄기를 한 쌍으로)나, 공용 실행 위에 놓을 수 없는 짧은 명령이면 bounded-command.ts의 runCommand·boundChild(시한에 SIGKILL과 끝 보장)로 합니다. 전용 실행이 꼭 필요하면 eslint.config.js의 processPackageOwners에 이유와 함께 올립니다.";

const getBuiltinModule = "getBuiltinModule";

/** 실행 경계 밖에서 child_process 금지를 피하는 구문. 글 끝에 그 패키지의 실행 안내를 붙인다. */
const launchSyntax = (launchMessage) => ({
  computedImport: {
    // 문자열 경로는 product/launch-boundary가 본다.
    selector: "ImportExpression:not([source.type='Literal'])",
    message: `계산한 경로·template literal의 dynamic import는 무엇을 가져오는지 lint가 볼 수 없어 child_process 금지를 피합니다. 경로를 문자열 그대로 적으세요(\`await import("./claude.ts")\`). ${launchMessage}`,
  },
  getBuiltinModule: {
    selector: [
      `ImportSpecifier[imported.name='${getBuiltinModule}']`,
      `ExportSpecifier[local.name='${getBuiltinModule}']`,
      `MemberExpression[property.name='${getBuiltinModule}']`,
      `MemberExpression[property.value='${getBuiltinModule}']`,
      `ObjectPattern > Property[key.name='${getBuiltinModule}']`,
    ].join(", "),
    message: `process.getBuiltinModule은 import 검사를 거치지 않고 모듈을 불러오므로 child_process 금지를 피합니다. 패키지는 import로 가져오세요. ${launchMessage}`,
  },
  computedProcessProperty: {
    // process[name]·globalThis.process[name]. 이름을 그대로 적은 읽기와 process.env[name]은 보지 않는다.
    selector:
      "MemberExpression[computed=true]:not([property.type='Literal']):matches([object.name='process'], [object.object.name='globalThis'][object.property.name='process'])",
    message: `process의 속성을 계산한 이름으로 읽으면 getBuiltinModule 같은 모듈 불러오기를 lint가 볼 수 없습니다. 속성 이름을 그대로 적으세요(process.env[name]처럼 그 안의 값은 그대로 읽습니다). ${launchMessage}`,
  },
});

const runtimeLaunchOptions = {
  message: runtimeLaunchMessage,
  ownLauncher: "packages/runtime/src/providers/start-process",
};

/**
 * 알려진 한계: 소유 모듈이 실행 인자를 그대로 넘기는 함수를 내보내는 것은 문법으로 가를 수 없어 리뷰가 본다.
 * @returns {import("eslint").Linter.Config}
 */
function launchBoundary(files, owners, options, syntax) {
  return {
    files,
    ignores: [...testFiles, ...owners],
    plugins: { product: productRules },
    rules: {
      "product/launch-boundary": ["error", options],
      "no-restricted-syntax": ["error", ...Object.values(syntax)],
    },
  };
}

// `@babojubot/process/recovery`는 어느 목록에도 없다: runtime의 재시작 복구(providers/recovery.ts)만 쓰고 그 파일은 이 규칙 밖이다.
const dbScopeWhy =
  "db(Control Plane)가 프로바이더 adapter 패키지(runtime)에 기대면 저장소가 실행 계층에 묶입니다.";
/** 시험이 응답을 읽는 입구(`testing`)는 제품이 가져오지 않는다. */
const contractsProductEntries = [
  "@babojubot/contracts",
  "@babojubot/contracts/failure",
  "@babojubot/contracts/diagnostic",
];
const processEntries = {
  product: [
    "@babojubot/process",
    "@babojubot/process/after-output",
    "@babojubot/process/remove-folder",
  ],
  // `test-cleanup`은 사고 재현 스크립트가 쓰는 프로세스 확인·정리다.
  scripts: [
    "@babojubot/process",
    "@babojubot/process/after-output",
    "@babojubot/process/remove-folder",
    "@babojubot/process/test-cleanup",
    // 모델이 띄운 명령은 장면의 자식이 아니어서, 장면은 그 명령이 쥔 연결로만 끝을 안다(scene-commands.ts).
    "@babojubot/process/lifelines",
    "@babojubot/process/lifeline-holder",
    "@babojubot/process/test-needs",
    "@babojubot/process/test-tiers",
  ],
  tests: [
    "@babojubot/process",
    "@babojubot/process/after-output",
    "@babojubot/process/remove-folder",
    "@babojubot/process/test-cleanup",
    "@babojubot/process/lifelines",
    "@babojubot/process/testing",
    "@babojubot/process/test-support",
    "@babojubot/process/test-needs",
    "@babojubot/process/launcher-setup",
    "@babojubot/process/call-arming",
    "@babojubot/process/fake-program",
    "@babojubot/process/fake-end",
    "@babojubot/process/fifo",
    "@babojubot/process/fs-swap",
    "@babojubot/process/swap-race",
    "@babojubot/process/test-tiers",
    "@babojubot/process/run-folder",
  ],
};

/** 시험 파일이 가져오는 프로세스 입구: 따로 정리하는 사슬(`separate-cleanup`)은 그것을 만드는 도움 파일만 쓴다. */
const processTestBodyEntries = [
  ...processEntries.tests,
  "@babojubot/process/recovery",
  "@babojubot/process/owned-test",
  "@babojubot/process/launcher-setup-node",
];
const separateCleanupWhy =
  "따로 정리하는 사슬을 시험이 고르면 정리 셈을 피하는 길이 됩니다. 사슬은 실행 하나의 자원을 맡는 도움 파일이 만듭니다.";
/** 화면 시험은 제품 서버를 띄워 보고, DB 패키지에서는 내장 Postgres의 끝 확인만 쓴다. */
const webTestDbEntries = ["@babojubot/db/admin", "@babojubot/db/cluster-end"];
const webTestDbWhy =
  "화면 시험이 DB를 직접 열거나 채우면 서버를 거치지 않은 상태로 화면을 봅니다.";

const assertions = ":matches(TSAsExpression, TSTypeAssertion)";
const fixtureAlternatives =
  "실제 값을 흉내 내는 데이터는 완전한 값으로 만들어 `satisfies T`나 타입 표기(`const x: T = …`)로 확인하고, 있는 가짜·builder(`fakeDeclarations`·`createScriptedRuntime` 등)를 재사용하세요. 진입점이 정말 일부 필드만 쓰면 그 매개변수 타입을 그 범위(`Pick<T, …>`)로 좁힙니다.";

/** 옵션으로 글을 받는 규칙(`product/launch-boundary`)에 넘기는 실행 안내. 시험이 푼 설정의 옵션과 견준다. */
export const launchMessages = {
  runtime: runtimeLaunchMessage,
  processPackage: processPackageLaunchMessage,
};

/** `no-restricted-syntax` 항목 전부를 글 하나마다 이름 붙여 둔다. 시험은 진단을 이 글로 가린다. */
export const restrictedSyntax = {
  runtimeLaunch: launchSyntax(launchMessages.runtime),
  processPackageLaunch: launchSyntax(launchMessages.processPackage),
  fixtures: {
    doubleAssertion: {
      selector: `${assertions}[expression.type=/^(TSAsExpression|TSTypeAssertion)$/][expression.typeAnnotation.type=/^TS(Unknown|Any)Keyword$/]`,
      message: `unknown·any를 거친 이중 단언은 TypeScript가 두 타입이 겹치는지 보지 않게 해, T의 필수 필드가 빠지거나 T가 바뀌어도 타입 검사가 통과합니다. ${fixtureAlternatives} 있는 객체에 속성을 덧붙여 읽는 것이면 \`x as typeof x & { … }\` 한 번으로 씁니다.`,
    },
    asNever: {
      selector: `${assertions}[typeAnnotation.type='TSNeverKeyword']`,
      message: `\`as never\`는 어느 타입 자리에도 들어가는 값을 만들어 그 자리의 타입 검사를 끕니다. 시험 경로가 쓰지 않는 의존성은 읽으면 이름과 함께 실패하는 대역(\`unused\`, apps/server/test/stand-ins.ts)으로 넣고, 타입이 막는 값을 일부러 넣는 시험은 그 필드에만 \`outsideContract\`를 쓰거나 저장된 데이터라면 SQL로 넣습니다. ${fixtureAlternatives}`,
    },
    objectLiteralAssertion: {
      // `as const`와 unknown·any로 바꾸는 단언은 데이터를 T로 주장하지 않아 보지 않고, never는 위 선택자가 본다.
      selector: `${assertions}[expression.type='ObjectExpression']:not([typeAnnotation.type=/^TS(Unknown|Any|Never)Keyword$/]):not([typeAnnotation.typeName.name='const'])`,
      message: `객체 리터럴에 붙인 \`{ … } as T\`는 필드를 빠뜨리거나 T에 없는 필드를 넣어도 통과합니다. ${fixtureAlternatives}`,
    },
  },
};

export default defineConfig([
  globalIgnores([
    ".babojubot/**",
    "**/node_modules/",
    "**/dist/",
    "**/test-results/",
    "**/playwright-report/",
    ".worktrees/",
    ".scratch/",
    ".tmp/",
    "apps/prototype-dashboard-layout/",
  ]),
  js.configs.recommended,
  tseslint.configs.recommended,
  { languageOptions: { globals: globals.node } },
  {
    // ESLint은 .js·.mjs·.cjs와 TypeScript 형식만 기본으로 검사한다. 모든 코드 형식(.jsx 포함)을 검사해, 그 형식의 시험(러너는 모은다)이
    // 규칙 밖에 남지 않게 한다.
    files: [`**/*.${codeFormats}`],
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
  },
  {
    // 주석의 설정은 설정 파일보다 우선해 막는 규칙까지 끌 수 있어 아예 읽지 않는다. 예외를 두지 않는다: 걸린 자리를 고치거나 규칙을 고친다.
    // 효과 없는 지시 주석도 본보기로 베껴지지 않게 오류로 짚는다.
    linterOptions: { noInlineConfig: true },
    plugins: comments.recommended.plugins,
    rules: {
      "@eslint-community/eslint-comments/no-use": ["error", { allow: [] }],
    },
  },
  {
    files: [`**/*.${codeFormats}`],
    plugins: { product: productRules },
    rules: {
      "product/no-history-comment": ["error", { repository: ownRepository }],
      "product/no-separator-comment": "error",
      "product/max-comment-lines": "error",
      "product/no-dot-dot-prefix": "error",
    },
  },
  {
    // Playwright는 fixture의 첫 인자가 객체 분해여야 의존 fixture를 읽는다(`async ({}, use) => …`). 매개변수 자리의 빈 분해만 받는다.
    files: ["apps/web/e2e/**"],
    rules: {
      "no-empty-pattern": ["error", { allowObjectPatternsAsParameters: true }],
    },
  },
  {
    // check-test-exit-code.mjs가 vitest를 --globals로 돌려 넣는 이름(일부러 실패하는 시험).
    files: ["scripts/fixtures/test-exit-code/**"],
    languageOptions: { globals: globals.vitest },
  },
  {
    files: testFiles,
    plugins: { product: productRules, tests: testRules },
    rules: {
      "product/sync-command-timeout": "error",
      "tests/no-cleanup-in-finally": "error",
      "tests/no-dropped-rejection": "error",
      "tests/no-unawaited-later": "error",
      "tests/no-elapsed-time-assertion": "error",
      "tests/no-expected-failure": "error",
      "tests/no-history-title": ["error", { repository: ownRepository }],
      "tests/hoisted-state-at-call": "error",
      "tests/no-state-between-tests": "error",
      "tests/no-exists-sync": "error",
      "tests/no-bare-file-call": "error",
      "tests/no-assertion-in-double": "error",
      "no-restricted-syntax": [
        "error",
        ...Object.values(restrictedSyntax.fixtures),
      ],
    },
  },
  {
    files: [...productFiles, ...testFiles],
    plugins: { tests: testRules },
    rules: {
      "tests/no-ignored-close-error": "error",
      "tests/no-process-env-change": "error",
    },
  },
  {
    // 오류를 버린 시험 도구는 일어나지 않은 장면을 일어난 것으로 보이게 한다.
    files: [...testFiles, ...fakePrograms],
    plugins: { product: productRules },
    rules: { "product/no-ignored-error": "error" },
  },
  {
    // 가짜 프로그램(test-fixtures)은 시험 파일이 아니지만, 시험과 맞추는 쪽이라 같은 금지를 받는다.
    files: [...testFiles, ...fakePrograms],
    plugins: { tests: testRules },
    rules: {
      "tests/no-file-watch": "error",
      "tests/no-fixed-time-wait": "error",
    },
  },
  {
    files: setupFiles,
    plugins: { tests: testRules },
    rules: { "tests/no-static-import-in-setup": "error" },
  },
  {
    // 건너뛰기는 필요조건의 기록을 러너의 말로 옮기는 입구만 쓴다. 기록이 없는 건너뜀은 보고서 판정기가 거절한다.
    files: [...testFiles, ...webSupport],
    ignores: [
      "packages/process/src/vitest-needs-support.ts",
      "packages/process/src/owned-test-support.ts",
      "apps/web/e2e/support/needs.ts",
    ],
    plugins: { tests: testRules },
    rules: { "tests/no-undeclared-skip": "error" },
  },
  {
    // 러너의 정리 hook은 소유자의 회차를 닫는 이 어댑터만 등록한다.
    files: testFiles,
    ignores: ["packages/process/src/test-folders.ts"],
    plugins: { tests: testRules },
    rules: { "tests/no-skipped-cleanup": "error" },
  },
  {
    // 호출 문맥을 담는 곳은 이 도움 파일 하나라 이 규칙에서 뺀다.
    files: testFiles,
    ignores: ["packages/process/src/call-arming-support.ts"],
    plugins: { tests: testRules },
    rules: { "tests/call-context-through-arming": "error" },
  },
  {
    files: [`packages/process/src/**/*.{test,check}.${codeFormats}`],
    plugins: { tests: testRules },
    rules: { "tests/owned-test-shape": "error" },
  },
  {
    // 시험과 그 지원 모듈이 띄우는 비동기 자식은 소유자의 ownChild로만 띄워, 놓기가 끝(close)까지 확인한다.
    files: testFiles,
    plugins: { tests: testRules },
    rules: { "tests/launch-through-own-child": "error" },
  },
  {
    files: [
      `packages/db/src/**/*.{test,check}.${codeFormats}`,
      `packages/runtime/src/**/*.{test,check}.${codeFormats}`,
      `packages/files/src/**/*.{test,check}.${codeFormats}`,
      `apps/server/{src,test}/**/*.test.${codeFormats}`,
    ],
    plugins: { tests: testRules },
    rules: {
      "tests/owned-test-shape": "error",
      "tests/no-unsignalled-fetch": "error",
      "tests/no-bare-schedule-wait": "error",
    },
  },
  {
    // server 시험의 지원 모듈과 fixtures도 같은 기다림 규칙을 받는다.
    files: [`apps/server/test/**/*.${codeFormats}`],
    ignores: [`apps/server/test/**/*.test.${codeFormats}`],
    plugins: { tests: testRules },
    rules: {
      "tests/no-unsignalled-fetch": "error",
      "tests/no-bare-schedule-wait": "error",
    },
  },
  {
    // web의 단위 시험과 Playwright 시험(안쪽 실행의 check 포함)도 같은 기다림·등록 규칙을 받는다.
    files: webTests,
    plugins: { tests: testRules },
    rules: {
      "tests/owned-test-shape": "error",
      "tests/no-unsignalled-fetch": "error",
      "tests/no-bare-schedule-wait": "error",
    },
  },
  {
    // Playwright 시험의 지원 모듈과 설정.
    files: webSupport,
    plugins: { tests: testRules },
    rules: {
      "tests/no-unsignalled-fetch": "error",
      "tests/no-bare-schedule-wait": "error",
    },
  },
  {
    files: testFiles,
    plugins: { tests: testRules },
    rules: { "tests/no-tick-wait": "error" },
  },
  {
    files: [...testPrograms, ...webSupport],
    plugins: { tests: testRules },
    rules: { "tests/no-poll-wait": "error" },
  },
  {
    // server 시험의 지원 모듈은 이름 있는 관찰을 구현한다.
    files: [`apps/server/test/**/*.${codeFormats}`],
    ignores: [
      `apps/server/test/**/*.{${testSuffixes.join(",")}}.${codeFormats}`,
    ],
    plugins: { tests: testRules },
    rules: {
      "tests/no-poll-wait": ["error", { implementsObservations: true }],
    },
  },
  {
    // 제품이나 시험이 자식으로 띄우는 별도 프로그램이다. 그 프로세스에는 자식을 맡길 시험 소유자가 없다.
    files: [
      "apps/server/test/fixtures/**",
      "apps/web/e2e/support/misbehaving-server.mjs",
    ],
    rules: { "tests/launch-through-own-child": "off" },
  },
  {
    files: checkedTestFiles,
    ignores: fakePrograms,
    plugins: { product: productRules, tests: testRules },
    languageOptions: {
      parserOptions: {
        projectService,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      ...assertedTypeRules,
      "tests/no-bare-thrown-error": "error",
      "product/named-failure": "error",
      "@typescript-eslint/no-deprecated": "error",
      "product/no-absent-call-as-empty": "error",
      "product/no-chained-settled": "error",
      "product/no-io-in-unreadable": "error",
      "product/no-silent-exit-status": "error",
      "product/no-cleanup-chain": "error",
      "product/no-hand-poll": "error",
      eqeqeq: ["error", "always", { null: "ignore" }],
    },
  },
  {
    // 시험과 그 도움은 공유 객체를 바꾸지 않고 대역을 호출 경계로 준다. 가짜 프로그램은 아래 블록이 형 정보와 함께 건다.
    files: [...testFiles, ...webSupport],
    plugins: { tests: testRules },
    rules: { "tests/no-monkey-patch": "error" },
  },
  {
    // web의 시험은 Playwright에 시한을 넘기지 않고, 지원 모듈과 설정은 티어 모듈이 준 값만 넘긴다.
    files: webTests,
    ignores: refusedOnPurpose,
    plugins: { tests: testRules },
    rules: { "tests/no-playwright-timeout-override": "error" },
  },
  {
    files: webSupport,
    plugins: { tests: testRules },
    rules: {
      "tests/no-playwright-timeout-override": ["error", { tierValues: true }],
    },
  },
  {
    files: [`apps/web/{e2e,bench}/**/*.${codeFormats}`],
    languageOptions: {
      parserOptions: {
        projectService,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { tests: testRules },
    rules: {
      "tests/no-one-shot-ui-read": "error",
      "tests/no-page-wide-locator": "error",
      "tests/no-request-in-ui-poll": "error",
      "tests/no-layout-read-outside-settled": "error",
    },
  },
  {
    // 공용 서버를 쓰는 시험은 앞뒤로 서버를 비우는 `test`로만 돈다.
    files: webTests,
    plugins: { tests: testRules },
    rules: { "tests/no-bare-playwright-test": "error" },
  },
  {
    // organization.ts는 만드는 요청을 소유자에 맡기는 유일한 입구다.
    files: [`apps/web/{e2e,bench}/**/*.${codeFormats}`],
    ignores: ["apps/web/e2e/support/organization.ts"],
    plugins: { tests: testRules },
    rules: { "tests/no-bare-organization-creation": "error" },
  },
  {
    // 신호를 확인한 뒤에 자리를 재는 입구다.
    files: ["apps/web/e2e/support/{layout,contrast}.ts"],
    plugins: { tests: testRules },
    rules: {
      "tests/no-layout-read-outside-settled": ["error", { readsLayout: true }],
    },
  },
  {
    // node:test의 `test`·`describe`가 돌려주는 Promise는 러너가 기다린다.
    files: typedTestFiles,
    plugins: { tests: testRules },
    languageOptions: {
      parserOptions: {
        projectService,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        {
          ignoreVoid: false,
          allowForKnownSafeCalls: [
            {
              from: "package",
              package: "node:test",
              name: ["test", "describe", "it", "suite"],
            },
          ],
        },
      ],
      "@typescript-eslint/no-misused-promises": "error",
      // 획득은 Promise가 아니라 그냥 기다리면 끝을 보지 않고 지나간다. 소유자의 기다림이 그 끝을 본다.
      "@typescript-eslint/await-thenable": "error",
      "tests/no-dropped-handler-errors": "error",
      "tests/no-unmarked-later-await": "error",
      "tests/no-unread-reply": "error",
    },
  },
  {
    // 시험도 형을 모르는 값(any)은 모양을 확인하고 읽는다. JS에는 형 표기와 단언 문법이 없어 TypeScript에만 건다.
    // no-unsafe-assignment는 러너의 대역(`expect.any`)이 any라 걸지 않는다. 담은 값은 읽는 자리에서 막힌다.
    files: typedTestFiles.filter((file) =>
      typeScriptFormatNames.some((name) => file.endsWith(`.${name}`))
    ),
    plugins: { product: productRules },
    rules: {
      "product/no-assertion-on-parsed-data": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
    },
  },
  {
    // 소유자의 정리가 page의 route를 모두 떼는 유일한 자리다.
    files: ["apps/web/e2e/support/route-work.ts"],
    plugins: { tests: testRules },
    rules: {
      "tests/no-dropped-handler-errors": [
        "error",
        { detachesEveryRoute: true },
      ],
    },
  },
  {
    // 화면에 대신 주는 JSON 답을 계약으로 확인하고 내는 유일한 자리다.
    files: ["apps/web/e2e/support/replies.ts"],
    plugins: { tests: testRules },
    rules: { "tests/no-unread-reply": ["error", { fulfillsJson: true }] },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: [...productFiles, ...programsOnDisk],
    ignores: programIgnores,
    plugins: { product: productRules },
    languageOptions: {
      parserOptions: {
        projectService,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: { ...unionRules, ...assertedTypeRules },
  },
  {
    // 시험 코드는 디스크에 있는 파일만 타입 정보를 받아(typedTestFiles) 무시 목록이 제품 블록과 달라 블록을 따로 둔다.
    files: typedTestFiles,
    ignores: fakePrograms,
    plugins: { product: productRules },
    languageOptions: {
      parserOptions: {
        projectService,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: unionRules,
  },
  {
    // 실행 시도 자체의 흐름은 dispatcher가, 저장과 상관없이 시작·끝나는 준비 확인 중 신호는 readiness가 맡아 범위에서 뺀다.
    files: [`apps/server/src/**/*.${codeFormats}`],
    ignores: [
      "apps/server/src/after-commit.ts",
      "apps/server/src/dispatcher.ts",
      "apps/server/src/readiness.ts",
      ...testFiles,
    ],
    plugins: { product: productRules },
    rules: { "product/after-commit-only": "error" },
  },
  {
    files: [`apps/server/src/**/*.${codeFormats}`],
    ignores: [
      "apps/server/src/owner-routes.ts",
      // 조직 도구의 경로는 `orgTools`가 목록이고, `/mcp` 하나가 그 도구들을 함께 부른다.
      "apps/server/src/tools.ts",
      "apps/server/src/mcp.ts",
      // 채널 adapter가 정하는 경로와 화면 파일. 사용자 API가 아니다.
      "apps/server/src/channel-routes.ts",
      "apps/server/src/web-files.ts",
      ...testFiles,
    ],
    plugins: { product: productRules },
    rules: { "product/no-own-express-route": "error" },
  },
  {
    files: productFiles,
    ignores: testFiles,
    plugins: { product: productRules },
    languageOptions: {
      parserOptions: {
        projectService,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "product/no-bare-error": "error",
      "product/named-failure": "error",
    },
  },
  {
    // 진단 줄은 모두 이 입구로 나간다.
    files: productFiles,
    ignores: [...testFiles, "packages/contracts/src/diagnostic.ts"],
    rules: { "no-console": "error" },
  },
  {
    files: productFiles,
    ignores: testFiles,
    rules: importLimits(),
  },
  {
    // 확인한 대상 그대로 여는 방식은 @babojubot/files가 정하는 곳이라 범위에서 뺀다.
    files: productFiles,
    ignores: [...testFiles, "packages/files/src/**"],
    plugins: { product: productRules },
    rules: { "product/no-own-untrusted-open": "error" },
  },
  {
    // 이 묶음의 바깥 데이터 규칙들은 `as`를 붙인 값을 보지 않는다.
    files: productFiles,
    ignores: testFiles,
    plugins: { product: productRules },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-deprecated": "error",
      "product/no-assertion-on-parsed-data": "error",
      "product/sync-command-timeout": "error",
      "product/no-ignored-error": "error",
      "product/no-io-in-unreadable": "error",
      "product/no-chained-settled": "error",
      "product/no-silent-exit-status": "error",
      "product/no-check-then-reopen": "error",
      "product/no-server-not-running": "error",
      "product/no-absent-call-as-empty": "error",
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/consistent-type-assertions": [
        "error",
        { assertionStyle: "as", objectLiteralTypeAssertions: "never" },
      ],
      eqeqeq: ["error", "always", { null: "ignore" }],
    },
  },
  {
    files: [...testFiles, ...scriptFiles, ...fakePrograms],
    plugins: { product: productRules },
    rules: { "product/folder-removal": "error" },
  },
  {
    // 타입 표기가 없는 JS는 값이 모두 any라 no-unsafe-*는 뜻이 없고 JS에는 단언 문법이 없어, 그 규칙들은 아래 TypeScript 스크립트 설정에만 건다.
    files: programFiles,
    ignores: programIgnores,
    plugins: { product: productRules },
    rules: {
      "product/sync-command-timeout": "error",
      "product/no-ignored-error": "error",
      "product/no-io-in-unreadable": "error",
      "product/no-silent-exit-status": "error",
      "product/no-bare-error": "error",
      eqeqeq: ["error", "always", { null: "ignore" }],
    },
  },
  {
    files: programsOnDisk,
    ignores: programIgnores,
    plugins: { product: productRules },
    languageOptions: {
      parserOptions: {
        projectService,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        { ignoreVoid: false },
      ],
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-deprecated": "error",
      "product/named-failure": "error",
    },
  },
  {
    // 종료 코드를 남겨 두고 저절로 끝나기를 기다리면 아직 열린 것이 가짜를 붙잡는다. 가짜의 끝은 process.exit(그 앞의 `endActed`) 하나다.
    files: programsOnDisk.filter((file) =>
      [...fakePrograms, ...fakeProgramsAmongTests].some((pattern) =>
        path.matchesGlob(file, pattern)
      )
    ),
    ignores: programIgnores,
    plugins: { tests: testRules },
    languageOptions: {
      parserOptions: {
        projectService,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: { "tests/no-monkey-patch": "error" },
  },
  {
    files: programsOnDisk.filter((file) =>
      typeScriptFormatNames.some((name) => file.endsWith(`.${name}`))
    ),
    ignores: programIgnores,
    plugins: { product: productRules },
    languageOptions: {
      parserOptions: {
        projectService,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "product/no-assertion-on-parsed-data": "error",
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/consistent-type-assertions": [
        "error",
        { assertionStyle: "as", objectLiteralTypeAssertions: "never" },
      ],
    },
  },
  {
    files: productFiles,
    ignores: testFiles,
    plugins: { product: productRules },
    rules: { "product/no-undeclared-import": "error" },
  },
  {
    files: [...programFiles, ...testFiles],
    plugins: { product: productRules },
    rules: { "product/no-undeclared-import": ["error", { allowDev: true }] },
  },
  {
    // 시험 코드는 시험 전용 정리 규칙이 본다.
    files: [...productFiles, ...programFiles],
    ignores: programIgnores,
    plugins: { product: productRules },
    rules: { "product/no-cleanup-chain": "error" },
  },
  {
    // 시험 코드는 이 범위에 아직 넣지 않았다. 가짜는 자식을 띄우는 것이 제 일일 때만 띄우고, 그 안에는 자식을 맡길 공용 실행이 없다.
    files: [...productFiles, ...scriptFiles],
    ignores: [...scriptIgnores, ...launchOwners],
    plugins: { product: productRules },
    rules: { "product/no-direct-launch": "error" },
  },
  {
    files: [`**/*.${codeFormats}`],
    plugins: { product: productRules },
    rules: { "product/package-entry-only": "error" },
  },
  {
    files: [`**/*.${codeFormats}`],
    plugins: { product: productRules },
    rules: {
      "product/exit-after-output": "error",
      "product/no-computed-in": "error",
      "product/no-file-url-pathname": "error",
    },
  },
  {
    // 이 둘이 git을 띄우는 곳이다: 도구가 묻는 답과, 시험이 쓰는 저장소.
    files: [`**/*.${codeFormats}`],
    ignores: ["scripts/git.ts", "scripts/git-fixture.ts"],
    plugins: { product: productRules },
    rules: { "product/git-through-one-module": "error" },
  },
  {
    // db는 아래 설정이 따로 본다.
    files: productFiles,
    ignores: [
      ...testFiles,
      "packages/db/src/**",
      "packages/runtime/src/providers/recovery.ts",
    ],
    plugins: { product: productRules },
    rules: {
      "product/package-import-scope": [
        "error",
        {
          packages: {
            "@babojubot/runtime": ["@babojubot/runtime"],
            "@babojubot/process": processEntries.product,
            "@babojubot/db": ["@babojubot/db"],
            "@babojubot/files": ["@babojubot/files"],
            "@babojubot/contracts": contractsProductEntries,
          },
          why: "runtime·프로세스 바탕·파일 열기의 안쪽 파일이나 시험 도움에 기대면 그 패키지 안을 바꿀 때 함께 깨지고, 그 모양이 다른 영역으로 퍼집니다.",
        },
      ],
    },
  },
  {
    // 제품 코드는 아래 설정이 제품 입구만 받는다.
    files: [`packages/db/**/*.${codeFormats}`],
    plugins: { product: productRules },
    rules: {
      "product/package-import-scope": [
        "error",
        {
          packages: {
            "@babojubot/runtime": [],
            "@babojubot/process": processEntries.tests,
          },
          why: dbScopeWhy,
        },
      ],
    },
  },
  {
    files: [`packages/db/src/**/*.${codeFormats}`],
    ignores: testFiles,
    plugins: { product: productRules },
    rules: {
      "product/package-import-scope": [
        "error",
        {
          packages: {
            "@babojubot/runtime": [],
            "@babojubot/process": processEntries.product,
            // 다른 제품 코드처럼 db 자신의 시험·개발 도구 입구(testing·test-cluster·admin)도 가져오지 않는다(입구 파일로 판정).
            "@babojubot/db": ["@babojubot/db"],
            "@babojubot/contracts": contractsProductEntries,
          },
          why: dbScopeWhy,
        },
      ],
    },
  },
  {
    // db 시험은 위 설정이, 프로세스 패키지 자신의 시험은 소유 엔진을 직접 본다.
    files: [`**/*.{test,spec}.${codeFormats}`],
    ignores: ["packages/db/**", "packages/process/**"],
    plugins: { product: productRules },
    rules: {
      "product/package-import-scope": [
        "error",
        {
          packages: { "@babojubot/process": processTestBodyEntries },
          why: separateCleanupWhy,
        },
      ],
    },
  },
  {
    // 화면 제품 코드는 서버와 API로만 만난다. 타입만 가져오는 것은 의존 선언 규칙(no-undeclared-import)이 통과시킨다.
    files: [`apps/web/src/**/*.${codeFormats}`],
    ignores: testFiles,
    plugins: { product: productRules },
    rules: {
      "product/package-import-scope": [
        "error",
        {
          packages: {
            "@babojubot/runtime": [],
            "@babojubot/process": [],
            "@babojubot/db": [],
            "@babojubot/files": [],
            "@babojubot/contracts": contractsProductEntries,
          },
          why: "화면은 브라우저에서 돌아 서버 쪽 패키지를 쓸 수 없습니다.",
        },
      ],
    },
  },
  {
    files: [`apps/web/{e2e,bench,test}/**/*.${codeFormats}`],
    ignores: [`**/*.{test,spec}.${codeFormats}`],
    plugins: { product: productRules },
    rules: {
      "product/package-import-scope": [
        "error",
        { packages: { "@babojubot/db": webTestDbEntries }, why: webTestDbWhy },
      ],
    },
  },
  {
    files: [`apps/web/**/*.{test,spec}.${codeFormats}`],
    plugins: { product: productRules },
    rules: {
      "product/package-import-scope": [
        "error",
        {
          packages: {
            "@babojubot/process": processTestBodyEntries,
            "@babojubot/db": webTestDbEntries,
          },
          why: `${separateCleanupWhy} ${webTestDbWhy}`,
        },
      ],
    },
  },
  {
    files: scriptFiles,
    ignores: scriptIgnores,
    plugins: { product: productRules },
    rules: {
      "product/package-import-scope": [
        "error",
        {
          packages: {
            // 시험 이미지 준비 스크립트는 그 이미지를 대조하는 시험과 같은 재료·인계물 모듈을 쓴다.
            "@babojubot/runtime": [
              "@babojubot/runtime",
              "@babojubot/runtime/docker-fixture",
            ],
            "@babojubot/process": processEntries.scripts,
            // 사고 재현·실제 모델 시험은 DB를 직접 들여다본다(연결 하나 열기와 표 정의).
            "@babojubot/db": ["@babojubot/db", "@babojubot/db/admin"],
          },
          why: "runtime·프로세스 바탕의 내부 파일이나 다른 입구에 기대면 그 패키지 안을 바꿀 때 스크립트가 함께 깨지고, 그 모양이 다른 스크립트로 퍼집니다.",
        },
      ],
    },
  },
  {
    // 모든 Vitest 설정이 펼치는 공용 설정은 그 설정들처럼 시험 입구의 형을 쓴다.
    files: ["vitest.reports.ts"],
    plugins: { product: productRules },
    rules: {
      "product/package-import-scope": [
        "error",
        {
          packages: { "@babojubot/process": processEntries.tests },
          why: "프로세스 바탕의 내부 파일에 기대면 그 패키지 안을 바꿀 때 모든 시험 설정이 함께 깨집니다.",
        },
      ],
    },
  },
  {
    // 도구 스크립트의 손 폴링·손 시한.
    files: programFiles,
    ignores: programIgnores,
    plugins: { product: productRules },
    rules: { "product/no-hand-poll": "error" },
  },
  {
    files: [...productFiles, ...programFiles, ...testFiles],
    ignores: ["packages/contracts/src/failure.ts"],
    plugins: { product: productRules },
    rules: { "product/no-failure-collecting": "error" },
  },
  {
    files: [`**/*.${codeFormats}`],
    ignores: ["packages/contracts/src/failure.ts"],
    plugins: { product: productRules },
    rules: { "product/failure-message": "error" },
  },
  {
    files: launchOwners,
    plugins: { product: productRules },
    rules: { "product/bounded-command": "error" },
  },
  {
    files: [...productFiles, ...programFiles, ...testFiles],
    plugins: { product: productRules },
    rules: { "product/no-number-signal": "error" },
  },
  {
    files: productFiles,
    ignores: testFiles,
    plugins: { product: productRules },
    rules: { "product/no-pg-ctl-run": "error" },
  },
  {
    files: [`packages/runtime/src/{providers,providers/**/*}.${codeFormats}`],
    ignores: testFiles,
    plugins: { product: productRules },
    rules: { "product/no-global-timer": "error" },
  },
  launchBoundary(
    [`packages/runtime/src/**/*.${codeFormats}`],
    [],
    runtimeLaunchOptions,
    restrictedSyntax.runtimeLaunch
  ),
  {
    files: processOwners,
    rules: {
      "product/launch-boundary": [
        "error",
        { ...runtimeLaunchOptions, allows: "programs" },
      ],
    },
  },
  {
    files: startProcessCallers,
    rules: {
      "product/launch-boundary": [
        "error",
        { ...runtimeLaunchOptions, allows: "ownLauncher" },
      ],
    },
  },
  launchBoundary(
    [`packages/process/src/**/*.${codeFormats}`],
    processPackageOwners,
    { message: launchMessages.processPackage },
    restrictedSyntax.processPackageLaunch
  ),
  {
    files: ["apps/web/src/**"],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ["packages/core/src/**"],
    rules: importLimits([
      {
        group: [...framework, "@babojubot/db", "@babojubot/runtime"],
        message: "core는 도메인 규칙만 담습니다.",
      },
    ]),
  },
  {
    files: ["packages/contracts/src/**"],
    rules: importLimits([
      {
        group: [...framework, "@babojubot/*"],
        message:
          "contracts는 zod 스키마와 모든 패키지가 함께 쓰는 순수 함수만 담습니다.",
      },
    ]),
  },
]);
