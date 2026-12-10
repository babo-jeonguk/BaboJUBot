// 제품 코드 lint 규칙. 설정은 eslint.config.js의 `productFiles` 범위에 걸고, 개발 스크립트(`scriptFiles`)에도 그중 일부를 건다.
// 회귀 시험은 scripts/product-lint-rules.test.mjs와 scripts/script-lint-rules.test.mjs가 맡는다.
// `no-restricted-syntax`는 설정 블록끼리 덮어써서 서버·runtime의 기존 금지와 함께 걸 수 없으므로 규칙으로 둔다.
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";
import {
  combineVisitors,
  importSites,
  originName,
  originOf,
  repositoryPath,
  targetOf,
  variableIn,
  workspacePackages,
} from "./eslint-imports.mjs";
import {
  skippedCleanupIn,
  skippedSyncCleanupIn,
} from "./eslint-test-rules.mjs";

const wrappers = new Set([
  "AwaitExpression",
  "ChainExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
]);

/** `await`·`?.`·`!`·단정을 벗긴 값. `x as unknown as T`도 안쪽의 `x`를 본다. */
function unwrap(node) {
  let value = node;
  while (wrappers.has(value.type))
    value =
      value.type === "AwaitExpression" ? value.argument : value.expression;
  return value;
}

/**
 * `JSON.parse(...)`, 응답 본문 `x.json()`, 그 값에 기본값을 붙이거나 `.catch`·`.then`으로 이어 받은 값인가. `JSON`은 이름이 아니라
 * 출처로 본다(전역 JSON과 그 별칭, 같은 이름의 지역 값은 아님).
 */
function readsOutsideData(node, sourceCode) {
  const value = unwrap(node);
  if (value.type === "LogicalExpression")
    return (
      readsOutsideData(value.left, sourceCode) ||
      readsOutsideData(value.right, sourceCode)
    );
  if (value.type !== "CallExpression") return false;
  const { callee } = value;
  // 전역 JSON.parse: 출처로 본다(별칭·구조 분해 포함).
  if (originName(sourceCode, callee) === "global:JSON.parse") return true;
  if (callee.type !== "MemberExpression" || callee.computed) return false;
  // 응답 본문과 그 Promise를 잇는 메서드는 호출 결과(출처를 모르는 값)의 메서드라 이름으로 본다.
  switch (callee.property.name) {
    case "json":
      return true;
    case "catch":
      return readsOutsideData(callee.object, sourceCode);
    case "then": {
      const [callback] = value.arguments;
      return (
        callback?.type === "ArrowFunctionExpression" &&
        callback.body.type !== "BlockStatement" &&
        readsOutsideData(callback.body, sourceCode)
      );
    }
    default:
      return false;
  }
}

/**
 * 문자열을 JSON으로 읽은 결과나 응답 본문에 바로 타입을 단정하면 잘못된 입력이 타입을 믿는 코드까지 내려간다.
 * `as unknown`은 확인 전의 값이라는 뜻이므로 허용한다.
 * 알려진 한계: 읽는 호출에 바로 붙은 단정만 본다. 타입 없는 중간 변수, 조건식, 블록 본문이나 함수 이름으로 넘긴 콜백,
 * `globalThis.JSON`을 거친 값의 단정은 잡지 못하며 그 경우는 리뷰가 본다.
 */
const noAssertionOnParsedData = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "Disallow asserting a type directly on parsed JSON or a response body",
    },
    schema: [],
    messages: {
      asserted:
        "읽자마자 타입을 단정하면 잘못된 입력이 그대로 내려갑니다. `const value: unknown = ...`으로 받고 스키마(safeParse)나 필드 확인으로 좁히세요.",
    },
  },
  create(context) {
    return {
      TSAsExpression(node) {
        if (node.typeAnnotation.type === "TSUnknownKeyword") return;
        if (readsOutsideData(node.expression, context.sourceCode))
          context.report({ node, messageId: "asserted" });
      },
    };
  },
};

/**
 * `키 in 객체`는 객체가 물려받은 이름(constructor·toString·hasOwnProperty 등)도 있다고 답한다. 계산한 키를 이렇게 확인하면
 * 허용 목록 검사를 그 이름이 지나가고, 뒤의 `객체[키]`가 물려받은 함수를 꺼낸다(#281 리뷰 REC-1: 실제 프로바이더 스크립트가
 * `constructor`를 프로바이더로 받아 사용법 오류 대신 `Object`를 불렀다). 키를 코드에 적어 둔 `"code" in error`는 그 모양의 값인지
 * 가리는 확인이고(TypeScript가 타입을 좁힌다) 물려받은 이름을 적을 일이 없어 보지 않는다. 숫자·`#private` 확인도 그렇다.
 * 객체가 어디서 왔는지(지역 객체 리터럴, 읽은 JSON, 설정 옵션)는 가리지 않는다. 모두 같은 이름을 물려받기 때문이다.
 * 알려진 한계: `객체[바깥 키]`로 바로 꺼내는 읽기·쓰기는 키가 바깥 입력인지 코드에 적은 이름인지 모양으로 알 수 없어
 * 보지 않으며 리뷰가 본다(CODING_STANDARDS.md#product-code). `Reflect.has`는 저장소에 쓰는 곳이 없어 보지 않는다.
 */
const noComputedIn = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "Disallow checking a computed key with `in`, which also finds inherited names",
    },
    schema: [],
    messages: {
      computed:
        "`키 in 객체`는 물려받은 이름(constructor·toString 등)도 있다고 답해 허용 목록 검사를 바깥 입력이 지나갑니다. 사전·허용 목록은 Map(has·get)으로 두거나, 그 객체가 가진 키인지 Object.hasOwn(객체, 키)으로 확인하세요.",
    },
  },
  create(context) {
    const written = (key) =>
      key.type === "PrivateIdentifier" ||
      key.type === "Literal" ||
      (key.type === "TemplateLiteral" && key.expressions.length === 0);
    return {
      "BinaryExpression[operator='in']"(node) {
        if (!written(node.left))
          context.report({ node, messageId: "computed" });
      },
    };
  },
};

const childProcess = new Set(["child_process", "node:child_process"]);

/** 상한이 없다는 뜻인 값: Node는 `timeout`이 0이거나 없으면 기다림에 끝을 두지 않는다. */
const unbounded = (value) =>
  (value.type === "Literal" && value.value === 0) ||
  (value.type === "Identifier" && value.name === "undefined");

/** 옵션 객체 리터럴에서 이름이 `name`인 속성. */
const optionNamed = (node, name) =>
  node.type === "ObjectExpression"
    ? node.properties.find(
        (property) =>
          property.type === "Property" &&
          !property.computed &&
          ((property.key.type === "Identifier" && property.key.name === name) ||
            (property.key.type === "Literal" && property.key.value === name))
      )
    : undefined;
/** 옵션 객체 리터럴이 `timeout` 속성을 직접 갖는가(`{ timeout: ms }`, `{ timeout }`). 0·undefined는 상한이 아니다. */
const hasTimeout = (node) => {
  const timeout = optionNamed(node, "timeout");
  return timeout !== undefined && !unbounded(timeout.value);
};
/** 시한에 강제로 끝내는가(`killSignal: "SIGKILL"`). 기본(SIGTERM)은 무시하는 프로그램을 끝내지 못해 기다림이 끝나지 않는다. */
const killsAtTimeout = (node) => {
  const kill = optionNamed(node, "killSignal");
  return (
    kill !== undefined &&
    kill.value.type === "Literal" &&
    kill.value.value === "SIGKILL"
  );
};

/**
 * 외부 프로그램을 동기로 띄우면 그 프로그램이 끝날 때까지 이벤트 루프 전체가 멈춘다. 서버 시작·복구 중에 답하지 않는
 * 보조 명령(ps, PowerShell, taskkill)이 서버를 붙잡지 않도록, 동기 실행은 옵션 객체 리터럴에 `timeout`을 둘 때만 허용한다.
 * child_process에서 가져온 이름(바꾼 이름 포함)과 `모듈.execFileSync(...)` 모양의 호출을 본다. 옵션을 변수로 넘기면 상한을
 * 확인할 수 없으므로 짚는다. 계산한 경로로 가져오거나 구조 분해·다른 변수로 함수를 옮겨 부르는 것은 따라가지 않는다.
 */
const syncCommandTimeout = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "require a timeout that ends the program on synchronous child_process calls",
    },
    schema: [],
    messages: {
      missing:
        '{{name}} 호출은 프로그램이 끝날 때까지 서버·스크립트 전체를 멈춥니다. 비동기 실행(공용 실행의 runTree, @babojubot/process)을 쓰거나, 동기 실행이 꼭 필요하면 옵션 객체 리터럴에 timeout과 killSignal: "SIGKILL"을 두고 상한이 지난 결과(error.code === "ETIMEDOUT")를 \'모름\'으로 처리하세요.',
      soft: '{{name}}의 timeout은 시한에 신호(기본 SIGTERM)만 보내고 끝날 때까지 기다립니다. 신호를 무시하는 프로그램이면 기다림이 끝나지 않습니다. 옵션 객체 리터럴에 killSignal: "SIGKILL"을 두어 시한에 끝을 보장하세요.',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        // 이름이 아니라 출처로 본다: child_process에서 온 동기 실행(이름을 바꿔 가져와도, 별칭·모듈 객체로 불러도).
        const origin = originName(context.sourceCode, node.callee);
        const name =
          /^module:child_process:(execFileSync|spawnSync|execSync)$/.exec(
            origin ?? ""
          )?.[1];
        if (!name) return;
        const options = node.arguments.find(hasTimeout);
        if (!options)
          return context.report({ node, messageId: "missing", data: { name } });
        if (!killsAtTimeout(options))
          context.report({ node, messageId: "soft", data: { name } });
      },
    };
  },
};

const ignoredErrorGuide =
  '버려야 하면 @babojubot/contracts의 이름 붙은 함수를 쓰세요: orIfMissing(없으면 기본값), continueAfterFailure(실패해도 진행), orIfProbeFailed(확인 실패면 안전한 결과, 원인을 남김), orIfUnreadable(동기 해석을 읽을 수 없으면 아님), settled(순서만 지킴). 오류 이벤트 처리기(on("error", …))와 오류를 넘기는 콜백(execFile·close 등)도 같습니다: 상대가 끊어 난 오류(EPIPE·ECONNRESET)만 isDisconnect로 확인해 넘기고, 그 밖의 오류는 원인을 남기거나 드러냅니다.';

/** 오류를 받는 처리기의 자리: `.catch(처리기)`, `.then(성공, 처리기)`. */
const handlerPositions = new Map([
  ["catch", 0],
  ["then", 1],
]);
const functionTypes = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
]);

/** 본문이 다른 오류를 던지는 한 문장뿐인가(`catch { throw new Refusal() }`, `.catch(() => { throw … })`). */
function onlyThrows(body) {
  return (
    body.type === "BlockStatement" &&
    body.body.length === 1 &&
    body.body[0].type === "ThrowStatement"
  );
}

/**
 * 함수가 첫 매개변수로 받는 오류를 버리는 모양. 매개변수가 없거나(다른 오류를 던지는 한 문장뿐이면 아님), 받고도 쓰지 않는다
 * (`_`를 붙였든 아니든). 구조 분해·기본값으로 받는 매개변수는 보지 않는다. `catch` 절은 `{ params, body, scope: 절 }`로 넘긴다.
 */
function droppedError(context, fn) {
  const [param] = fn.params;
  if (!param) return onlyThrows(fn.body) ? undefined : "unnamed";
  if (param.type !== "Identifier") return undefined;
  const used = context.sourceCode
    .getDeclaredVariables(fn.scope ?? fn)
    .some(
      (variable) =>
        variable.name === param.name && variable.references.length > 0
    );
  if (used) return undefined;
  return param.name.startsWith("_") ? "underscore" : "unused";
}

/** 오류 이벤트 처리기를 붙이는 메서드. `x.on("error", 처리기)`의 처리기는 오류를 첫 인수로 받는다. */
const listenerMethods = new Set([
  "on",
  "once",
  "addListener",
  "prependListener",
  "prependOnceListener",
]);
/**
 * 끝날 때 오류(없으면 null)를 첫 인수로 넘기는 마지막 인수 콜백을 받는 호출: child_process의 execFile·exec, 서버·스트림의 close,
 * 쓰기 스트림의 write·end, stream의 pipeline·finished.
 */
const errorFirstCalls = new Set([
  "execFile",
  "exec",
  "close",
  "write",
  "end",
  "pipeline",
  "finished",
]);

/** 호출하는 메서드 이름. `x.catch(...)`와 `x["catch"](...)` 모두 본다. */
function calledMethod(callee) {
  if (callee.type !== "MemberExpression") return undefined;
  if (!callee.computed) return callee.property.name;
  return callee.property.type === "Literal" &&
    typeof callee.property.value === "string"
    ? callee.property.value
    : undefined;
}

/**
 * 오류를 받지 않고 버리면 의도한 처리(파일 없음은 없는 것)와 실수(권한 오류까지 빈 결과로 바꿈)가 코드에서 같아 보인다.
 * 오류 변수가 없는 `catch`, 인자 없는 `.catch` 처리기와 `.then`의 거부 처리기, 오류 이벤트 처리기(`on`·`once` 등의 "error"),
 * 오류를 첫 인수로 넘기는 콜백(`execFile`·`exec`·`close`·`write`·`end`·`pipeline`·`finished`의 마지막 인수), 받고도 쓰지 않는 오류 이름(`_` 포함)을 막는다.
 * 다른 오류를 던지는 한 문장뿐인 처리는 버리는 것이 아니므로 허용한다.
 * 알려진 한계: 이름으로 넘긴 처리기(`.then(settle, settle)`), 기본값·나머지 매개변수로 받는 오류, `void error`처럼 쓰는 척만 하는
 * 처리, 위 목록 밖의 오류 우선 콜백(`fs`의 콜백 등), 글로 넣는 코드(OpenCode plugin·컨테이너 확인 스크립트의
 * 문자열)는 판정하지 않으며 리뷰가 본다. `orIfUnreadable` 콜백 안의 입출력은 `no-io-in-unreadable`이 본다.
 */
const noIgnoredError = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "Disallow dropping an error without naming it or the intent in product code",
    },
    schema: [],
    messages: {
      unnamed: `오류를 받지 않고 버리면 왜 버리는지 보이지 않습니다. 오류를 받아 검사하거나 다시 던지세요. ${ignoredErrorGuide}`,
      underscore: `\`_\`를 붙여 쓰지 않는 오류도 버리는 것입니다. 오류를 받아 검사하거나 다시 던지세요. ${ignoredErrorGuide}`,
      unused: `오류를 받고도 쓰지 않으면 버리는 것입니다. 오류를 검사하거나 원인을 남기거나 다시 던지세요. ${ignoredErrorGuide}`,
    },
  },
  create(context) {
    return {
      CatchClause(node) {
        const messageId = droppedError(context, {
          params: node.param ? [node.param] : [],
          body: node.body,
          scope: node,
        });
        if (messageId) context.report({ node: node.param ?? node, messageId });
      },
      CallExpression(node) {
        const method = calledMethod(node.callee);
        const name =
          method ??
          (node.callee.type === "Identifier" ? node.callee.name : undefined);
        const position = handlerPositions.get(method);
        let handler;
        if (position !== undefined) handler = node.arguments[position];
        else if (
          listenerMethods.has(method) &&
          node.arguments[0]?.type === "Literal" &&
          node.arguments[0].value === "error"
        )
          handler = node.arguments[1];
        else if (errorFirstCalls.has(name)) handler = node.arguments.at(-1);
        if (!handler || !functionTypes.has(handler.type)) return;
        const messageId = droppedError(context, handler);
        if (messageId)
          context.report({ node: handler.params[0] ?? handler, messageId });
      },
    };
  },
};

/** 외부 명령 결과의 성공 여부를 0과 견주는 식이면 실패 쪽이 어느 갈래인지(`"consequent"`·`"alternate"`). `result.status === 0`, `x.code !== 0`. */
function exitComparison(test) {
  if (test.type !== "BinaryExpression") return undefined;
  const sides = [test.left, test.right];
  const zero = sides.find((s) => s.type === "Literal" && s.value === 0);
  const read = sides.find(
    (s) =>
      s.type === "MemberExpression" &&
      !s.computed &&
      (s.property.name === "status" || s.property.name === "code")
  );
  if (!zero || !read) return undefined;
  if (test.operator === "===" || test.operator === "==") return "alternate";
  if (test.operator === "!==" || test.operator === "!=") return "consequent";
  return undefined;
}

/** 빈 결과로 보는 값: `""`, `undefined`, `null`, `false`, `[]`, `{}`. */
function emptyValue(node) {
  if (!node) return true; // return; 값 없음
  if (node.type === "Literal")
    return node.value === "" || node.value === null || node.value === false;
  if (node.type === "Identifier") return node.name === "undefined";
  if (node.type === "ArrayExpression") return node.elements.length === 0;
  if (node.type === "ObjectExpression") return node.properties.length === 0;
  return false;
}

/** 실패 갈래가 빈 결과를 돌려주는 문인가(`return;`, `return ""`, 그것뿐인 블록). */
function returnsEmpty(statement) {
  if (!statement) return false;
  if (statement.type === "BlockStatement")
    return statement.body.length === 1 && returnsEmpty(statement.body[0]);
  return statement.type === "ReturnStatement" && emptyValue(statement.argument);
}

/**
 * 외부 명령이 0이 아닌 코드로 끝난 것을 빈 결과로 접으면, 대상이 없다는 정상 답과 명령 실패(옵션 오류·권한·내부 실패)가 같은 값이 된다(#264 리뷰 STD-1).
 * 종료 코드를 0과 견주고 실패 갈래가 빈 결과(`""`·`undefined`·`null`·`false`·`[]`·`{}`, 값 없는 `return`)인 삼항식과 if 문을 짚는다.
 * 그 명령의 "없음" 계약(예: `ps`·`pgrep`은 출력 없이 1)은 그 코드와 견주거나 이름 붙은 판정 함수로 고르면 통과한다.
 * 알려진 한계: 0과 견준 결과를 바로 돌려주는 식(`return code === 0`), 이름을 바꾼 결과 필드, 여러 조건을 묶은 식은 보지 않는다.
 */
const noSilentExitStatus = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "Disallow folding a non-zero exit of an outside command into an empty result",
    },
    schema: [],
    messages: {
      folded:
        '외부 명령이 0이 아닌 코드로 끝난 것을 빈 결과로 바꿉니다. 대상이 없다는 답과 명령 실패가 같은 값이 됩니다. 그 명령의 "없음" 계약(예: ps·pgrep은 출력 없이 1)만 그 코드나 이름 붙은 판정으로 고르고, 그 밖의 종료 코드와 오류 출력은 원인과 함께 던지거나(확인 호출이면 orIfProbeFailed로) 남기세요.',
    },
  },
  create(context) {
    return {
      ConditionalExpression(node) {
        const failure = exitComparison(node.test);
        if (failure && emptyValue(node[failure]))
          context.report({ node, messageId: "folded" });
      },
      IfStatement(node) {
        const failure = exitComparison(node.test);
        if (failure && returnsEmpty(node[failure]))
          context.report({ node, messageId: "folded" });
      },
    };
  },
};

const unreadableGuide =
  "읽기는 콜백 밖에서 하세요: 데이터 파일은 orIfMissing(없음만 기본값), 실패하면 안전한 결과로 가는 확인 호출(프로세스 조회·연결·이름 풀이·다른 프로그램의 저장소 열기)은 orIfProbeFailed(원인을 report로 남김)로 감싸고, 읽은 값의 해석만 orIfUnreadable로 감쌉니다. 응답 본문은 await res.text()로 받아 끊김을 드러낸 뒤 해석합니다.";

/** 입출력으로 보는 호출 이름의 앞부분. 파일 읽기·쓰기·열기, 명령 실행이다. `*Sync`(동기 입출력)는 따로 본다. */
const ioPrefix =
  /^(read|write|append|open|exists|realpath|copyFile|mkdir|unlink|rename|spawn|execFile|execSync|fork)/;
/** 입출력으로 보는 호출 이름. 파일 상태, 연결·요청·질의, 이름 풀이, 응답 본문 읽기다. */
const ioNames = new Set([
  "stat",
  "lstat",
  "access",
  "rm",
  "fetch",
  "connect",
  "createConnection",
  "request",
  "query",
  "lookup",
  "json",
  "text",
  "arrayBuffer",
  "blob",
  "formData",
]);

/** 호출 대상의 이름들. `fs.realpathSync.native(…)`는 `native`·`realpathSync`, `readFile(…)`은 `readFile`. 맨 앞 객체 이름은 빼고 본다. */
function calleeNames(callee) {
  if (callee.type === "Identifier") return [callee.name];
  const names = [];
  for (let at = callee; at.type === "MemberExpression"; at = at.object) {
    const name = at.computed
      ? at.property.type === "Literal" && typeof at.property.value === "string"
        ? at.property.value
        : undefined
      : at.property.name;
    if (name) names.push(name);
  }
  return names;
}

/** 입출력 호출로 보는 이름이면 그 이름. 정규식의 `exec`와 겹치는 child_process `exec`는 가져온 이름으로 부를 때만 본다. */
function ioCallName(callee) {
  if (callee.type === "Identifier" && callee.name === "exec") return "exec";
  return calleeNames(callee).find(
    (name) => ioNames.has(name) || ioPrefix.test(name) || /Sync$/.test(name)
  );
}

/** contracts의 실패 도구(orIfUnreadable·continueAfterFailure 등)가 있는 파일: failure.ts와 그것을 `export *`로 다시 내보내는 패키지 입구. */
const failureFiles = new Set([
  "packages/contracts/src/failure",
  "packages/contracts/src/index",
]);
/**
 * 식 `node`가 contracts 실패 도구 `name`인가. 이름이 아니라 출처로 본다: 다른 이름으로 가져오기·별칭·모듈 객체의 속성이어도 같고,
 * 같은 이름의 지역 함수는 아니다. 모듈은 경로 철자가 아니라 대상 파일로 판정한다(`targetOf`).
 */
function failureTool(context, node, name) {
  const origin = originOf(context.sourceCode.getScope(node), node);
  return (
    origin?.module !== undefined &&
    origin.path.length === 1 &&
    origin.path[0] === name &&
    failureFiles.has(targetOf(context.filename, origin.module)?.file)
  );
}

/**
 * settled에 넘긴 식 `node` 안(넘긴 함수 안 포함, `await` 아래는 뺌)에서 다음 일을 이은 자리와 그 설명: `then`·`finally`·`catch` 호출, async 함수.
 * 읽은 이름이 settled 인자 안에서만 읽히는 `const`·`let`이면 그 초기값도 본다(함수를 담은 이름은 부른 결과가 아니므로 보지 않는다).
 */
function chainsIn(context, node, seen = new Set()) {
  const found = [];
  walk(node, (inner) => {
    if (awaitedWithin(inner, node)) return;
    if (inner.type === "CallExpression") {
      const method = calledMethod(inner.callee);
      if (method === "then" || method === "finally" || method === "catch")
        found.push({ node: inner, how: `\`${method}\`로` });
    } else if (functionTypes.has(inner.type) && inner.async)
      found.push({ node: inner, how: "async 함수 안에서" });
    else if (inner.type === "Identifier") {
      const variable = resolveName(context.sourceCode, inner);
      const declarator = variable?.defs[0]?.node;
      if (
        variable &&
        !seen.has(variable) &&
        variable.defs.length === 1 &&
        variable.defs[0].type === "Variable" &&
        declarator.id.type === "Identifier" &&
        declarator.init &&
        !functionTypes.has(unwrap(declarator.init).type) &&
        variable.references.every(
          (ref) => ref.init || insideSettled(context, ref.identifier)
        )
      ) {
        seen.add(variable);
        found.push(...chainsIn(context, declarator.init, seen));
      }
    }
  });
  return found;
}

/** `inner`가 `root` 안의 `await` 아래인가. 기다려 끝난 값이라 그 안의 실패는 settled가 아니라 둘러싼 함수로 간다. */
function awaitedWithin(inner, root) {
  for (let node = inner; node; node = node.parent) {
    if (node.type === "AwaitExpression") return true;
    if (node === root) return false;
  }
  return false;
}

/** 이름 `identifier`를 읽은 자리가 settled에 넘긴 식 안인가. */
function insideSettled(context, identifier) {
  for (let node = identifier; node.parent; node = node.parent)
    if (
      node.parent.type === "CallExpression" &&
      node.parent.arguments[0] === node &&
      failureTool(context, node.parent.callee, "settled")
    )
      return true;
  return false;
}

/**
 * `settled`는 실패 처리를 주된 소비자에게 맡기므로, 인자 안에서 이은 일의 실패는 받을 곳 없이 버려진다.
 * 인자 안 어디서든(다른 호출의 인자·넘긴 함수 안·settled만 읽는 변수의 초기값 포함) `then`·`finally`·`catch`와 async 함수를 막는다.
 * 이름으로 부른 함수 안과 다른 곳에서도 읽는 변수는 모양으로 가릴 수 없어 CODING_STANDARDS.md의 지침과 리뷰가 본다.
 */
const noChainedSettled = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "Disallow chaining follow-up work inside the argument of settled, which discards its failure",
    },
    schema: [],
    messages: {
      chained:
        "settled의 인자에서 {{how}} 다음 일을 잇습니다. settled는 실패를 받지 않으므로 이은 일의 실패도 원인 없이 버려집니다. 화면의 저장 성공 뒤 일은 mutate의 onSuccess로, 실패해도 이어갈 일은 continueAfterFailure로 원인을 남기고, 정리는 그 실패가 결과를 기다리는 쪽에 닿게 정리를 붙인 promise를 돌려주세요(CODING_STANDARDS.md#product-code).",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!failureTool(context, node.callee, "settled")) return;
        const [work] = node.arguments;
        if (!work) return;
        for (const { node: chain, how } of chainsIn(context, work))
          context.report({ node: chain, messageId: "chained", data: { how } });
      },
    };
  },
};

/**
 * `orIfUnreadable`은 이미 손에 든 값의 동기 해석·확인 한 단계만 감싼다. 콜백 안의 입출력은 권한·디스크·연결 오류까지 아님·없음으로
 * 바꿔 원인을 지우므로(#246 리뷰 S1, #258 리뷰 STD-1), 콜백 안의 `async`·`await`와 파일 읽기·쓰기, 명령·연결·이름 풀이·응답 본문
 * 읽기 직접 호출을 막는다. lint가 안을 보도록 콜백은 그 자리에 쓰게 한다(이름으로 넘긴 함수는 막는다).
 * 가져온 이름을 바꿔 불러도(`import { orIfUnreadable as parse }`) 본다. 판정은 호출 이름으로 하므로 같은 이름의 순수 함수
 * (`text()`·`request()` 등)도 짚는다. 그런 함수는 콜백 밖에서 부르고 결과만 해석한다.
 * 알려진 한계: 콜백이 부르는 함수 안의 동기 입출력(`orIfUnreadable(() => parseConfig(file), …)`의 `parseConfig`가 `readFileSync`를 부름)은
 * 모양으로 보이지 않으며 리뷰가 본다. 비동기 입출력은 promise를 돌려주므로 타입 검사와 실행 중 거부(`AsyncReadError`)가 막는다.
 */
const noIoInUnreadable = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "Disallow I/O inside the callback of orIfUnreadable, which only wraps one synchronous parse",
    },
    schema: [],
    messages: {
      io: `orIfUnreadable 콜백 안에서 {{name}}을(를) 부릅니다. orIfUnreadable은 이미 손에 든 값의 동기 해석 한 단계만 감쌉니다. 입출력의 실패(권한·디스크·연결)를 아님·없음으로 바꾸면 원인이 사라집니다. ${unreadableGuide}`,
      async: `orIfUnreadable 콜백이 비동기입니다(async·await). orIfUnreadable은 동기 해석만 받고, promise를 받으면 AsyncReadError를 던집니다. 비동기 입출력은 확인 호출이므로 orIfProbeFailed로 원인을 남기거나 없음만 기본값이면 orIfMissing을 쓰세요. ${unreadableGuide}`,
      named: `orIfUnreadable에 콜백을 이름으로 넘깁니다. lint가 콜백 안의 입출력을 볼 수 있도록 해석을 그 자리에 쓰세요(orIfUnreadable(() => JSON.parse(text), undefined)). ${unreadableGuide}`,
    },
  },
  create(context) {
    /** 이 파일에서 orIfUnreadable을 가리키는 지역 이름. */
    const { visitorKeys } = context.sourceCode;
    /** 콜백 몸 전체를 돌며 `await`와 입출력 호출을 짚는다. 안쪽 함수도 본다. */
    const inspect = (node) => {
      if (node.type === "AwaitExpression")
        context.report({ node, messageId: "async" });
      if (node.type === "CallExpression" || node.type === "NewExpression") {
        const name = ioCallName(node.callee);
        if (name) context.report({ node, messageId: "io", data: { name } });
      }
      for (const key of visitorKeys[node.type] ?? []) {
        const child = node[key];
        for (const item of Array.isArray(child) ? child : [child])
          if (item && typeof item.type === "string") inspect(item);
      }
    };
    return {
      CallExpression(node) {
        // 이름이 아니라 출처로 본다: contracts의 orIfUnreadable(이름을 바꿔 가져와도, 별칭·모듈 객체로 불러도). 모듈은 경로
        // 철자가 아니라 대상 파일로 본다(#266 리뷰 SPEC-5): 패키지 이름·하위 입구·상대 경로 어느 것이든 contracts의 failure.ts나
        // 그것을 다시 내보내는 입구(index.ts)면 같다.
        if (!failureTool(context, node.callee, "orIfUnreadable")) return;
        const [read] = node.arguments;
        if (!read) return;
        if (!functionTypes.has(read.type)) {
          context.report({ node: read, messageId: "named" });
          return;
        }
        if (read.async) context.report({ node: read, messageId: "async" });
        inspect(read.body);
      },
    };
  },
};

const chainAlternatives =
  "서로 무관한 정리는 모두 시도하고 실패를 모아 알리세요. 정리마다 catch를 두고 실패를 모아 원래 실패와 함께 던지거나(`AggregateError`로 모으거나 원래 실패를 원인으로 둔 오류에 함께 담음, apps/server/src/app.ts의 실패한 시작 끄기), 스크립트는 자원을 withOwner(@babojubot/process/test-cleanup)의 소유자로 얻거나 attemptAll(@babojubot/contracts)로 모두 시도합니다. 실패를 스스로 기록하고 던지지 않는 정리(실행 시도 폴더의 `remove` 등)끼리는 Promise.all로 함께 시작해 한 번 기다립니다. 동기 정리는 정리마다 continueAfterFailure(@babojubot/contracts)로 실패를 남기고 다음 정리로 갑니다. 앞 단계가 끝나야 안전한 단계(서비스를 닫은 뒤 그 이벤트 흐름이 끝나기를 기다림)는 그 순서를 이름으로 드러낸 함수 하나로 묶습니다.";

/**
 * 실패 경로(`finally`·`catch`의 몸)에서 정리를 차례로 기다리면 앞 정리가 실패한 순간 블록이 끝나 뒤 정리(DB 닫기·폴더 지우기)를
 * 건너뛰고, 그 실패가 원래 실패를 가린다. 판정은 시험의 공용 정리 hook 규칙(`tests/no-skipped-cleanup`)과 같다.
 * - 정리 호출(닫기·끄기·풀기·지우기 이름, 반복 변수의 호출, 정리 하나만 하는 Promise)을 기다린 뒤 같은 블록에 다른 기다림이 이어진다.
 * - 반복문 안에서 정리를 기다린다. 한 번 실패하면 남은 차례를 건너뛴다.
 * - 한 try 본문에 정리 기다림이 둘 이상이거나 try가 정리 반복문 전체를 감싼다. catch로 모아도 같은 try의 뒤 정리를 건너뛴다.
 * 정리마다 따로 catch하는 모양, 서로 다른 갈래(if·else), return·throw 뒤의 문, 끄기 뒤에 폴더 지우기(`removeFolder`)만 이어지는 것은
 * 짚지 않는다. 앞 단계가 끝나야 안전한 단계인지는 모양으로 알 수 없어, 그런 단계는 순서를 이름으로 드러낸 함수 하나로 묶게 한다.
 * 던질 수 있는 동기 정리(`process.kill`·`*Sync`, 시험 규칙 `tests/no-cleanup-in-finally`와 같은 판정)도 같은 연쇄로 본다: 동기
 * 정리 뒤에 다른 정리가 이어지거나, 기다린 정리 뒤에 동기 정리가 이어지거나, 동기 정리를 반복문 안에서 부른다. 정리 하나뿐인 블록은
 * 연쇄가 아니다.
 * 알려진 한계: 블록 안에 정의한 함수와 블록이 부르는 함수의 몸, `.catch()` 처리기, 이름으로 알 수 없는 동기 정리(`child.kill()` 등)는
 * 보지 않으며 리뷰가 본다.
 */
const noCleanupChain = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow running independent cleanups one after another in a finally or catch block",
    },
    schema: [],
    messages: {
      skipped: `finally·catch에서 정리를 차례로 기다리거나 던질 수 있는 동기 정리(process.kill·*Sync)를 다른 정리와 차례로 부릅니다. 앞 정리가 실패하면 거기서 블록이 끝나 뒤 자원(서버·DB·폴더)이 남고, 그 실패가 원래 실패를 가립니다. ${chainAlternatives}`,
      caught: `finally·catch에서 정리 여러 개를 한 try…catch로 감쌉니다. 앞 정리가 실패하면 catch로 넘어가, 실패는 받아도 같은 try의 뒤 정리(반복이면 남은 차례)를 건너뜁니다. 정리마다(반복이면 차례마다) catch를 두세요. ${chainAlternatives}`,
    },
  },
  create(context) {
    const reported = new Set();
    const check = (block) => {
      const found =
        skippedCleanupIn(block, context) ??
        skippedSyncCleanupIn(block, context);
      if (!found || reported.has(found.node)) return;
      reported.add(found.node);
      context.report({ node: found.node, messageId: found.messageId });
    };
    return {
      TryStatement(node) {
        if (node.handler) check(node.handler.body);
        if (node.finalizer) check(node.finalizer);
      },
    };
  },
};

const groupSignalers = new Set(["kill", "killUnlessGone", "processAlive"]);

/**
 * 프로세스 그룹(음수 pid)에 신호를 보내는 일은 하지 않는다(그룹을 끄는 일은 감독 실행기가, 그룹 생존 확인은 packages/process/src/group.ts가 한다). 그룹 끄기는 생존 확인·SIGTERM·유예·
 * SIGKILL·상한 있는 확인이 한 벌이어야 하고, 손으로 짠 복사본은 신호만 보내고 확인 없이 떠나는 빈틈을 되풀이했다(#255 리뷰 SPEC-3·4).
 * `process.kill(-x, …)`, `killUnlessGone(-x, …)`, `processAlive(-x)`처럼 첫 인수가 음수 부호 식인 호출을 짚는다. 음수 값을 변수에 담아
 * 넘기는 호출은 따라가지 않으며 리뷰가 본다.
 */
const noProcessGroupSignal = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "allow signalling a process group (a negative pid) only in the product's process group stop",
    },
    schema: [],
    messages: {
      group:
        "프로세스 그룹(음수 pid)에 직접 신호를 보냅니다. 그룹을 끄는 일은 감독 실행기(packages/process/supervisor)가 그룹을 쥔 채 생존 확인·SIGTERM·유예·SIGKILL·상한 있는 확인까지 합니다. 그룹이 살아 있는지 보는 일(신호 0)은 packages/process/src/group.ts 한곳이 합니다. 프로그램은 launchTree(@babojubot/process)로 띄우고 그 stop()으로 끄세요. 트리 전체가 끝난 것을 확인하지 못하면 던지므로 그 실패를 결과로 다루세요.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name =
          calledMethod(node.callee) ??
          (node.callee.type === "Identifier" ? node.callee.name : undefined);
        const [target] = node.arguments;
        if (
          groupSignalers.has(name) &&
          target?.type === "UnaryExpression" &&
          target.operator === "-"
        )
          context.report({ node, messageId: "group" });
      },
    };
  },
};

/** 번호로 프로세스를 끄는 명령(경로를 떼고 소문자로, `.exe` 없이). */
const killCommands = new Set(["kill", "pkill", "killall", "taskkill"]);
/**
 * 프로세스 패키지(@babojubot/process)의 입구들이 내보내는 함수 가운데 프로그램을 띄우는 것과 그 명령을 받는 자리: `first`는 첫 인수,
 * `option`은 첫 인수 객체의 `command` 튜플 첫 원소, `ownerOption`은 소유자 뒤 둘째 인수 객체의 `command` 튜플 첫 원소. 패키지의 어느 입구든 함수를 새로 내보내면 이 표나 `processNonLaunchers`에 넣어야
 * 한다(scripts/script-lint-rules.test.mjs가 package.json `exports`의 모든 입구가 내보내는 함수를 견주고, 표에 남은 낡은 이름도
 * 잡는다). 그래야 새 실행 입구가 번호 신호 판정에서 빠지지 않는다.
 */
export const processLaunchers = new Map([
  ["launchTree", "option"],
  ["runTree", "option"],
  ["runCommand", "first"],
  // 시험 도움(`/test-support`): 확인 명령을 띄운다.
  ["commandFailure", "first"],
  // 시험 도움(`/test-cleanup`): 하위 프로그램을 띄우는 프로그램을 소유자의 트리 실행으로 끝까지 돌린다.
  ["ownedTreeRun", "ownerOption"],
]);
/**
 * 프로세스 패키지가 내보내지만 프로그램을 띄우지 않는 함수: 실패 형(띄우기 거절, 트리 끄기의 실패, 시한 초과, 시험 도움마다의 실패), 준비·조회(실행기 준비, 띄운 자식 받기, 그룹·표식·시작 시각 조회, 실행기에
 * 청하는 정리), 폴더 지우기, 시험 도움(정리·기다림·시계·환경 확인, 띄운 자식의 끝 기다리기와 끄기, 연결을 쥔 시험 프로그램의 시작 문장과 정리, 다른 프로세스가 알린 번호 확인,
 * 시험이 만든 소켓·요청·listener의 소유와 닫힘 확인, 시험이 시작하는 실행(넘긴 함수가 띄운다)의 소유와 취소, 시험이 시작한 실제 일 하나의 소유와 기다림, 파일 시스템 경계 대역의 경로 바꿔치기, 제품 호출에 시험의 무장을 묶기, 진단 로그의 원인 코드 읽기, 실패를 그 class로 견주는 비교 값과 그 판정·실패 나무 펼치기).
 */
export const processNonLaunchers = [
  "prepareSupervisor",
  "requireSupervisor",
  "TreeLaunchRefused",
  "TreeStopFailure",
  "TimeoutFailure",
  "TestResourceFailure",
  "TestResourceMisuse",
  "DeadlineFailure",
  "ReadyLineFailure",
  "RequiredTestFailure",
  "NotAProcessNumber",
  "ProcessCheckFailure",
  "TestAcquireFailure",
  "SwapAlreadyArmed",
  "CallArmingEnded",
  "boundChild",
  "psField",
  "listenAttempt",
  "groupAlive",
  "identity",
  "members",
  "holdsLease",
  "processStartTicks",
  "cleanThroughSupervisor",
  "removeFolder",
  "removeFolderWithin",
  "folderCleanup",
  "processAlive",
  "killUnlessGone",
  "lifelineHolder",
  "ownedConnect",
  "acquireListener",
  "acquireClosable",
  "acquireRun",
  "ownedTreeRunMs",
  "ownedTreeRunOwner",
  "awaitedLater",
  "acquireLifelines",
  "testFolders",
  "drivenTestFolders",
  "withOwner",
  "ownedStep",
  "ownedSpy",
  "exited",
  "killAndWait",
  "readyLine",
  "untilExited",
  "within",
  "withinDeadline",
  "pollUntil",
  "pollWithin",
  "manualClock",
  "permissionDenial",
  "fileLinks",
  "probeEnvironment",
  "reportedPid",
  "armSwap",
  "swapAfter",
  "callArming",
  "callAttribution",
  "insideFolder",
  "realPlace",
  "loggedCauses",
  "loggedCodes",
  "failureOf",
  "sameAs",
  "isFailureOf",
  "failureShape",
  "failureNodes",
];
/** child_process·cross-spawn에서 프로그램을 띄우는 함수와 그 명령을 받는 자리(`line`은 명령줄 문자열 하나). */
const nodeLaunchers = new Map([
  ["module:child_process:spawn", "first"],
  ["module:child_process:spawnSync", "first"],
  ["module:child_process:execFile", "first"],
  ["module:child_process:execFileSync", "first"],
  ["module:child_process:fork", "first"],
  ["module:child_process:exec", "line"],
  ["module:child_process:execSync", "line"],
  ["module:cross-spawn:", "first"],
  ["module:cross-spawn:spawn", "first"],
  ["module:cross-spawn:sync", "first"],
]);
/** 식이 문자열 리터럴(또는 바꿀 자리 없는 템플릿)이면 그 값. */
const stringOf = (node) =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : node?.type === "TemplateLiteral" && node.expressions.length === 0
      ? node.quasis[0].value.cooked
      : undefined;
/** 실행 파일 이름: 경로를 떼고 소문자로, Windows의 `.exe`를 뗀다(`/bin/kill`, `C:\\…\\taskkill.exe`). */
const commandName = (file) =>
  file
    .split(/[\\/]/)
    .at(-1)
    .toLowerCase()
    .replace(/\.exe$/, "");
/** 실행 입구 호출이 받는 명령의 실행 파일(문자열로 적힌 것만). */
function launchedCommand(kind, args) {
  if (kind === "first") return stringOf(args[0]);
  if (kind === "line") return stringOf(args[0])?.trim().split(/\s+/)[0];
  const options = kind === "ownerOption" ? args[1] : args[0];
  if (options?.type !== "ObjectExpression") return undefined;
  const command = options.properties.find(
    (property) =>
      property.type === "Property" &&
      !property.computed &&
      ((property.key.type === "Identifier" &&
        property.key.name === "command") ||
        stringOf(property.key) === "command")
  );
  return command?.value.type === "ArrayExpression"
    ? stringOf(command.value.elements[0])
    : undefined;
}
/** 호출이 실행 입구면 그 명령을 받는 자리(출처로 판정: 별칭·이름을 바꾼 가져오기·모듈 객체도 같다). */
function launcherKind(context, callee) {
  const origin = originOf(context.sourceCode.getScope(callee), callee);
  if (!origin || origin.global !== undefined) return undefined;
  const name = `module:${origin.module}:${origin.path.join(".")}`;
  if (nodeLaunchers.has(name)) return nodeLaunchers.get(name);
  // 프로세스 패키지의 실행 입구: 다른 패키지는 패키지 이름으로, 패키지 안은 정의한 파일(상대 경로)로 가져온다.
  const target = targetOf(context.filename, origin.module);
  if (
    target?.package?.name !== "@babojubot/process" ||
    origin.path.length !== 1
  )
    return undefined;
  return processLaunchers.get(origin.path[0]);
}
/**
 * 번호(pid)로 신호를 보내는 일은 감독 실행기(Rust, packages/process/supervisor)만 한다(#268 PR 2). 실행기는 표식이나 시작 시각을
 * 확인한 바로 그 프로세스에만 신호한다(Linux pidfd, Windows 프로세스 핸들, macOS 신호 직전 시작 시각 재확인). 서버가 찾은 번호에
 * 나중에 신호하면 그 사이 번호가 다른 프로그램에 다시 주어질 수 있다(재시작 복구의 그룹 끄기·`taskkill /PID`, 서버 쪽 표식 정리가
 * 그랬다). 제품 코드에서 `process.kill(번호, 신호)`(신호를 빼면 SIGTERM, 별칭으로 불러도 출처로 본다)와, 실행 입구(child_process·
 * cross-spawn, 프로세스 패키지의 `processLaunchers`)에 번호로 끄는 명령(`kill`·`pkill`·`killall`·`taskkill`, 경로·`.exe`를 떼고 본다)을
 * 넘기는 호출을 짚는다. 신호 0(살아 있는지 보기)과 자식 객체의 `kill()`(번호가 아니라 그 자식의 핸들)은 짚지 않는다. 명령 이름을
 * 변수에 담아 넘기는 호출은 따라가지 않으며 리뷰가 본다(#283 외부 리뷰 1회차 STD-1).
 */
const noNumberSignal = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "leave signalling a process by its number to the supervisor, which holds the process it checked",
    },
    schema: [],
    messages: {
      signal:
        "번호(pid)로 프로세스에 신호를 보냅니다. 찾은 번호에 나중에 신호하면 그 사이 번호가 다른 프로그램에 다시 주어질 수 있습니다. 번호로 끄는 일은 감독 실행기가 표식이나 시작 시각을 확인한 바로 그 프로세스에만 합니다(Linux pidfd, Windows 프로세스 핸들). 띄운 트리는 launchTree(@babojubot/process)가 돌려준 stop()으로, 서버와 실행기가 함께 죽은 뒤의 남은 프로그램은 재시작 복구의 cleanThroughSupervisor(@babojubot/process/recovery)로 끄세요. 살아 있는지만 볼 때는 신호 0을 씁니다.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const { callee, arguments: args } = node;
        if (originName(context.sourceCode, callee) === "global:process.kill") {
          const signal = args[1];
          const probe = signal?.type === "Literal" && signal.value === 0;
          if (!probe) context.report({ node, messageId: "signal" });
          return;
        }
        const kind = launcherKind(context, callee);
        const command = kind && launchedCommand(kind, args);
        if (command !== undefined && killCommands.has(commandName(command)))
          context.report({ node, messageId: "signal" });
      },
    };
  },
};

const asyncLaunchers = new Set(["spawn", "fork", "exec", "execFile"]);
const crossSpawn = "cross-spawn";
const launchAlternatives =
  "오래 도는 자식은 공용 실행으로 띄우세요: launchTree(@babojubot/process, 그 패키지 안은 launch.ts)가 띄우면서 그 트리를 끄는 stop()을 함께 돌려줍니다(Linux·macOS는 프로세스 그룹과 표식, Windows는 묶음). 끝까지 돌릴 짧은 명령은 runTree가 상한·취소에서 트리를 끄고 확인합니다. 결과를 기다려도 되는 짧은 명령은 timeout을 둔 동기 실행(execFileSync·spawnSync)을 씁니다. 트리를 끄면 안 되는 실행(그 자체가 데몬을 띄움)만 eslint.config.js의 launchOwners에 이유와 함께 올립니다.";

/** 가져오는 곳이 child_process인가, cross-spawn인가. */
const launchModule = (source) =>
  childProcess.has(source)
    ? "child_process"
    : source === crossSpawn
      ? crossSpawn
      : undefined;

/** 호출·읽기에 쓴 속성 이름. 계산한 이름이면 `undefined`, 문자열 그대로면 그 값. */
function propertyName(member) {
  if (!member.computed) return member.property.name;
  return member.property.type === "Literal" &&
    typeof member.property.value === "string"
    ? member.property.value
    : undefined;
}

/**
 * 오래 도는 자식을 child_process(`spawn`·`fork`·`exec`·`execFile`)나 cross-spawn(비동기 기본 함수·`spawn`)으로 직접 띄우는 것을 막는다.
 * 직접 띄우면 끄기를 따로 짜야 하고, 그 복사본이 신호만 보내고 떠나기·대표만 기다리기·Windows에서 아무것도 끄지 않기를 되풀이했다
 * (#255, #262). 이름 그대로·바꿔 가져오기, 모듈 객체(`* as cp`·기본 가져오기)에서 읽기, 다시 내보내기, 문자열 경로의 dynamic import,
 * `require`·`getBuiltinModule`로 불러오기를 본다. 동기 실행(`*Sync`, cross-spawn `.sync`)은 막지 않는다(상한은 `sync-command-timeout`).
 * 알려진 한계: 계산한 경로의 dynamic import, 모듈 객체를 다른 변수·함수로 넘긴 뒤의 호출은 따라가지 않는다.
 */
const noDirectLaunch = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "launch long-running children only through the shared launch that returns their stop",
    },
    schema: [],
    messages: {
      direct: `{{name}}으로 자식을 직접 띄웁니다. 띄우기와 끄기를 따로 짜면 끄기가 띄운 방법과 맞지 않습니다(Windows에서 아무것도 끄지 않음, 새 세션으로 나간 자식을 놓침, 신호만 보내고 떠남). ${launchAlternatives}`,
      loaded: `{{name}}을 import 밖에서 불러오면 무엇을 쓰는지 lint가 따라가지 못합니다. ${launchAlternatives}`,
    },
  },
  create(context) {
    /**
     * 식이 실행 모듈의 모듈 객체(child_process 이름공간·기본 가져오기, cross-spawn의 기본 함수)면 그 모듈. 이름이 아니라 출처로 본다
     * (별칭으로 받아도 같고, 같은 이름의 매개변수는 아니다).
     */
    const moduleObject = (node) => {
      const origin = originOf(context.sourceCode.getScope(node), node);
      if (!origin?.module || !launchModule(origin.module)) return undefined;
      const module = launchModule(origin.module);
      return origin.path.length === 0 ||
        (module === crossSpawn &&
          origin.path.length === 1 &&
          origin.path[0] === "default")
        ? module
        : undefined;
    };
    const report = (node, name, messageId = "direct") =>
      context.report({ node, messageId, data: { name } });
    const banned = (module, name) =>
      module === crossSpawn
        ? name === "spawn" || name === "default"
        : asyncLaunchers.has(name);
    const sites = importSites(context, (site) => {
      const module = launchModule(site.source);
      if (!module || site.kind === "resolve" || site.typeOnly) return;
      if (site.kind === "dynamic")
        return report(site.node, `${site.source}의 dynamic import`, "loaded");
      if (site.kind === "require")
        return report(site.node, `${site.loader}("${site.source}")`, "loaded");
      if (site.kind === "export" && site.names.some((n) => n.imported === "*"))
        return report(site.node, `${site.source}의 export *`);
      // 모듈 객체로 받은 것은 그것을 부르거나 읽는 자리에서 본다(아래).
      for (const name of site.names)
        if (
          !name.typeOnly &&
          name.imported !== "*" &&
          !(site.kind === "import" && name.imported === "default") &&
          banned(module, name.imported)
        )
          report(name.node, `${site.source}의 ${name.imported}`);
    });
    return combineVisitors(sites, {
      CallExpression(node) {
        const { callee } = node;
        // cross-spawn의 기본 함수 자체를 부른다(`spawn(...)`).
        if (moduleObject(callee) === crossSpawn) report(node, `${crossSpawn}`);
      },
      MemberExpression(node) {
        const module = moduleObject(node.object);
        if (!module) return;
        const where = context.sourceCode.getText(node.object);
        const name = propertyName(node);
        if (name === undefined) report(node, `${where}[…]`);
        else if (banned(module, name)) report(node, `${where}.${name}`);
      },
      // 모듈 객체(별칭 포함)를 구조 분해해 꺼내도 같다(`const { spawn } = cp`, #266 리뷰 SPEC-7). 불러오는 호출의 구조 분해는
      // 가져오는 자리(위)가 본다.
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern" || !node.init) return;
        const value =
          node.init.type === "AwaitExpression" ? node.init.argument : node.init;
        if (
          value.type === "CallExpression" ||
          value.type === "ImportExpression"
        )
          return;
        const module = moduleObject(node.init);
        if (!module) return;
        const where = context.sourceCode.getText(node.init);
        for (const property of node.id.properties) {
          if (property.type !== "Property") {
            report(property, `${where}의 나머지`);
            continue;
          }
          const name = propertyName({
            computed: property.computed,
            property: property.key,
          });
          if (name === undefined) report(property, `${where}[…]`);
          else if (banned(module, name)) report(property, `${where}.${name}`);
        }
      },
    });
  },
};

/** 실행 경계가 막는 모듈: 프로그램을 띄우는 모듈과, import 검사를 거치지 않고 모듈을 불러오는 길이 있는 node:module. */
const boundaryLaunchers = new Set([
  "child_process",
  "node:child_process",
  "cross-spawn",
]);
const boundaryLoaders = new Set(["module", "node:module"]);
/** 이 규칙이 보는 불러오기. createRequire가 만든 함수와 getBuiltinModule은 그 함수를 얻는 길(node:module, getBuiltinModule)을 막아 알린다. */
const boundaryLoadersSeen = new Set([
  "import",
  "export",
  "import()",
  "require",
  "import =",
]);

/**
 * 격리 실행의 환경과 오류 처리, 띄우기와 끄기의 짝을 한 곳이 맡도록, 패키지 안에서 정해진 파일만 프로그램을 띄운다(eslint.config.js의
 * launchBoundary가 패키지마다 소유 파일을 빼고 건다). child_process·cross-spawn과 node:module을 가져오는 모든 자리를 공용 가져오기
 * 판정(scripts/eslint-imports.mjs)으로 본다: 정적 import·re-export·문자열 dynamic import·require·TS import-equals. 타입만 가져오는
 * 것은 그대로 둔다. `message`는 그 패키지에서 띄우는 길이다. 가져오기 검사를 피하는 문법(계산한 경로의 import, getBuiltinModule,
 * process의 계산한 이름)은 설정의 no-restricted-syntax가 막는다.
 */
const launchBoundary = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "launch programs only from the listed owner files of a package, whatever way the launcher module is loaded",
    },
    schema: [
      {
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"],
        additionalProperties: false,
      },
    ],
    messages: {
      launch: "{{source}}: {{message}}",
      loader:
        "{{source}}: node:module은 createRequire·Module._load처럼 import 검사를 거치지 않고 모듈을 불러오는 길이 있어 child_process 금지를 피합니다. 패키지는 import로 가져오세요. {{message}}",
    },
  },
  create(context) {
    const { message } = context.options[0];
    return importSites(context, (site) => {
      if (site.typeOnly || !boundaryLoadersSeen.has(site.loader)) return;
      const messageId = boundaryLaunchers.has(site.source)
        ? "launch"
        : boundaryLoaders.has(site.source)
          ? "loader"
          : undefined;
      if (messageId)
        context.report({
          node: site.node,
          messageId,
          data: { source: site.source, message },
        });
    });
  },
};

/**
 * 실행 소유 파일에서 Node.js의 시한에 끝을 맡기는 비동기 실행을 막는다. 비동기 `execFile`·`exec`는 시한에 신호만 보내고 출력이 닫히기를
 * 기다려, 신호를 무시하거나 출력을 물려받은 자손이 남으면 끝나지 않는다. `spawn`·`fork`의 `timeout`도 신호만 보낸다(#262).
 * 짧은 명령은 runCommand·boundChild(@babojubot/process, 시한에 SIGKILL과 끝 보장), 트리를 끌 명령은 runTree를 쓴다.
 * 알려진 한계: 모듈 객체를 다른 변수로 넘긴 뒤의 호출, 옵션을 변수로 넘긴 `spawn`의 `timeout`은 보지 않는다.
 */
const boundedCommand = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "end short commands at their time limit instead of leaving it to Node's timeout signal",
    },
    schema: [],
    messages: {
      callback:
        "비동기 {{name}}은 시한에 신호만 보내고 출력이 닫히기를 기다립니다. 신호를 무시하거나 출력을 물려받은 자손이 남으면 끝나지 않습니다. 짧은 명령은 runCommand(@babojubot/process, 그 패키지 안은 bounded-command.ts)로 돌려 시한에 SIGKILL로 끝내고 끝을 보장하세요. 트리를 끌 명령은 runTree(@babojubot/process)를 씁니다.",
      timeout:
        "{{name}}의 timeout은 시한에 신호만 보내고 끝을 보장하지 않습니다. timeout 없이 띄우고 boundChild(@babojubot/process의 bounded-command.ts)로 시한에 SIGKILL을 보내고 끝을 기다리세요.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        // 이름이 아니라 출처로 본다: child_process의 비동기 실행(이름을 바꿔 가져와도, 별칭·모듈 객체로 불러도).
        const name = /^module:child_process:(spawn|fork|exec|execFile)$/.exec(
          originName(context.sourceCode, node.callee) ?? ""
        )?.[1];
        if (!name) return;
        if (name === "execFile" || name === "exec")
          return context.report({
            node,
            messageId: "callback",
            data: { name },
          });
        if (node.arguments.some(hasTimeout))
          context.report({ node, messageId: "timeout", data: { name } });
      },
    };
  },
};

/**
 * 영역마다 runtime·프로세스 패키지·db에서 가져올 수 있는 입구를 묶는다(#262, #266). `packages`는 패키지 이름마다 이 자리에서 가져와도
 * 되는 입구(패키지 이름 경로)의 목록이고, 빈 목록이면 그 패키지를 가져오지 않는다. 입구는 대상 파일로 판정해 자기 패키지 안에서
 * 자기 이름이나 상대 경로로 입구 파일을 가져와도 같다. 다른 패키지 안을 상대 경로로 가리키는 것과 내보내지 않은 하위 경로는
 * product/package-entry-only가 함께 본다. 가져오는 자리는 공용 판정
 * (scripts/eslint-imports.mjs)이 정한다: import·export·dynamic import·`require`·createRequire가 만든 함수·`.resolve`.
 */
const importScopeAlternatives =
  "프로세스 띄우기·끄기와 짧은 명령은 @babojubot/process(launchTree·runTree·runCommand), 시험의 정리 도움은 @babojubot/process/test-cleanup·/remove-folder·/lifelines·/testing에 있습니다. 그룹 끄기·표식 정리 입구(@babojubot/process/recovery)는 runtime의 재시작 복구만 씁니다. 다른 곳은 띄울 때 launchTree가 돌려준 stop()으로 끕니다(docs/architecture.md 패키지 구성).";
const packageImportScope = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "allow only the listed entry points of runtime and the process package outside them",
    },
    schema: [
      {
        type: "object",
        properties: {
          packages: {
            type: "object",
            additionalProperties: { type: "array", items: { type: "string" } },
          },
          why: { type: "string" },
        },
        required: ["packages", "why"],
        additionalProperties: false,
      },
    ],
    messages: {
      outside: `{{source}}: {{why}} 이 자리에서 {{name}}은 {{allowed}}만 가져옵니다. ${importScopeAlternatives}`,
      none: `{{source}}: {{why}} 이 자리에서는 {{name}}을 가져오지 않습니다. ${importScopeAlternatives}`,
    },
  },
  create(context) {
    const { packages, why } = context.options[0];
    /**
     * 범위 안 패키지의 입구를 가리키면 그 패키지와 입구(패키지 이름 경로), 아니면 undefined. 경로 철자가 아니라 대상으로 본다
     * (공용 판정의 `targetOf`, #266 리뷰 SPEC-6): 자기 패키지 이름·상대 경로·확장자 없는 철자가 같은 입구 파일이면 같은 판정이고,
     * 자기 패키지 안이어도 그렇다. 입구가 아닌 안쪽 파일(입구가 다시 내보내는 모듈 포함)은 이 규칙이 보지 않는다(다른 패키지
     * 안쪽은 package-entry-only가 본다).
     */
    const target = (source) => {
      const found = targetOf(context.filename, source);
      if (!found?.package || !Object.hasOwn(packages, found.package.name))
        return undefined;
      if (found.entry === undefined) return undefined;
      const { name } = found.package;
      return {
        name,
        entry: found.entry === "." ? name : `${name}${found.entry.slice(1)}`,
      };
    };
    const check = (node, source) => {
      const found = target(source);
      if (!found || packages[found.name].includes(found.entry)) return;
      const allowed = packages[found.name];
      context.report({
        node,
        messageId: allowed.length ? "outside" : "none",
        data: { source, why, name: found.name, allowed: allowed.join(", ") },
      });
    };
    return importSites(context, (site) => check(site.node, site.source));
  },
};

const entryNames = (pkg) =>
  pkg.entries.length
    ? pkg.entries
        .map((entry) =>
          entry === "." ? pkg.name : `${pkg.name}${entry.slice(1)}`
        )
        .join(", ")
    : "없음";

/**
 * 다른 workspace 패키지는 그 package.json의 `exports`가 내보낸 입구로만, 패키지 이름으로 가져온다(#266). 다른 패키지 폴더 안을
 * 가리키는 상대 경로(입구 파일 포함)와 내보내지 않은 하위 경로를 막는다. 같은 패키지 안의 상대 경로와 저장소 밖 라이브러리는 보지
 * 않는다. 선례: import-x `no-relative-packages`(다른 패키지를 상대 경로로)·`no-internal-modules`(안쪽 모듈), Node.js `exports`
 * (내보내지 않은 하위 경로는 ERR_PACKAGE_PATH_NOT_EXPORTED). 가져오는 자리는 공용 판정(scripts/eslint-imports.mjs)이 정한다:
 * import·export·dynamic import·`require`·createRequire가 만든 함수·`.resolve`(상대 경로는 이 파일 기준으로 푼다). 계산한 경로는
 * 보지 않는다.
 */
const packageEntryOnly = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "import other workspace packages only by name through the entries their package.json exports",
    },
    schema: [],
    messages: {
      relative:
        "{{source}}: 다른 패키지({{name}})의 폴더 안을 상대 경로로 가져옵니다. 그 패키지 안을 바꿀 때 함께 깨지고, 패키지 경계를 넘는 모양이 퍼집니다. 패키지 이름으로 그 package.json exports의 입구({{entries}})에서 가져오세요. 필요한 것이 입구에 없으면 그 패키지 exports에 의미 있는 입구를 더합니다(시험 전용이면 시험 입구로). docs/architecture.md 패키지 구성",
      unexported:
        "{{source}}: {{name}}이 package.json exports로 내보내지 않은 하위 경로입니다. 내보낸 입구({{entries}})에서 가져오세요. 필요한 것이 입구에 없으면 그 패키지 exports에 의미 있는 입구를 더합니다(시험 전용이면 시험 입구로). docs/architecture.md 패키지 구성",
    },
  },
  create(context) {
    const file = repositoryPath(context.filename);
    const own = workspacePackages.find((pkg) =>
      file.startsWith(`${pkg.folder}/`)
    );
    const check = (node, source) => {
      const target = targetOf(context.filename, source);
      if (!target?.package) return;
      const data = {
        source,
        name: target.package.name,
        entries: entryNames(target.package),
      };
      if (target.relative) {
        if (target.package !== own)
          context.report({ node, messageId: "relative", data });
        return;
      }
      // 자기 패키지도 이름으로 적으면 exports에 있는 입구만 닿는다(Node.js self-reference).
      if (!target.exported)
        context.report({ node, messageId: "unexported", data });
    };
    return importSites(context, (site) => check(site.node, site.source));
  },
};

/** 노드 아래(안쪽 함수 포함)를 차례로 돈다. `parent`는 따라가지 않는다. */
function walk(node, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === "parent") continue;
    const value = node[key];
    if (Array.isArray(value)) for (const item of value) walk(item, visit);
    else if (value && typeof value.type === "string") walk(value, visit);
  }
}

/** 식 안 어디에든(감싼 오류·객체·배열·템플릿·안쪽 함수 포함) `names` 중 하나를 읽는가. 속성 이름 자리는 빼고 본다. */
function mentions(node, names) {
  let found = false;
  walk(node, (inner) => {
    if (found || inner.type !== "Identifier" || !names.has(inner.name)) return;
    const parent = inner.parent;
    const propertyName =
      (parent?.type === "MemberExpression" &&
        parent.property === inner &&
        !parent.computed) ||
      (parent?.type === "Property" &&
        parent.key === inner &&
        !parent.computed &&
        !parent.shorthand);
    if (!propertyName) found = true;
  });
  return found;
}

/**
 * 모으는 호출에서 넣는 값 자리: 배열의 `push`·`unshift`는 모든 인수, `splice`는 셋째부터, Map의 `set`·Set의 `add`는 모든 인수.
 */
const insertedArguments = (call) => {
  if (call.callee.type !== "MemberExpression" || call.callee.computed)
    return [];
  switch (call.callee.property.name) {
    case "push":
    case "unshift":
    case "set":
    case "add":
      return call.arguments;
    case "splice":
      return call.arguments.slice(2);
    default:
      return [];
  }
};

/** 부른 함수 이름(`continueAfterFailure(…)`)이나 메서드 이름(`.catch(…)`). */
const calleeName = (callee) =>
  callee.type === "Identifier" ? callee.name : calledMethod(callee);

/**
 * 호출이 실패 처리기를 받는 자리면 그 인수: `.catch(처리기)`, `.then(_, 처리기)`, `continueAfterFailure(일, 처리기)`,
 * `.on("error", 처리기)`·`.once("error", 처리기)`.
 */
function failureHandlerArgument(call, context) {
  // contracts의 continueAfterFailure(일, 처리기)를 먼저 출처로 본다. 부르는 모양(이름 바꾼 가져오기·별칭·이름공간 속성·구조 분해)과
  // 무관하다(#266 리뷰 SPEC-8: 이름공간 속성이면 아래 메서드 분기가 먼저 돌아가 놓쳤다).
  if (failureTool(context, call.callee, "continueAfterFailure"))
    return call.arguments[1];
  const name = calleeName(call.callee);
  if (call.callee.type === "MemberExpression") {
    const position = handlerPositions.get(name);
    if (position !== undefined) return call.arguments[position];
    if (
      (name === "on" || name === "once") &&
      call.arguments[0]?.type === "Literal" &&
      call.arguments[0].value === "error"
    )
      return call.arguments[1];
    return undefined;
  }
  return undefined;
}

/** 이름이 가리키는 변수. 찾지 못하면 undefined. */
function resolveName(sourceCode, identifier) {
  for (
    let scope = sourceCode.getScope(identifier);
    scope;
    scope = scope.upper
  ) {
    const variable = scope.set.get(identifier.name);
    if (variable) return variable;
  }
  return undefined;
}

/** 처리기 자리의 값이 함수면 그 함수. 이름이면 같은 파일에서 그 이름으로 정의한 함수(`function f`·`const f = () => …`)를 찾는다. */
function handlerFunction(sourceCode, node) {
  if (!node) return undefined;
  if (functionTypes.has(node.type)) return node;
  if (node.type !== "Identifier") return undefined;
  const definition = resolveName(sourceCode, node)?.defs[0]?.node;
  if (definition?.type === "FunctionDeclaration") return definition;
  if (
    definition?.type === "VariableDeclarator" &&
    definition.init &&
    functionTypes.has(definition.init.type)
  )
    return definition.init;
  return undefined;
}

const encloses = (outer, inner) =>
  outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1];

/** 대입·증감 뒤 같은 처리기 안에서 반드시 다시 던지는가(감싼 문장 목록에서 그 문장 뒤에 `throw`가 있다). 그 실패는 이어지지 않는다. */
function rethrownAfter(node, handler) {
  for (let current = node; current && current !== handler;) {
    const parent = current.parent;
    if (parent?.type === "BlockStatement") {
      const after = parent.body.slice(parent.body.indexOf(current) + 1);
      if (after.some((statement) => statement.type === "ThrowStatement"))
        return true;
    }
    current = parent;
  }
  return false;
}

/**
 * 실패를 모으는 일을 직접 짜지 않는다. "모두 시도하고 실패를 모아 알리기"를 다시 짜는 두 모양을 본다. 같은 일을 하는 도구가 이름만
 * 달리 여럿 생겼고(#263 외부 리뷰 1회차 뒤), 손으로 짠 모으기가 앞 실패에 뒤 정리를 건너뛰거나 실패를 놓쳤다.
 * `attemptAll`(던짐)·`attemptEach`(실패 목록)·`combinedFailure`(목록을 하나로, `@babojubot/contracts`의 failure.ts)를 쓴다. 문맥을 더한
 * 오류는 그 단계 안에서 던진다.
 *
 * 실패 처리기는 `catch` 절, `.catch`·`.then`의 거부 처리기, `continueAfterFailure`의 처리기, `"error"` 이벤트 처리기다. 이름으로 넘긴
 * 처리기(`.catch(fail)`)와 `catch` 안에서 받은 오류를 넘겨 부르는 함수(`keep(error)`)는 같은 파일의 그 함수 본문을 본다.
 * - `collected`: 받은 오류를 넣는 값 안 어디에든 담아(감싼 `new Error(…, { cause })`, 객체·배열·템플릿, 그것으로 만든 지역 이름)
 *   모은다. 넣는 방법은 `push`·`unshift`·`splice`·Map의 `set`·Set의 `add`와 계산한 자리 대입(`failures[i] = …`)이다.
 * - `flagged`: 처리기 밖에서 만든 같은 변수·속성을 실패 처리 자리 둘 이상에서 바꾼다(실패 표시 `failed = true`, 셈 `problems++`,
 *   이어 붙이기 `report += …`). 한 처리기를 여러 자리에 넘겨도 자리마다 센다. 바꾼 뒤 반드시 다시 던지는 대입은 실패가 이어지지
 *   않으므로 세지 않는다. 한 자리에서 갈래마다 대입하는 결과 기록(`outcome = "failed"`)은 한 자리다.
 * - `combined`: `AggregateError`를 직접 만든다(본문 실패와 정리 실패를 손으로 묶기). 묶기는 `combinedFailure` 한 곳이 한다.
 * 알려진 한계: 본문 실패를 처리기 밖 변수에 담아 두고 뒤 단계의 실패를 로그로만 남기거나 버리는 모양은 보지 않는다. 한 실패의 결과를
 * 값으로 넘기는 한 번 기록(시작 줄 해석 실패, 알림 결과, 실행 결과)과 모양이 같아, 받은 오류를 처리기 밖 변수에 담는 22자리 중 진짜
 * 모으기는 3자리였다(CODING_STANDARDS.md#product-code).
 */
const noFailureCollecting = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "collect failures only through attemptAll, attemptEach and combinedFailure",
    },
    schema: [],
    messages: {
      collected:
        "받은 오류를 배열·Map·Set에 모아 '모두 시도하고 실패를 모아 알리기'를 직접 짭니다(감싼 오류, 이름 붙은 처리기도 같습니다). 서로 독립인 단계는 attemptAll(던짐)·attemptEach(실패 목록을 돌려줌), 모은 실패를 하나로 만들기는 combinedFailure(@babojubot/contracts)를 쓰세요. 문맥을 더할 오류는 그 단계 안에서 던지고, 단계가 값을 내야 하면 그 단계 안에서 바깥 변수에 담습니다.",
      flagged:
        "실패 처리 자리 {{count}}곳(줄 {{lines}})에서 같은 바깥 값 `{{name}}`을 바꿔 실패를 표시·셈·이어 붙여 모읍니다. 서로 독립인 단계는 attemptEach로 돌려 돌려받은 실패 목록으로 판단하고(남길 진단은 목록을 돌며 한 번씩), 던져야 하면 attemptAll, 원래 실패와 묶기는 combinedFailure(@babojubot/contracts)를 쓰세요. 단계마다 다른 문구는 그 단계 안에서 감싸 던집니다.",
      combined:
        "AggregateError를 직접 만들어 실패를 손으로 묶습니다. 서로 독립인 단계의 실패만 알리면 attemptAll, 원래 실패와 정리 실패를 함께 알리려면 정리를 attemptEach로 돌려 combinedFailure([원래 실패, ...정리 실패], 문구, { cause: 원래 실패 })로 던지세요(@babojubot/contracts). 묶는 곳이 하나여야 문구 모양(목록을 펼치지 않는 출력에서도 모든 실패가 보임)이 같습니다.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    const reported = new Set();
    const report = (node, messageId, data) => {
      if (reported.has(node)) return;
      reported.add(node);
      context.report({ node, messageId, data });
    };
    /** 실패 처리 자리: `{ owner, body, at }`. owner 밖에서 만든 값만 바깥 값이다. */
    const points = [];
    const checked = new Set();
    /** 넣는 곳(`failures.push`의 `failures`)이 처리기(`owner`) 밖에서 만든 값인가. `this`·호출 결과에서 시작하면 밖으로 본다. */
    const outside = (target, owner) => {
      let root = target;
      while (root.type === "MemberExpression" || root.type === "CallExpression")
        root = root.type === "MemberExpression" ? root.object : root.callee;
      if (root.type !== "Identifier") return root.type === "ThisExpression";
      const definition = resolveName(sourceCode, root)?.defs[0]?.name;
      return !definition || !encloses(owner, definition);
    };
    /**
     * 처리기(`owner`) 본문에서 받은 오류(`param`)를 바깥 값에 모으는가. 받은 오류를 넘겨 부르는 같은 파일의 함수는 한 단계만 따라간다
     * (`follow`). 그 함수가 다시 부르는 함수는 처리기가 아니라 받은 값을 쓰는 일반 함수다(저장 쿼리의 `.set` 등).
     */
    const check = (param, body, owner, follow = true) => {
      if (param?.type !== "Identifier") return;
      const key = `${param.range[0]}`;
      if (checked.has(key)) return;
      checked.add(key);
      // 받은 오류와, 처리기 안에서 그것으로 만든 지역 이름.
      const names = new Set([param.name]);
      for (let grew = true; grew;) {
        grew = false;
        walk(body, (node) => {
          if (
            node.type === "VariableDeclarator" &&
            node.id.type === "Identifier" &&
            !names.has(node.id.name) &&
            node.init &&
            mentions(node.init, names)
          ) {
            names.add(node.id.name);
            grew = true;
          }
        });
      }
      walk(body, (node) => {
        const collected =
          (node.type === "CallExpression" &&
            insertedArguments(node).some((arg) => mentions(arg, names)) &&
            outside(node.callee.object, owner)) ||
          (node.type === "AssignmentExpression" &&
            node.left.type === "MemberExpression" &&
            node.left.computed &&
            mentions(node.right, names) &&
            outside(node.left.object, owner));
        if (collected) report(node, "collected");
        if (
          !follow ||
          node.type !== "CallExpression" ||
          node.callee.type !== "Identifier"
        )
          return;
        const called = handlerFunction(sourceCode, node.callee);
        if (!called) return;
        node.arguments.forEach((arg, index) => {
          if (mentions(arg, names))
            check(called.params[index], called.body, called, false);
        });
      });
    };
    /** 처리기 본문에서 바깥 값을 바꾸는 곳(다시 던지는 대입은 빼고). */
    const updates = ({ owner, body }) => {
      const found = [];
      walk(body, (node) => {
        const target =
          node.type === "AssignmentExpression"
            ? node.left
            : node.type === "UpdateExpression"
              ? node.argument
              : undefined;
        if (!target) return;
        let root = target;
        while (root.type === "MemberExpression") root = root.object;
        if (root.type !== "Identifier") return;
        const definition = resolveName(sourceCode, root)?.defs[0]?.name;
        if (!definition || encloses(owner, definition)) return;
        if (rethrownAfter(node, body)) return;
        found.push({
          node,
          key: `${sourceCode.getText(target)}@${definition.range[0]}`,
          name: sourceCode.getText(target),
        });
      });
      return found;
    };
    return {
      CatchClause(node) {
        check(node.param, node.body, node);
        points.push({ owner: node, body: node.body, at: node });
        // catch 안에서 받은 오류를 넘겨 부르는 같은 파일의 함수는 이 자리의 처리기다.
        walk(node.body, (inner) => {
          if (
            inner.type !== "CallExpression" ||
            inner.callee.type !== "Identifier" ||
            node.param?.type !== "Identifier" ||
            !inner.arguments.some((arg) =>
              mentions(arg, new Set([node.param.name]))
            )
          )
            return;
          const called = handlerFunction(sourceCode, inner.callee);
          if (called)
            points.push({ owner: called, body: called.body, at: node });
        });
      },
      NewExpression(node) {
        if (
          originName(context.sourceCode, node.callee) ===
          "global:AggregateError"
        )
          report(node, "combined");
      },
      CallExpression(node) {
        if (
          originName(context.sourceCode, node.callee) ===
          "global:AggregateError"
        )
          report(node, "combined");
        const handler = handlerFunction(
          sourceCode,
          failureHandlerArgument(node, context)
        );
        if (!handler) return;
        check(handler.params[0], handler.body, handler);
        points.push({ owner: handler, body: handler.body, at: node });
      },
      "Program:exit"() {
        const byValue = new Map();
        for (const point of points)
          for (const update of updates(point)) {
            const entry = byValue.get(update.key) ?? {
              update,
              at: new Set(),
            };
            entry.at.add(point.at);
            byValue.set(update.key, entry);
          }
        for (const { update, at } of byValue.values())
          if (at.size >= 2)
            report(update.node, "flagged", {
              name: update.name,
              count: String(at.size),
              lines: [...at].map((point) => point.loc.start.line).join(", "),
            });
      },
    };
  },
};

const builtins = new Set(builtinModules);

/** 가져온 이름의 패키지 이름. 상대·절대 경로, `#` 별칭, Node 기본 모듈은 패키지가 아니다(`undefined`). */
function packageOf(specifier) {
  if (/^[./#]/.test(specifier) || specifier.startsWith("node:"))
    return undefined;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@")
    ? parts.slice(0, 2).join("/")
    : parts[0];
  return builtins.has(name) ? undefined : name;
}

/** 파일에서 가장 가까운 package.json(경로·이름·선언). 파일마다 다시 읽지 않도록 폴더별로 기억한다. */
const manifests = new Map();
function manifestFor(file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (manifests.has(dir)) return manifests.get(dir);
    const at = path.join(dir, "package.json");
    if (existsSync(at)) {
      const json = JSON.parse(readFileSync(at, "utf8"));
      const found = {
        file: at,
        name: json.name,
        run: new Set([
          ...Object.keys(json.dependencies ?? {}),
          ...Object.keys(json.peerDependencies ?? {}),
          ...Object.keys(json.optionalDependencies ?? {}),
        ]),
        dev: new Set(Object.keys(json.devDependencies ?? {})),
      };
      manifests.set(dir, found);
      return found;
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/**
 * 가져온 패키지는 그 코드가 속한 package.json에 선언한다. 제품 코드는 실행 의존성(`dependencies`·`peerDependencies`·
 * `optionalDependencies`)에 있어야 한다: devDependencies에만 있으면 프로덕션 설치(`pnpm install --prod`)에서 그 가져오기가 깨진다
 * (#264 리뷰 STD-2). 타입만 가져오는 것(`import type`)은 실행에 남지 않으므로 devDependencies도 된다. 개발 스크립트와 시험은
 * `allowDev`로 devDependencies까지 받는다. 가져오는 자리는 공용 판정(scripts/eslint-imports.mjs)이 정한다: 정적 import·re-export·
 * 문자열 dynamic import·`require`·createRequire가 만든 함수·`.resolve`. 알려진 한계: 계산한 경로는 보지 않는다.
 */
const noUndeclaredImport = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "require imported packages to be declared in the nearest package.json, as runtime dependencies for product code",
    },
    schema: [
      {
        type: "object",
        properties: { allowDev: { type: "boolean" } },
        additionalProperties: false,
      },
    ],
    messages: {
      undeclared:
        "{{name}}을(를) {{manifest}}에 선언하지 않고 가져옵니다. 설치에 따라 있을 수도 없을 수도 있는 패키지입니다. 그 package.json에 선언하세요.",
      devOnly:
        "{{name}}은(는) {{manifest}}의 devDependencies에만 있습니다. 제품 코드가 실행 중에 가져오면 프로덕션 설치(pnpm install --prod)에서 깨집니다. dependencies로 옮기거나, 타입만 쓰면 import type으로 가져오세요.",
    },
  },
  create(context) {
    const allowDev = context.options[0]?.allowDev ?? false;
    const manifest = manifestFor(context.filename);
    if (!manifest) return {};
    const where = path.relative(context.cwd, manifest.file) || "package.json";
    const check = (source, typeOnly) => {
      if (source?.type !== "Literal" || typeof source.value !== "string")
        return;
      const name = packageOf(source.value);
      if (!name || name === manifest.name || manifest.run.has(name)) return;
      if (manifest.dev.has(name)) {
        if (allowDev || typeOnly) return;
        context.report({
          node: source,
          messageId: "devOnly",
          data: { name, manifest: where },
        });
        return;
      }
      context.report({
        node: source,
        messageId: "undeclared",
        data: { name, manifest: where },
      });
    };
    return importSites(context, (site) =>
      check(site.sourceNode, site.typeOnly)
    );
  },
};

/** 경로로 상태를 보는 fs 함수: 확인. */
const pathChecks = new Set([
  "stat",
  "statSync",
  "lstat",
  "lstatSync",
  "access",
  "accessSync",
  "exists",
  "existsSync",
]);
/** 경로를 다시 열어 내용을 읽거나 쓰는 fs 함수: 사용. 마지막 칸의 링크를 따라간다. */
const pathUses = new Set([
  "readFile",
  "readFileSync",
  "writeFile",
  "writeFileSync",
  "appendFile",
  "appendFileSync",
  "open",
  "openSync",
  "createReadStream",
  "createWriteStream",
]);
/** 있는지만 본 뒤 읽기는 그 사이 사라져도 읽기가 실패할 뿐이라 짚지 않는다(CodeQL js/file-system-race와 같다). */
const existenceChecks = new Set(["exists", "existsSync"]);
const reads = new Set(["readFile", "readFileSync", "createReadStream"]);

/** fs에서 온 함수면 그 이름. `node:fs`·`node:fs/promises`·`fs.promises`의 이름, 별칭·구조 분해·require로 받아도 같다(`originOf`). */
function fsFunction(context, callee) {
  const origin = originOf(context.sourceCode.getScope(callee), callee);
  if (!origin?.module || origin.path.length !== 1) return undefined;
  return origin.module === "fs" || origin.module === "fs/promises"
    ? origin.path[0]
    : undefined;
}

/**
 * 두 경로 식이 같은 경로인가. 글자가 같고, 그 안의 이름이 모두 같은 변수이며 처음 값 뒤로 다시 대입하지 않은 것이어야 한다
 * (CodeQL js/file-system-race는 같은 문자열이거나 같은 접근 경로가 흘러간 값으로 본다. 여기서는 그 가운데 모양으로 보이는 것만).
 */
function samePath(context, a, b) {
  const { sourceCode } = context;
  if (sourceCode.getText(a) !== sourceCode.getText(b)) return false;
  const names = (node) => {
    const found = [];
    const visit = (at) => {
      if (!at || typeof at.type !== "string") return;
      if (at.type === "Identifier") {
        // 속성 이름(`a.b`의 b)은 변수가 아니다.
        const parent = at.parent;
        if (
          parent?.type === "MemberExpression" &&
          parent.property === at &&
          !parent.computed
        )
          return;
        found.push(at);
        return;
      }
      if (at.type.endsWith("Function") || at.type === "ArrowFunctionExpression")
        return;
      for (const key of sourceCode.visitorKeys[at.type] ?? [])
        for (const child of [at[key]].flat()) visit(child);
    };
    visit(node);
    return found;
  };
  const left = names(a);
  const right = names(b);
  if (left.length !== right.length) return false;
  return left.every((name, i) => {
    const one = variableIn(sourceCode.getScope(name), name.name);
    const two = variableIn(sourceCode.getScope(right[i]), right[i].name);
    if (one !== two) return false;
    // 선언 없는 전역(`process`)은 같은 것으로 본다. 처음 값(선언의 초기값·매개변수) 뒤에 다시 대입한 변수는 무엇을 담는지 모른다.
    return !one || !one.references.some((ref) => ref.isWrite() && !ref.init);
  });
}
const bodyTypes = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const enclosingFunction = (node) => {
  for (let at = node.parent; at; at = at.parent)
    if (bodyTypes.has(at.type)) return at;
  return undefined;
};

/**
 * 경로로 파일의 상태를 확인한 뒤(`stat`·`lstat`·`access`·`exists`) 같은 경로를 다시 열어 읽거나 쓰는 것(`readFile`·`writeFile`·
 * `appendFile`·`open`·스트림)을 막는다(#242, CWE-367). 그 사이 경로가 다른 파일·링크로 바뀌면 확인하지 않은 대상을 쓴다.
 * 한 번 연 파일 handle에서 `stat`하고 읽는다. 다른 쪽이 바꿀 수 있는 자리의 파일은 @babojubot/files의 `openRegularFile`로 연다.
 * 선례: CodeQL `js/file-system-race`(확인 목록·사용 목록·있는지 본 뒤 읽기 제외가 같다), Node 문서의 fs.stat·fs.access 경고.
 * 같은 경로: 글자가 같고 그 안의 이름이 모두 같은, 다시 대입하지 않은 변수일 때. 순서: 사용이 확인을 감싼 함수 안에서 확인 뒤에
 * 나올 때(콜백 안 포함). 지우기·이름 바꾸기(`rm`·`unlink`·`rename`)는 이름 자체에 하는 일이라 링크를 따라가 다른 대상의 내용을
 * 읽거나 쓰지 않으므로 보지 않는다(CodeQL도 같다).
 * 알려진 한계: 확인이나 사용을 감싼 함수(`exists(target)`처럼 이름이 다른 지역 함수)를 거친 것, 다른 함수에서 확인한 경로,
 * 계산이 달라 글자가 다른 같은 경로, 글로 넣는 코드(OpenCode plugin·컨테이너 확인 스크립트), node:fs 밖에서 경로로 여는 API
 * (`node:sqlite` 등)는 보지 않는다. 리뷰가 본다.
 */
const noCheckThenReopen = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "Disallow reopening a path by name after checking its state by name",
    },
    schema: [],
    messages: {
      reopen:
        "{{check}}({{path}})로 확인한 경로를 {{use}}로 다시 엽니다. 그 사이 경로가 다른 파일이나 링크로 바뀌면 확인하지 않은 대상을 읽거나 씁니다(CWE-367). 한 번 연 파일 handle에서 stat하고 읽거나 쓰세요(다른 쪽이 바꿀 수 있는 자리의 파일은 @babojubot/files의 openRegularFile로 엽니다). 없으면 만들기는 확인 없이 'wx'로 열고 EEXIST를 받습니다.",
    },
  },
  create(context) {
    /** 지금까지 본 확인 호출: `{ name, node, path, scope }`. */
    const checks = [];
    return {
      CallExpression(node) {
        const name = fsFunction(context, node.callee);
        const target = node.arguments[0];
        if (!name || !target || target.type === "SpreadElement") return;
        if (pathChecks.has(name)) {
          checks.push({ name, path: target, within: enclosingFunction(node) });
          return;
        }
        if (!pathUses.has(name)) return;
        const check = checks.find(
          (each) =>
            each.path.range[1] <= target.range[0] &&
            (each.within === undefined ||
              (each.within.range[0] <= node.range[0] &&
                node.range[1] <= each.within.range[1])) &&
            !(existenceChecks.has(each.name) && reads.has(name)) &&
            samePath(context, each.path, target)
        );
        if (check)
          context.report({
            node,
            messageId: "reopen",
            data: {
              check: check.name,
              path: context.sourceCode.getText(check.path),
              use: name,
            },
          });
      },
    };
  },
};

/** 다른 쪽이 바꿀 수 있는 자리를 확인한 대상 그대로 여는 데 쓰는 이름: 링크를 따라가지 않는 열기·FIFO에서 기다리지 않는 열기의 flag. */
const ownOpenFlags = new Set(["O_NOFOLLOW", "O_NONBLOCK"]);
/** 글로 넣는 코드(별도 프로세스에 넘기는 스크립트 문자열)에서 같은 열기를 알아보는 글자: 두 flag 이름과 inode 읽기. */
const ownOpenText = /\bO_NOFOLLOW\b|\bO_NONBLOCK\b|\.ino\b/;
/** 속성 이름. 계산한 이름은 문자열 그대로 적은 것만 안다. */
const keyName = (key, computed) =>
  !computed && key.type === "Identifier"
    ? key.name
    : key.type === "Literal" && typeof key.value === "string"
      ? key.value
      : undefined;

/**
 * 다른 쪽(격리 실행의 에이전트)이 바꿀 수 있는 자리의 파일·폴더를 확인한 대상 그대로 여는 방식은 @babojubot/files만 정한다(#277·#278).
 * 그 밖의 제품 코드가 링크를 따라가지 않거나 FIFO에서 기다리지 않는 열기(`O_NOFOLLOW`·`O_NONBLOCK`)나 파일 식별 대조(`ino`)를 다시
 * 적으면 판마다 flag·종류 확인·실패 분류가 어긋난다(#277 2회차 리뷰에서 같은 열기가 세 벌로 나뉨). 이름으로 본다: 두 flag는 node:fs
 * `constants`에만 있고 `ino`는 파일 상태의 inode라, 어디서 왔는지 따라가지 않아도 같은 뜻이고 다른 이름을 거쳐 꺼내도 잡힌다.
 * 글로 넣는 코드(문자열·template literal)에 담긴 같은 글자도 본다. 정하는 곳(packages/files)은 설정의 범위가 뺀다.
 * 알려진 한계: 계산해 만든 이름(`constants["O_" + name]`), 숫자로 적은 flag, `ino`를 꺼내지 않는 대조(`isDeepStrictEqual`)는 보지
 * 않는다. 리뷰가 본다.
 */
const noOwnUntrustedOpen = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "Leave opening a place others can change to @babojubot/files",
    },
    schema: [],
    messages: {
      own: "{{what}}: 다른 쪽이 바꿀 수 있는 자리의 파일·폴더를 확인한 대상 그대로 여는 방식(링크를 따라가지 않고 FIFO에서 기다리지 않는 열기, 파일 식별 dev·ino 대조)은 @babojubot/files만 정합니다(#278). openRegularFile·inFolder·enterFolder·sameEntry를 쓰세요.",
    },
  },
  create(context) {
    const report = (node, what) =>
      context.report({ node, messageId: "own", data: { what } });
    const flagged = (name) => ownOpenFlags.has(name) || name === "ino";
    return {
      MemberExpression(node) {
        const name = keyName(node.property, node.computed);
        if (name !== undefined && flagged(name)) report(node, name);
      },
      Property(node) {
        if (node.parent.type !== "ObjectPattern") return;
        const name = keyName(node.key, node.computed);
        if (name !== undefined && flagged(name)) report(node, name);
      },
      Literal(node) {
        if (typeof node.value !== "string" || !ownOpenText.test(node.value))
          return;
        // 계산한 속성 이름으로 적은 flag는 위에서 한 번 짚었다.
        const { parent } = node;
        if (
          (parent.type === "MemberExpression" && parent.property === node) ||
          (parent.type === "Property" && parent.key === node)
        )
          return;
        report(node, "글로 넣는 코드");
      },
      TemplateElement(node) {
        if (ownOpenText.test(node.value.cooked ?? node.value.raw))
          report(node, "글로 넣는 코드");
      },
    };
  },
};

/**
 * NUL이 없음을 뜻하는 정규식(`export const nulFree = /^[^\x00]*$/`)은 NUL을 일부러 담아, 그 파일(`packages/contracts/src/nul-free.ts`)
 * 에서만 no-control-regex를 끈다. 그 예외가 정규식 하나만 덮도록 이 규칙이 그 파일의 문장을 그 선언 하나로 막는다(#286 항목 25): 다른
 * 선언·다른 이름·다른 flag·다른 문장은 모두 짚는다. 도구 정의의 pattern으로 그 철자가 나가므로 `\0` 같은 다른 표기로 바꿀 수 없다(#147).
 */
const nulFreeFileShape = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "keep the file that turns no-control-regex off down to the one NUL-free pattern",
    },
    schema: [],
    messages: {
      other:
        "이 파일은 no-control-regex를 끄므로 `export const nulFree = /^[^\\x00]*$/;` 하나만 둡니다. 다른 코드는 제어 문자 검사를 받는 다른 파일에 두세요. eslint.config.js",
      missing:
        "이 파일에 `export const nulFree = /^[^\\x00]*$/;`가 없습니다. 이 파일은 그 정규식 하나를 위해 no-control-regex를 끕니다. eslint.config.js",
    },
  },
  create(context) {
    const isNulFree = (statement) => {
      const declaration =
        statement.type === "ExportNamedDeclaration"
          ? statement.declaration
          : undefined;
      const [declarator, ...more] =
        declaration?.type === "VariableDeclaration" &&
        declaration.kind === "const"
          ? declaration.declarations
          : [];
      const init = declarator?.init;
      return (
        more.length === 0 &&
        declarator?.id.type === "Identifier" &&
        declarator.id.name === "nulFree" &&
        init?.type === "Literal" &&
        init.regex?.pattern === "^[^\\x00]*$" &&
        init.regex.flags === ""
      );
    };
    return {
      Program(program) {
        const kept = program.body.filter(isNulFree);
        for (const statement of program.body)
          if (!isNulFree(statement) || statement !== kept[0])
            context.report({ node: statement, messageId: "other" });
        if (kept.length === 0)
          context.report({ node: program, messageId: "missing" });
      },
    };
  },
};

/** git에 인수 배열을 넘겨 띄우는 child_process 함수와 셸 명령 글을 넘기는 함수(출처 이름). */
const gitArrayLaunch =
  /^module:child_process:(execFileSync|execFile|spawnSync|spawn)$/;
const gitShellLaunch = /^module:child_process:(execSync|exec)$/;
/** 다음 인수를 값으로 받는 git 전역 옵션(`git -c core.quotePath=false diff …`). */
const gitOptionsWithValue = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);
/** 경로 목록을 내는 diff 계열 명령(--name-only·--name-status일 때). */
const gitDiffCommands = new Set([
  "diff",
  "diff-tree",
  "diff-index",
  "diff-files",
  "log",
  "show",
  "whatchanged",
]);
const functionNodeTypes = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

/** 경로 목록을 정하는 옵션(조건부 하위 명령). git은 긴 옵션을 앞부분만 써도 받으므로(줄여 쓰기) 그 앞부분도 센다. */
const gitListLongOptions = [
  "--name-only",
  "--name-status",
  "--porcelain",
  "--short",
];

/**
 * git 인수(`{ value }`는 글자, `{ unknown }`은 모르는 인수)를 판정한다: 경로 목록을 -z 없이 읽으면 `{ command }`, 정할 수 없으면
 * `{ unjudged: true }`, 아니면 undefined. 옵션을 git처럼 해석하지 않고 아는 단순한 모양만 통과시킨다.
 * 1. 하위 명령 바로 다음 인수가 글자 그대로 `-z`이면 NUL 목록이다(이 자리의 `-z`는 앞 옵션의 값이 될 수 없다).
 * 2. 아니면 늘 경로를 내는 `ls-files`·`ls-tree`는 보고한다.
 * 3. 조건부 하위 명령(diff 계열·`log`·`show`·`status`)은 인수에 글자가 아닌 것, 짧은 옵션 묶음(`-sz`), `--no-…`가 있으면 정할 수
 *    없다.
 * 4. 아니면 경로 목록 옵션(`--name-only`·`--name-status`·`--porcelain`·`--short`·`-s`와 그 긴 옵션의 앞부분)이 있으면 보고한다.
 *    값으로 쓰인 글자나 `--` 뒤의 경로를 옵션으로 봐도 더 보고할 뿐이고, 고치는 법은 같다(`-z`를 하위 명령 바로 다음에).
 * 하위 명령을 모르면(전역 옵션 뒤 첫 인수가 모르는 값) 정할 수 없다.
 */
function gitPathListWithoutNul(parts) {
  let at = 0;
  while (at < parts.length) {
    const part = parts[at];
    if (!part || "unknown" in part) return { unjudged: true };
    if (gitOptionsWithValue.has(part.value)) at += 2;
    else if (part.value.startsWith("-")) at += 1;
    else break;
  }
  const command = parts[at];
  if (!command || "unknown" in command) return { unjudged: true };
  const always = command.value === "ls-files" || command.value === "ls-tree";
  if (
    !always &&
    command.value !== "status" &&
    !gitDiffCommands.has(command.value)
  )
    return undefined;
  const args = parts.slice(at + 1);
  const first = args[0];
  if (first && "value" in first && first.value === "-z") return undefined;
  if (always) return { command: command.value };
  const words = [];
  for (const part of args) {
    if (!("value" in part)) return { unjudged: true };
    const word = part.value;
    if (
      (word.startsWith("-") && !word.startsWith("--") && word.length > 2) ||
      word.startsWith("--no-")
    )
      return { unjudged: true };
    words.push(word);
  }
  const listing = words.some((word) => {
    const name = word.split("=", 1)[0];
    return (
      name === "-s" ||
      (name.startsWith("--") &&
        name.length > 2 &&
        gitListLongOptions.some((option) => option.startsWith(name)))
    );
  });
  return listing ? { command: command.value } : undefined;
}

/**
 * git이 경로 목록을 줄 단위로 내면 줄바꿈·따옴표·탭·ASCII 밖 글자가 든 이름을 따옴표로 감싸 이스케이프한다(core.quotePath). 그 출력을
 * 줄로 나누면 그런 이름을 다른 경로로 읽으므로, 경로 목록은 하위 명령 바로 다음의 -z로 NUL 구분 목록을 받는다(#285 외부 리뷰, #286
 * 항목 31, 판정은 gitPathListWithoutNul). 구문 트리로
 * 본다: child_process에서 온 실행(출처로, 이름을 바꿔 가져오거나 모듈 객체로 불러도)에 "git"과 인수 배열을 넘기거나 "git …" 셸
 * 명령 글을 넘기는 호출. git 인수를 매개변수(나머지 인자·배열 인자)로 받아 넘기는 같은 파일의 감싸기 함수는 그 함수를 부르는 자리의
 * 인수로 판정하고, 감싸기를 다시 감싼 함수도 따라간다. 하위 명령을 읽지 못하면(글자가 아님, 감싸기를 내보내거나 값으로 넘기거나 이름
 * 없이 넘겨 부르는 자리를 따라갈 수 없음) "경로 목록 아님"으로 접지 않고 판정할 수 없다고 보고한다.
 */
const gitPathListNul = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description: "require -z when reading a path list from git",
    },
    schema: [],
    messages: {
      missing:
        "git {{command}}의 경로 목록을 -z 없이 읽습니다. 줄 단위 출력은 줄바꿈·따옴표·탭·ASCII 밖 글자가 든 이름을 따옴표로 감싸 이스케이프하므로(core.quotePath) 그 이름을 다른 경로로 읽습니다. -z를 하위 명령 바로 다음에 두고(`git {{command}} -z …`) \\0으로 나누세요.",
      unjudged:
        "git 호출이 경로 목록을 -z로 읽는지 판정할 수 없습니다(하위 명령이 글자가 아님, 감싸기를 내보내거나 값으로 넘김, 또는 -z가 하위 명령 바로 다음에 없으면서 글자가 아닌 인수·짧은 옵션 묶음·--no- 옵션이 있음). -z를 하위 명령 바로 다음에 글자로 두고(`git <하위 명령> -z …`), git 인수를 넘기는 감싸기 함수는 같은 파일에서 이름으로 부르세요(내보내거나 값으로 넘기지 않음).",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const enclosingFunction = (node) => {
      for (let at = node.parent; at; at = at.parent)
        if (functionNodeTypes.has(at.type)) return at;
      return undefined;
    };
    /** 함수 `fn`의 매개변수 `name`의 자리와 나머지 인자인지. 없으면 undefined. */
    const parameter = (fn, name) => {
      const index = (fn?.params ?? []).findIndex(
        (param) =>
          (param.type === "Identifier" && param.name === name) ||
          (param.type === "RestElement" &&
            param.argument.type === "Identifier" &&
            param.argument.name === name)
      );
      return index === -1
        ? undefined
        : { index, rest: fn.params[index].type === "RestElement" };
    };
    const literal = (node) =>
      node?.type === "Literal" && typeof node.value === "string"
        ? node.value
        : undefined;
    /** 함수 `fn` 안의 인수 배열 식을 인수 조각으로: 글자, 그 함수의 매개변수(`{ param }`), 모르는 값. */
    const partsOf = (expression, fn) => {
      if (expression?.type === "ArrayExpression")
        return expression.elements.flatMap((element) => {
          const value = literal(element);
          if (value !== undefined) return [{ value }];
          if (
            element?.type === "SpreadElement" &&
            element.argument.type === "Identifier" &&
            parameter(fn, element.argument.name)
          )
            return [{ param: element.argument.name }];
          return [{ unknown: true }];
        });
      if (expression?.type === "Identifier" && parameter(fn, expression.name))
        return [{ param: expression.name }];
      return [{ unknown: true }];
    };
    /** 감싸기 함수 `fn`을 부른 `call`에서 매개변수 조각을 그 자리의 인수로 바꾼다. */
    const atCall = (parts, fn, call, caller) =>
      parts.flatMap((part) => {
        if (!("param" in part)) return [part];
        const found = parameter(fn, part.param);
        if (!found) return [{ unknown: true }];
        if (!found.rest) return partsOf(call.arguments[found.index], caller);
        return call.arguments.slice(found.index).flatMap((argument) => {
          const value = literal(argument);
          if (value !== undefined) return [{ value }];
          if (
            argument.type === "SpreadElement" &&
            argument.argument.type === "Identifier" &&
            parameter(caller, argument.argument.name)
          )
            return [{ param: argument.argument.name }];
          return [{ unknown: true }];
        });
      });
    /** 이름 있는 함수(선언, const로 받은 함수 식)의 변수. */
    const functionVariable = (fn) => {
      const declaration =
        fn.type === "FunctionDeclaration"
          ? fn
          : fn.parent?.type === "VariableDeclarator" && fn.parent.init === fn
            ? fn.parent
            : undefined;
      const name =
        fn.type === "FunctionDeclaration"
          ? fn.id?.name
          : fn.parent?.id?.type === "Identifier"
            ? fn.parent.id.name
            : undefined;
      if (!declaration || !name) return undefined;
      return sourceCode
        .getDeclaredVariables(declaration)
        .find((variable) => variable.name === name);
    };
    /** 함수 선언이나 const로 받은 함수 식이 그 자리에서 내보내지는지. 이름으로 내보내는 것은 부르지 않고 읽는 자리로 잡힌다. */
    const exported = (fn) => {
      const statement =
        fn.type === "FunctionDeclaration" ? fn : fn.parent?.parent;
      return (
        statement?.parent?.type === "ExportNamedDeclaration" ||
        statement?.parent?.type === "ExportDefaultDeclaration"
      );
    };
    const follow = (parts, fn, node, seen) => {
      if (!parts.some((part) => "param" in part)) {
        const judged = gitPathListWithoutNul(parts);
        if (judged && "unjudged" in judged)
          context.report({ node, messageId: "unjudged" });
        else if (judged)
          context.report({
            node,
            messageId: "missing",
            data: { command: judged.command },
          });
        return;
      }
      if (seen.has(fn)) return;
      // 매개변수로 받은 git 인수는 부르는 자리에서 정해진다. 그 자리를 모두 볼 수 없으면(이름 없는 함수, 내보낸 함수, 부르지 않고
      // 읽는 자리) 판정할 수 없다.
      const variable = functionVariable(fn);
      if (!variable || exported(fn)) {
        context.report({ node, messageId: "unjudged" });
        return;
      }
      for (const reference of variable.references) {
        const call = reference.identifier.parent;
        if (
          call?.type !== "CallExpression" ||
          call.callee !== reference.identifier
        ) {
          if (!reference.init) context.report({ node, messageId: "unjudged" });
          continue;
        }
        const caller = enclosingFunction(call);
        follow(
          atCall(parts, fn, call, caller),
          caller,
          call,
          new Set([...seen, fn])
        );
      }
    };
    return {
      CallExpression(node) {
        const origin = originName(sourceCode, node.callee) ?? "";
        const fn = enclosingFunction(node);
        if (gitArrayLaunch.test(origin) && literal(node.arguments[0]) === "git")
          follow(partsOf(node.arguments[1], fn), fn, node, new Set());
        else if (gitShellLaunch.test(origin)) {
          const command = node.arguments[0];
          const words =
            command?.type === "TemplateLiteral"
              ? command.quasis.flatMap((quasi, index) => [
                  ...quasi.value.cooked
                    .split(/\s+/)
                    .filter(Boolean)
                    .map((value) => ({ value })),
                  ...(index < command.expressions.length
                    ? [{ unknown: true }]
                    : []),
                ])
              : (literal(command) ?? "")
                  .split(/\s+/)
                  .filter(Boolean)
                  .map((value) => ({ value }));
          if (words[0] && "value" in words[0] && words[0].value === "git")
            follow(words.slice(1), fn, node, new Set());
        }
      },
    };
  },
};

/**
 * 서버를 닫을 때 `ERR_SERVER_NOT_RUNNING`을 "닫을 것 없음"으로 받지 않는다. 주소 조회를 거치는 듣기(`listen(0, "127.0.0.1")`)에 듣기 시도가
 * 끝나기 전에 `close`를 부르면 Node는 그 듣기를 취소하고 닫기는 이 오류로 끝나, 확인하지 않은 닫힘이 "없음"으로 접힌다(중계 닫기와
 * `inboundOrigin`의 경쟁, #286 PR #299 외부 리뷰 1회차 SPEC-2). 듣기 시도의 끝을 본 뒤에 닫으면(`listenAttempt`, `@babojubot/process`)
 * 들은 서버의 닫기 오류는 무엇이든 실패이므로 제품 코드에 이 이름이 쓰일 곳이 없다. 문자열·template의 그 이름을 짚는다.
 */
const noServerNotRunning = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "do not fold ERR_SERVER_NOT_RUNNING into a closed server; close after the listen attempt ended",
    },
    schema: [],
    messages: {
      folded:
        'ERR_SERVER_NOT_RUNNING을 "닫을 것 없음"으로 받지 않습니다. 듣기 시도의 끝(`listenAttempt`, @babojubot/process)을 본 뒤 들은 서버만 닫고, 그 닫기 오류는 무엇이든 실패로 드러내세요.',
    },
  },
  create(context) {
    const name = "ERR_SERVER_NOT_RUNNING";
    return {
      Literal(node) {
        if (typeof node.value === "string" && node.value.includes(name))
          context.report({ node, messageId: "folded" });
      },
      TemplateElement(node) {
        if (node.value.raw.includes(name))
          context.report({ node, messageId: "folded" });
      },
    };
  },
};

/** 단정·`!`(그리고 `await`)만 벗긴 값. 선택 사슬(`ChainExpression`)은 벗기지 않는다. */
function withoutAssertions(node, { await: unwrapAwait = false } = {}) {
  let value = node;
  while (
    value.type === "TSAsExpression" ||
    value.type === "TSSatisfiesExpression" ||
    value.type === "TSNonNullExpression" ||
    (unwrapAwait && value.type === "AwaitExpression")
  )
    value =
      value.type === "AwaitExpression" ? value.argument : value.expression;
  return value;
}

/** 빈 배열·빈 객체 문자(`[]`, `{}`, 단정 포함). */
function isEmptyLiteral(node) {
  const value = withoutAssertions(node);
  return (
    (value.type === "ArrayExpression" && value.elements.length === 0) ||
    (value.type === "ObjectExpression" && value.properties.length === 0)
  );
}

/**
 * 선택 사슬로 부른 결과(`a?.f()`, `a?.f?.()`, `a?.b.f()`, `await a?.f()`)의 없음을 `??`로 빈 배열·빈 객체로 바꾸는 모양. 붙지 않았을 수 있는
 * 것(`?.`)이 없음을 "아무것도 없음"으로 접는다. 그 호출이 정책·권한 조회면 모름이 허용으로 바뀐다(중계가 떼어진 정책의 보호 포트를 빈
 * 목록으로 접어 이 컴퓨터의 보호 포트를 열 뻔했다, #286 PR #299 외부 리뷰 2회차 대응). 없을 때의 판정은 그 자리에서 드러나게 둔다.
 */
const noAbsentCallAsEmpty = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "do not fold the absence of an optional call's result into an empty array or object",
    },
    schema: [],
    messages: {
      folded:
        "붙지 않았을 수 있는 것(`?.`)을 부른 결과의 없음을 빈 값으로 접지 않습니다. 정책·권한 조회면 모름이 허용으로 바뀝니다. 없을 때의 판정(거부 등)을 그 자리에서 정하거나, 기본값을 호출 결과가 아니라 읽은 값에 두세요(`(a ?? []).filter(f)`).",
    },
  },
  create(context) {
    return {
      LogicalExpression(node) {
        if (node.operator !== "??" || !isEmptyLiteral(node.right)) return;
        const left = withoutAssertions(node.left, { await: true });
        if (left.type !== "ChainExpression") return;
        if (withoutAssertions(left.expression).type === "CallExpression")
          context.report({ node, messageId: "folded" });
      },
    };
  },
};

/** 유니온 갈래 하나(값 하나뿐인 타입)인가: 글자·숫자·bigint 리터럴, true·false, enum 멤버. */
const unitFlags =
  ts.TypeFlags.StringLiteral |
  ts.TypeFlags.NumberLiteral |
  ts.TypeFlags.BigIntLiteral |
  ts.TypeFlags.BooleanLiteral |
  ts.TypeFlags.EnumLiteral;
const nullishFlags =
  ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void;
const equalities = new Set(["===", "!==", "==", "!="]);
// 결과의 참·거짓을 넘기기만 하는 식(그 값이 그대로 위로 간다).
const transparent = new Set([
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "ChainExpression",
]);

/**
 * 나머지 갈래가 그 문에서 아무 일도 하지 않는가: 빈 문·블록, break·continue, 없음을 돌려주는 return(값 없이, `null`·`undefined`),
 * throw(실패로 드러냄), 실패로 끝나는 블록(알린 뒤 던지기). `also`는 문 하나를 더 받는 판정이고(끝나지 않는 호출, 좁힌
 * 값을 그대로 넘기기), `failing`은 throw처럼 실패로 끝내는 문이다(끝나지 않는 호출).
 * @param {any} statement
 * @param {(statement: any) => boolean} [also]
 * @param {(statement: any) => boolean} [failing]
 * @returns {boolean}
 */
function skipsOrFails(statement, also = () => false, failing = () => false) {
  if (!statement) return false;
  if (statement.type === "BlockStatement") {
    const last = statement.body.at(-1);
    return (
      last === undefined ||
      (statement.body.length === 1 && skipsOrFails(last, also, failing)) ||
      ((last.type === "ThrowStatement" || failing(last)) &&
        !statement.body.slice(0, -1).some(exitsEarly))
    );
  }
  return (
    statement.type === "EmptyStatement" ||
    statement.type === "BreakStatement" ||
    statement.type === "ContinueStatement" ||
    statement.type === "ThrowStatement" ||
    (statement.type === "ReturnStatement" &&
      (!statement.argument || nothing(statement.argument))) ||
    also(statement)
  );
}

/** 문 안(안쪽 함수 밖)에 그 자리를 빠져나가는 return·break·continue가 있는가. 실패로 끝나는 블록도 그 앞에서 빠져나가면 일을 한다. */
function exitsEarly(statement) {
  if (/Function/.test(statement.type)) return false;
  if (
    ["ReturnStatement", "BreakStatement", "ContinueStatement"].includes(
      statement.type
    )
  )
    return true;
  return Object.entries(statement).some(
    ([key, value]) =>
      key !== "parent" &&
      (Array.isArray(value) ? value : [value]).some(
        (child) => typeof child?.type === "string" && exitsEarly(child)
      )
  );
}

/** 문이 return·throw·continue·break로 끝나 뒤로 이어지지 않는가. */
function exitsStatement(statement) {
  const last =
    statement.type === "BlockStatement" ? statement.body.at(-1) : statement;
  return [
    "ReturnStatement",
    "ThrowStatement",
    "ContinueStatement",
    "BreakStatement",
  ].includes(last?.type);
}

/** 값이 없음인가: `null`, `undefined`. `void 호출`은 값이 없어도 일을 한다. */
function nothing(node) {
  return (
    (node.type === "Literal" && node.value === null) ||
    (node.type === "Identifier" && node.name === "undefined")
  );
}

/**
 * 셋 이상 갈래의 유니온에서 이름 없는 둘 이상의 갈래를 한 분기로 보내 그 분기가 값을 만들거나 일을 하면, 그 갈래들이 한 처리로
 * 접히고 갈래가 늘어도 그 분기로 조용히 들어간다(CODING_STANDARDS.md#product-code). 예: `if (result.kind !== "ok") return "failed"`는
 * `error`와 `timeout`을 한 이유로 접는다.
 * 판정은 이름 없는 갈래가 가는 쪽으로 한다. 그쪽이 아무 일도 하지 않거나(그 갈래만의 한 단계 `if (s === "failed") log(…)`), 건너뛰거나
 * (`continue`, 없음을 돌려주는 `return`, 아무것도 하지 않는 default), 실패하거나(`throw`, 반환 타입이 never인 호출, 알린 뒤 그것으로
 * 끝나는 블록), 없음을 주거나
 * (`null`·`undefined`, 표준 배열 flatMap 술어의 `[]`), 좁힌 값(또는 그것을 가진 객체)을 바꾸지 않고 돌려주면(`if (r.kind !== "ok") return r`,
 * 받는 쪽의 타입 검사가 그 갈래들을 본다) 갈래 하나를 고른 것이다. 참·거짓 값으로는 "그 갈래인가"(`busy = state === "busy"`, 고르는
 * 술어)가 고르기이고, 나머지 쪽이 참이 되는 부정(`state !== "ready"`를 값으로)은 접기다. 반복의 몸은 조건이 참인 갈래가 하는 일이라
 * (if의 몸과 같다) 이름 붙인 갈래에서 도는 반복(`while (s === "busy")`)은 고르기이고, 부정으로 도는 반복(`while (s !== "ready")`)은
 * 실패한 갈래까지 기다리는 몸으로 접는다. 같은 식을 가르는 if 사슬·조건식 사슬이 갈래를 하나 남기고 모두 이름 붙이면 가른 것이다.
 * `&&`·`||`의 다른 쪽이 갈래를 다시 묻는 판정(참·거짓 값: 같은 값과의 비교, 같은 값이나 그것을 가진 객체에 대한 `in`, 그것을 통째로
 * 받는 호출, 그 값의 메서드 호출)이고 나머지 갈래가 단락되지 않고 그 판정에 닿으면 그 판정이 가른다(`s === "ready" || (s === "busy" &&
 * ok)`, `e.type.startsWith("task.") || e.type === "artifact.recorded"`). 단락되어 닿지 않거나(`r.kind === "ok" && isFresh(r)`), 갈래를
 * 가르지 않는 판정(`typeof s`, `s.length > 0`), 일이나 참·거짓이 아닌 값(`s !== "ready" && log.push(s)`)이면 접기다. 다른 쪽이 그 값을
 * 읽지 않으면(무관한 조건, 그 값을 가진 객체의 다른 속성) 나머지 갈래가 가는 쪽은 이 판정이 정한 그대로다(`s === "ready" || ok`는 고른
 * 갈래와 ok로 고른 것의 합, `s !== "ready" && ok`는 나머지 갈래를 모두 ok로 보내는 접기). 조건식의 나머지
 * 쪽도 같다(`s === "ready" ? ok : s === "busy"`). flatMap 술어가 좁힌 값을 그대로 하나 남기면(`r.kind === "ok" ? [r, r] : [r]`) 그
 * 갈래들을 넘긴 것이다. 이름 붙인 쪽이 `[]`이면 부정 filter와 같아 접기다. 실패로 끝나는 블록도 그 앞에서 return·break·continue로
 * 빠져나가면 일을 한다.
 * 같은 판정을 받는 모양: `===`·`!==`·`==`·`!=`, `!`·`&&`·`||`로 묶은 것(같은 식의 `||`·부정의 `&&`는 이름 붙인 갈래를 합친다), 리터럴
 * 배열의 `includes`·리터럴 Set의 `has`(그것을 담은 const 포함), `Object.is`, 타입 술어 함수의 호출(그 인자의 갈래로 셈), 그런 판정을
 * 담은 const, switch의 default(이름 없는 갈래가 둘 이상이면 그 몸으로 판정).
 * 갈래는 값 하나뿐인 것(리터럴·true/false·enum 멤버)만 센다(타입 술어 호출은 객체 갈래도 센다). 받는 것: `typeof x`(그것을 담은
 * const 포함, 언어가 정한 집합), Node 실행 환경이 선언한 집합(@types/node의 별칭: 운영체제 `NodeJS.Platform`·신호·인코딩 등. "이것 대
 * 나머지"가 뜻인 환경의 열린 집합이다. 좁혀진 뒤에도 그 이름을 선언한 타입으로 봄, CODING_STANDARDS.md#os-differences).
 */
const noFoldedUnionBranch = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow sending two or more unnamed members of a union of three or more to a branch that does work",
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      folded:
        "갈래가 {{count}}개인 유니온({{type}})의 이름 없는 갈래 {{unnamed}}개가 `{{test}}`에서 값을 만들거나 일을 하는 분기로 함께 갑니다. 그 갈래들이 한 처리로 접히고, 갈래가 늘어도 그 분기로 조용히 들어갑니다. 갈래마다 처리를 정하는 `switch`로 쓰세요(빠진 갈래는 switch-exhaustiveness-check가 짚습니다). 참·거짓 값으로 쓰는 판정(통과·실패 검사, 고르는 술어)도 switch가 먼저입니다: 나쁜 갈래를 나열해 고르면 새 갈래가 조용히 빠집니다. 분기 문에서는 이름 없는 갈래를 건너뛰기·실패(throw)·없음으로만 보내거나 좁힌 값을 그대로 돌려 넘겨도 됩니다.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const services = sourceCode.parserServices;
    if (!services?.program)
      throw new Error(
        "product/no-folded-union-branch needs type information (parserOptions.projectService)"
      );
    const checker = services.program.getTypeChecker();
    const typeOf = (node) => services.getTypeAtLocation(node);
    const nameOf = (type) => checker.typeToString(type);
    /** 타입의 갈래들(null·undefined를 뺀). */
    const membersOf = (type) =>
      (type.isUnion() ? type.types : [type]).filter(
        (each) => !(each.flags & nullishFlags)
      );
    const isUnit = (type) => (type.flags & unitFlags) !== 0;
    /** 식이 값 하나뿐인 갈래면 그 이름. */
    const unitName = (node) => {
      const [unit, ...more] = membersOf(typeOf(node));
      return unit && !more.length && isUnit(unit) ? nameOf(unit) : undefined;
    };
    /** 식의 타입과, 이름을 가리키면 그 이름이 선언된 타입(앞 if가 좁히기 전). */
    const declaredTypes = (node) => {
      const tsNode = services.esTreeNodeToTSNodeMap.get(node);
      const symbol = checker.getSymbolAtLocation(
        ts.isPropertyAccessExpression(tsNode) ? tsNode.name : tsNode
      );
      return [
        typeOf(node),
        ...(symbol ? [checker.getTypeOfSymbol(symbol)] : []),
      ];
    };
    /**
     * Node 실행 환경이 선언한 집합(운영체제 `NodeJS.Platform`, 신호 `NodeJS.Signals`, 인코딩 `BufferEncoding` 등)인가: 그 별칭의
     * 선언이 @types/node에 있다. 이 집합들은 "이것 대 나머지"가 뜻인 환경의 열린 집합이라 갈래마다 처리를 정하지 않는다.
     */
    const nodeEnvironment = (node) =>
      declaredTypes(node).some((type) =>
        (type.aliasSymbol?.declarations ?? []).some((declaration) =>
          /[\\/]node_modules[\\/]@types[\\/]node[\\/]/.test(
            declaration.getSourceFile().fileName
          )
        )
      );
    /** 가르는 식이 셋 이상의 값 하나뿐인 갈래를 가지면 그 갈래 이름들. */
    const subjectUnits = (node) => {
      // typeof는 언어가 정한 집합이다. 그 값을 담은 const도 같다.
      const value =
        node.type === "Identifier" ? (constInit(node) ?? node) : node;
      if (value.type === "UnaryExpression" && value.operator === "typeof")
        return undefined;
      const units = membersOf(typeOf(node)).filter(isUnit).map(nameOf);
      return units.length >= 3 && !nodeEnvironment(node) ? units : undefined;
    };
    /** 이름이 같은 파일의 const면 그 초기값. */
    const constInit = (identifier) => {
      const def = resolveName(sourceCode, identifier)?.defs[0];
      return def?.type === "Variable" && def.parent.kind === "const"
        ? def.node.init
        : undefined;
    };
    /** 단언(`as`·`satisfies`·`!`)을 벗긴 식. */
    const stripped = (node) =>
      transparent.has(node.type) ? stripped(node.expression) : node;
    const resolved = (node) => {
      const bare = stripped(node);
      return bare.type === "Identifier"
        ? stripped(constInit(bare) ?? bare)
        : bare;
    };
    /** 리터럴 원소들의 갈래 이름(모두 `units`의 갈래일 때만). */
    const literalMembers = (list, units) => {
      const array = list && stripped(list);
      if (array?.type !== "ArrayExpression" || array.elements.length === 0)
        return undefined;
      const names = array.elements.map((element) =>
        element && element.type !== "SpreadElement"
          ? unitName(element)
          : undefined
      );
      return names.every((name) => name !== undefined && units.includes(name))
        ? new Set(names)
        : undefined;
    };
    /**
     * `test`가 `subject`와 같은 식을 `positive` 방향으로 갈래와 견주는 것(같은 방향의 `||`·`&&`로 이은 것 포함)이면 그 갈래 이름들.
     * 앞 판정이 좁힌 뒤라 갈래 수는 보지 않는다.
     */
    const sameSubjectNames = (test, subject, positive) => {
      const text = sourceCode.getText(subject);
      if (test.type === "LogicalExpression" && test.operator !== "??") {
        if ((test.operator === "||") !== positive) return undefined;
        const left = sameSubjectNames(test.left, subject, positive);
        const right = left && sameSubjectNames(test.right, subject, positive);
        return right && [...left, ...right];
      }
      if (
        test.type !== "BinaryExpression" ||
        !equalities.has(test.operator) ||
        test.operator.startsWith("=") !== positive
      )
        return undefined;
      const side = [test.left, test.right].find(
        (each) => sourceCode.getText(each) === text
      );
      const name =
        side && unitName(side === test.left ? test.right : test.left);
      return name ? [name] : undefined;
    };
    /**
     * 식이 갈래를 고르는 판정이면 `{ subject, units, named, positive, test }`: 가르는 식, 그 갈래 수, 이름 붙인 갈래들, 이름 붙인
     * 갈래일 때 참인지. 아니면 undefined.
     */
    const membership = (node) => {
      const test = sourceCode.getText(node);
      if (transparent.has(node.type)) return membership(node.expression);
      if (node.type === "BinaryExpression" && equalities.has(node.operator)) {
        for (const [subject, member] of [
          [node.left, node.right],
          [node.right, node.left],
        ]) {
          const units = subjectUnits(subject);
          const name = units && unitName(member);
          if (!name || !units.includes(name)) continue;
          return {
            subject,
            units: units.length,
            named: new Set([name]),
            positive: node.operator.startsWith("="),
            test,
          };
        }
        return undefined;
      }
      if (node.type === "UnaryExpression" && node.operator === "!") {
        const inner = membership(node.argument);
        return inner && { ...inner, positive: !inner.positive, test };
      }
      if (node.type === "LogicalExpression" && node.operator !== "??") {
        const left = membership(node.left);
        // 오른쪽은 왼쪽이 좁힌 식을 본다. 같은 식을 같은 방향으로 견준 갈래 이름만 본다.
        const right =
          left && sameSubjectNames(node.right, left.subject, left.positive);
        if (!right || (node.operator === "||") !== left.positive)
          return undefined;
        return {
          ...left,
          named: new Set([...left.named, ...right]),
          test,
        };
      }
      if (node.type === "Identifier") {
        const init = constInit(node);
        const inner = init && membership(init);
        return inner && { ...inner, test };
      }
      if (node.type !== "CallExpression") return undefined;
      const callee = node.callee;
      if (originName(sourceCode, callee) === "global:Object.is") {
        const [a, b] = node.arguments;
        for (const [subject, member] of [
          [a, b],
          [b, a],
        ]) {
          const units = subject && subjectUnits(subject);
          const name = units && member && unitName(member);
          if (name && units.includes(name))
            return {
              subject,
              units: units.length,
              named: new Set([name]),
              positive: true,
              test,
            };
        }
        return undefined;
      }
      const method =
        callee.type === "MemberExpression" ? propertyName(callee) : undefined;
      const [argument] = node.arguments;
      if ((method === "includes" || method === "has") && argument) {
        const units = subjectUnits(argument);
        if (!units) return undefined;
        const holder = resolved(callee.object);
        const array =
          method === "includes"
            ? holder
            : holder.type === "NewExpression" &&
                originName(sourceCode, holder.callee) === "global:Set"
              ? holder.arguments[0]
              : undefined;
        const named = literalMembers(array, units);
        return (
          named && {
            subject: argument,
            units: units.length,
            named,
            positive: true,
            test,
          }
        );
      }
      // 타입 술어 함수의 호출: 술어가 가리키는 인자의 갈래(객체 갈래 포함)를 센다.
      const signature = checker.getResolvedSignature(
        services.esTreeNodeToTSNodeMap.get(node)
      );
      const predicate =
        signature && checker.getTypePredicateOfSignature(signature);
      const subject =
        predicate?.kind === ts.TypePredicateKind.Identifier
          ? node.arguments[predicate.parameterIndex]
          : undefined;
      if (!subject || !predicate.type) return undefined;
      const members = membersOf(typeOf(subject)).map(nameOf);
      if (members.length < 3) return undefined;
      return {
        subject,
        units: members.length,
        named: new Set(membersOf(predicate.type).map(nameOf)),
        positive: true,
        test,
      };
    };
    /** if 문이 놓인 사슬의 if들: else if 사슬과, 같은 문 목록에서 나가는(return·throw 등) if를 잇단 것. */
    const ifChain = (statement) => {
      let head = statement;
      while (
        head.parent.type === "IfStatement" &&
        head.parent.alternate === head
      )
        head = head.parent;
      const chain = [];
      for (let at = head; at?.type === "IfStatement"; at = at.alternate)
        chain.push(at);
      const list = head.parent.body;
      if (chain.at(-1).alternate || !Array.isArray(list) || chain.length > 1)
        return chain;
      let start = list.indexOf(head);
      while (
        start > 0 &&
        list[start - 1].type === "IfStatement" &&
        !list[start - 1].alternate &&
        exitsStatement(list[start - 1].consequent)
      )
        start--;
      let end = list.indexOf(head);
      while (
        exitsStatement(list[end].consequent) &&
        list[end + 1]?.type === "IfStatement" &&
        !list[end + 1].alternate
      )
        end++;
      return list.slice(start, end + 1);
    };
    /** 조건식이 놓인 사슬(`a ? 1 : b ? 2 : 3`)의 조건식들. */
    const conditionalChain = (conditional) => {
      let head = conditional;
      while (
        head.parent.type === "ConditionalExpression" &&
        head.parent.alternate === head
      )
        head = head.parent;
      const chain = [];
      for (
        let at = head;
        at.type === "ConditionalExpression";
        at = at.alternate
      )
        chain.push(at);
      return chain;
    };
    /** 사슬의 판정들이 같은 식의 갈래를 하나 남기고 모두 이름 붙이는가(사슬 뒤쪽은 앞이 좁힌 식을 본다). */
    const covers = (tests, found) => {
      const named = new Set();
      for (const test of tests) {
        const names = sameSubjectNames(test, found.subject, true);
        if (!names) return false;
        names.forEach((name) => named.add(name));
      }
      return found.units - named.size <= 1;
    };
    /** if 뒤로 이어지는 문들이 나머지 갈래에게 아무 일도 하지 않는가. */
    const continuationSkips = (statement, leaves) => {
      const list = statement.parent.body;
      if (!Array.isArray(list)) return false;
      const rest = list.slice(list.indexOf(statement) + 1);
      if (rest.length) return leaves(rest[0]);
      // 함수 몸·모듈의 끝이면 값 없이 끝난다.
      return (
        statement.parent.type === "Program" ||
        /Function/.test(statement.parent.parent?.type ?? "")
      );
    };
    /** 문이 끝나지 않는(반환 타입 never) 호출인가: 실패로 드러내는 도움(`assert.fail`, 던지기만 하는 함수). */
    const neverCall = (statement) => {
      if (statement.type !== "ExpressionStatement") return false;
      const call = stripped(statement.expression);
      return (
        call.type === "CallExpression" &&
        (typeOf(call).flags & ts.TypeFlags.Never) !== 0
      );
    };
    /** 식이 가르는 식이나 그것을 가진 객체(`r.kind`의 `r`)를 바꾸지 않은 것인가: 그 갈래를 받는 쪽에 그대로 넘긴다. */
    const passedOn = (node, found) => {
      const text = sourceCode.getText(stripped(node));
      for (
        let owner = found.subject;
        owner;
        owner =
          owner.type === "MemberExpression" ? stripped(owner.object) : undefined
      )
        if (sourceCode.getText(owner) === text) return true;
      return false;
    };
    /** 문이 좁힌 값을 그대로 돌려주는가(`if (r.kind !== "ok") return r;`). 받는 쪽의 타입 검사가 그 갈래들을 본다. */
    const handsOn = (statement, found) =>
      statement.type === "ReturnStatement" &&
      statement.argument !== null &&
      passedOn(statement.argument, found);
    /** 조건식이 표준 배열(타입으로 봄)의 flatMap에 넘긴 술어의 결과인가(그 술어의 배열은 남길 원소들이다). */
    const flatMapResult = (conditional) => {
      let fn = conditional.parent;
      if (fn.type === "ReturnStatement") fn = fn.parent?.parent;
      const call = fn?.parent;
      return (
        /Function/.test(fn?.type ?? "") &&
        call?.type === "CallExpression" &&
        call.arguments.includes(fn) &&
        call.callee.type === "MemberExpression" &&
        propertyName(call.callee) === "flatMap" &&
        (checker.isArrayType(typeOf(call.callee.object)) ||
          checker.isTupleType(typeOf(call.callee.object)))
      );
    };
    /** 조건식의 한쪽이 나머지 갈래에게 없음을 주는가: null·undefined, flatMap에 넘긴 술어의 `[]`. */
    const givesNothing = (side, conditional) =>
      nothing(side) ||
      (side.type === "ArrayExpression" &&
        side.elements.length === 0 &&
        flatMapResult(conditional));
    /** flatMap 술어의 한쪽이 좁힌 값을 바꾸지 않고 하나만 남기는가(`[r]`): 그 갈래들을 그대로 넘긴다. */
    const keeps = (side, conditional, found) =>
      side.type === "ArrayExpression" &&
      side.elements.length === 1 &&
      side.elements[0]?.type !== "SpreadElement" &&
      side.elements[0] !== null &&
      passedOn(side.elements[0], found) &&
      flatMapResult(conditional);
    /**
     * 식 `side`가 가르는 값의 갈래를 다시 묻는가: `!`·`&&`·`||`로 묶은 것 중 하나가 같은 값의 갈래 비교(`s === "busy"`), 같은 값이나
     * 그것을 가진 객체(`r.kind`의 `r`)를 오른쪽에 둔 `in`, 그것을 통째로 받는 호출(`isOk(r)`, `ts.isIdentifier(node.expression)`),
     * 그 값의 메서드 호출(`s.startsWith("re")`)이다. 그 객체의 다른 속성(`r.retry`), 갈래를 가르지 않는 판정(`typeof s`,
     * `s.length > 0`)은 묻는 것이 아니다.
     */
    const asksAbout = (side, found) => {
      const subject = stripped(found.subject);
      const subjectText = sourceCode.getText(subject);
      const wholes = new Set([
        subjectText,
        ...(subject.type === "MemberExpression"
          ? [sourceCode.getText(stripped(subject.object))]
          : []),
      ]);
      const asks = (node) => {
        const bare = stripped(node);
        if (bare.type === "UnaryExpression" && bare.operator === "!")
          return asks(bare.argument);
        if (bare.type === "LogicalExpression" && bare.operator !== "??")
          return asks(bare.left) || asks(bare.right);
        // 앞 판정이 좁힌 뒤라 남은 갈래가 둘일 수 있어 갈래 수가 아니라 같은 값과의 비교인지로 본다.
        if (bare.type === "BinaryExpression" && equalities.has(bare.operator))
          return [bare.left, bare.right].some(
            (each) => sourceCode.getText(stripped(each)) === subjectText
          );
        if (bare.type === "BinaryExpression" && bare.operator === "in")
          return wholes.has(sourceCode.getText(stripped(bare.right)));
        if (bare.type !== "CallExpression") return false;
        const callee = stripped(bare.callee);
        return (
          bare.arguments.some((argument) =>
            wholes.has(sourceCode.getText(stripped(argument)))
          ) ||
          (callee.type === "MemberExpression" &&
            sourceCode.getText(stripped(callee.object)) === subjectText)
        );
      };
      return asks(side);
    };
    /**
     * 식 `side`가 가르는 값을 읽지 않음이 증명되지 않는가. 가르는 값은 이름 하나에서 정적 속성 이름을 따라간 것(`s`, `e.type`)이어야
     * 하고, `side`가 그 이름을 읽는 자리는 모두 다른 정적 속성으로 갈라져야 한다(`e.payload`). 그 이름 자신이나 그 값까지 이르는 자리
     * (`isFresh(e)`, `e["type"]`, `e?.type`, 계산한 속성), 그 이름에서 값을 받은 변수(`const t = e.type`), 가르는 값을 담은 const가
     * 읽은 변수는 그 값을 읽는 것으로 본다. 그 밖(호출의 값을 가르는 것 등)은 증명할 수 없어 읽는 것으로 본다.
     */
    const readsValue = (side, found) => {
      const path = [];
      let base = stripped(found.subject);
      while (base.type === "MemberExpression") {
        const name = propertyName(base);
        if (name === undefined) return true;
        path.unshift(name);
        base = stripped(base.object);
      }
      if (base.type !== "Identifier") return true;
      const root = resolveName(sourceCode, base);
      if (!root) return true;
      /** `node` 아래(안쪽 함수 포함)에서 읽는 변수들. 속성 이름 자리는 뺀다. */
      const variablesIn = (node) => {
        const variables = new Set();
        walk(node, (inner) => {
          if (inner.type !== "Identifier") return;
          const { parent } = inner;
          if (
            (parent.type === "MemberExpression" &&
              parent.property === inner &&
              !parent.computed) ||
            (parent.type === "Property" &&
              parent.key === inner &&
              !parent.computed &&
              !parent.shorthand)
          )
            return;
          const variable = resolveName(sourceCode, inner);
          if (variable) variables.add(variable);
        });
        return variables;
      };
      const initOf = (variable) =>
        variable.defs.flatMap((def) =>
          def.type === "Variable" && def.node.init ? [def.node.init] : []
        );
      // 가르는 값을 담은 const가 읽은 변수(`const kind = e.type`이면 e)도 같은 값에 닿는다.
      const sources = new Set(
        initOf(root).flatMap((init) => [...variablesIn(init)])
      );
      /** `identifier`(가르는 이름)에서 정적 속성을 따라가다 가르는 값과 다른 속성으로 갈라지는가. */
      const diverges = (identifier) => {
        let at = identifier;
        for (const name of path) {
          while (transparent.has(at.parent.type)) at = at.parent;
          const up = at.parent;
          if (up.type !== "MemberExpression" || up.object !== at) return false;
          const next = propertyName(up);
          if (next === undefined) return false;
          if (next !== name) return true;
          at = up;
        }
        return false;
      };
      let reads = false;
      walk(side, (node) => {
        if (reads || node.type !== "Identifier") return;
        const { parent } = node;
        if (
          (parent.type === "MemberExpression" &&
            parent.property === node &&
            !parent.computed) ||
          (parent.type === "Property" &&
            parent.key === node &&
            !parent.computed &&
            !parent.shorthand)
        )
          return;
        const variable = resolveName(sourceCode, node);
        if (!variable) return;
        if (variable === root) reads = !diverges(node);
        else if (
          sources.has(variable) ||
          initOf(variable).some((init) => variablesIn(init).has(root))
        )
          reads = true;
      });
      return reads;
    };
    /**
     * 판정 `node`(갈래 정보 `found`)에서 이름 없는 갈래가 가는 쪽이 아무 일도 하지 않는가. 이름 없는 갈래에서 판정의 값은 positive면
     * 거짓, 아니면 참이고, `!`·`&&`·`||`를 지나며 그 값이 될 수 있는 것들을 따라간다.
     */
    const others = (node, found) => {
      let at = node;
      let values = new Set([!found.positive]);
      for (;;) {
        const parent = at.parent;
        if (transparent.has(parent.type)) {
          at = parent;
          continue;
        }
        if (parent.type === "UnaryExpression" && parent.operator === "!") {
          values = new Set([...values].map((value) => !value));
          at = parent;
          continue;
        }
        if (parent.type === "LogicalExpression" && parent.operator !== "??") {
          // 문이나 JSX 자식으로 쓴 `판정 && 일`: 이름 없는 갈래에서 오른쪽이 도는가.
          if (
            parent.left === at &&
            (parent.parent.type === "ExpressionStatement" ||
              parent.parent.type === "JSXExpressionContainer")
          )
            return parent.operator === "&&"
              ? !values.has(true)
              : !values.has(false);
          const short = parent.operator === "&&" ? false : true;
          // 다른 쪽이 갈래를 다시 묻는 판정(참·거짓 값)이고 나머지 갈래가 그 판정에 닿으면(왼쪽이면 단락되지 않는 값만) 그 판정이 가른다.
          const other = parent.left === at ? parent.right : parent.left;
          if (
            (parent.right === at ||
              [...values].every((value) => value !== short)) &&
            (typeOf(other).flags & ts.TypeFlags.BooleanLike) !== 0 &&
            asksAbout(other, found)
          )
            return true;
          // 다른 쪽이 가르는 값을 읽지 않으면 나머지 갈래가 가는 쪽은 이 판정이 정한 그대로다: `T || A`는 T로 고른 것과 A로 고른 것의
          // 합이고, A만으로 고르는 것은 갈래를 접지 않는다(`!T && A`는 나머지 갈래를 모두 A로 보내므로 그대로 접기다).
          if (!readsValue(other, found)) {
            at = parent;
            continue;
          }
          values = new Set(
            [...values].flatMap((value) =>
              value === short ? [value] : [true, false]
            )
          );
          at = parent;
          continue;
        }
        break;
      }
      const parent = at.parent;
      const leaves = (statement) =>
        skipsOrFails(
          statement,
          (each) => neverCall(each) || handsOn(each, found),
          neverCall
        );
      if (parent.type === "IfStatement" && parent.test === at) {
        if (
          found.positive &&
          covers(
            ifChain(parent).map((each) => each.test),
            found
          )
        )
          return true;
        return [...values].every((value) =>
          value
            ? leaves(parent.consequent)
            : parent.alternate
              ? leaves(parent.alternate)
              : !exitsStatement(parent.consequent) ||
                continuationSkips(parent, leaves)
        );
      }
      if (parent.type === "ConditionalExpression" && parent.test === at) {
        if (
          found.positive &&
          covers(
            conditionalChain(parent).map((each) => each.test),
            found
          )
        )
          return true;
        // 나머지 쪽이 갈래를 다시 묻는 판정(참·거짓 값)이면 그 판정이 가른다. flatMap에서 나머지를 그대로 남기는 `[r]`은 이름 붙인
        // 쪽이 없음(`[]`)이 아닐 때만 넘김이다(그러면 부정 filter와 같다).
        return [...values].every((value) => {
          const side = value ? parent.consequent : parent.alternate;
          const named = value ? parent.alternate : parent.consequent;
          return (
            givesNothing(side, parent) ||
            passedOn(side, found) ||
            (keeps(side, parent, found) && !givesNothing(named, parent)) ||
            ((typeOf(side).flags & ts.TypeFlags.BooleanLike) !== 0 &&
              asksAbout(side, found))
          );
        });
      }
      // 반복의 몸은 조건이 참인 갈래가 하는 일이다(if의 몸과 같다). 거짓인 갈래는 반복 뒤 코드로 간다.
      if (
        ["WhileStatement", "DoWhileStatement", "ForStatement"].includes(
          parent.type
        ) &&
        parent.test === at
      )
        return !values.has(true) || leaves(parent.body);
      // 값으로 쓴 판정(고르는 술어 포함): 이름 없는 갈래에서 거짓이면 "그 갈래인가"를 물은 것이다.
      return !values.has(true);
    };
    const report = (node, found) =>
      context.report({
        node,
        messageId: "folded",
        data: {
          count: String(found.units),
          type: nameOf(typeOf(found.subject)),
          unnamed: String(found.units - found.named.size),
          test: found.test,
        },
      });
    const check = (node) => {
      const found = membership(node);
      if (!found || found.units - found.named.size < 2) return;
      // 더 큰 판정(`!`, 같은 식의 `||`, const)의 일부면 그쪽에서 본다.
      if (membership(node.parent)) return;
      if (!others(node, found)) report(node, found);
    };
    /** 이름이 판정 자리(if·조건식·반복의 조건, `!`·`&&`·`||`의 한쪽)에 있는가. */
    const inTest = (node) =>
      ((parent) =>
        ([
          "IfStatement",
          "WhileStatement",
          "DoWhileStatement",
          "ForStatement",
          "ConditionalExpression",
        ].includes(parent.type) &&
          parent.test === node) ||
        (parent.type === "UnaryExpression" && parent.operator === "!") ||
        (parent.type === "LogicalExpression" && parent.operator !== "??"))(
        node.parent
      );
    return {
      BinaryExpression: check,
      LogicalExpression: check,
      UnaryExpression: check,
      CallExpression: check,
      Identifier(node) {
        if (!inTest(node)) return;
        // 부정한 판정을 담은 const는 그 초기값에서 짚는다.
        const init = constInit(node);
        if (init && membership(init)?.positive === false) return;
        check(node);
      },
      SwitchStatement(node) {
        const units = subjectUnits(node.discriminant);
        const fallback = node.cases.findIndex((each) => each.test === null);
        if (!units || fallback < 0) return;
        const named = new Set(
          node.cases
            .filter((each) => each.test)
            .map((each) => unitName(each.test))
            .filter((name) => name && units.includes(name))
        );
        if (units.length - named.size < 2) return;
        const body = node.cases[fallback].consequent;
        const found = { subject: node.discriminant };
        const skips =
          body.length === 0
            ? fallback === node.cases.length - 1
            : skipsOrFails(
                { type: "BlockStatement", body },
                (each) => neverCall(each) || handsOn(each, found),
                neverCall
              );
        if (!skips)
          report(node.cases[fallback], {
            subject: node.discriminant,
            units: units.length,
            named,
            test: "default",
          });
      },
    };
  },
};

const commentGuide = "(CODING_STANDARDS.md#comments)";
// lint·TypeScript·시험 러너·번들러가 읽는 지시 주석. 주석 모양 규칙은 이것을 보지 않는다.
const directiveComment =
  /^\s*(eslint|globals? |exported |@ts-|[vc]8 ignore|istanbul |prettier-ignore|@vitest-environment|\/ *<|[@#]__PURE__)/;

/** 지시 주석과 shebang을 뺀 주석. */
function proseComments(sourceCode) {
  return sourceCode
    .getAllComments()
    .filter(
      (comment) =>
        comment.type !== "Shebang" && !directiveComment.test(comment.value)
    );
}

/** 주석의 각 줄에서 블록 주석의 `*` 머리를 뗀 글. */
function commentLines(comment) {
  return comment.value
    .split("\n")
    .map((line) =>
      comment.type === "Block" ? line.replace(/^\s*\*?/, "") : line
    );
}

// 다른 저장소의 이슈(`owner/repo#번호`)·URL 조각·색 값은 잡지 않는다.
const historyMarker = /(?<![\w/])#\d+(?!\w)|\bPR ?#?\d|\d+ ?회차|\bround \d+/iu;
const regexText = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 이 저장소 자신의 이슈·PR 표기(`owner/repo#번호`, 이슈·PR URL). */
const ownHistoryMarker = (repository) => {
  const name = regexText(repository);
  return new RegExp(
    `(?<![\\w.-])${name}#\\d+(?!\\w)|github\\.com/${name}/(?:issues|pull)/\\d+`,
    "iu"
  );
};

/** package.json의 `repository`에서 GitHub 저장소 이름(`owner/repo`). 알아보지 못하는 모양이면 던진다. */
export function githubRepository(repository) {
  const url = typeof repository === "object" ? repository?.url : undefined;
  const found =
    typeof url === "string"
      ? /^git\+https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\.git$/u.exec(url)
      : null;
  if (!found)
    throw new Error(
      "package.json repository must be { url: git+https://github.com/<owner>/<repo>.git }"
    );
  return found[1];
}

const noHistoryComment = {
  meta: {
    /** @type {"suggestion"} */
    type: "suggestion",
    docs: {
      description:
        "keep work history such as issue and PR numbers out of comments",
    },
    schema: [
      {
        type: "object",
        properties: {
          repository: { type: "string", pattern: "^[\\w.-]+/[\\w.-]+$" },
        },
        required: ["repository"],
        additionalProperties: false,
      },
    ],
    messages: {
      history: `주석에 작업 이력(이슈·PR 번호, 회차)이 있습니다. 이력은 git과 PR에 남으니 지우고, 코드로 알 수 없는 이유만 남기세요. 다른 저장소의 이슈는 \`owner/repo#번호\`로 적습니다${commentGuide}.`,
    },
  },
  create(context) {
    const [{ repository }] = context.options;
    const own = ownHistoryMarker(repository);
    return {
      Program() {
        for (const comment of proseComments(context.sourceCode))
          if (historyMarker.test(comment.value) || own.test(comment.value))
            context.report({ loc: comment.loc, messageId: "history" });
      },
    };
  },
};

const noSeparatorComment = {
  meta: {
    /** @type {"suggestion"} */
    type: "suggestion",
    docs: { description: "do not divide code with comments of symbols" },
    schema: [],
    messages: {
      separator: `기호를 반복한 구분선 주석입니다. 코드 묶음은 파일·함수·이름으로 나누고 구분선은 지우세요${commentGuide}.`,
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of proseComments(context.sourceCode))
          if (
            commentLines(comment).some((line) =>
              /^\s*([-=*#~_+])\1{2,}/u.test(line)
            )
          )
            context.report({ loc: comment.loc, messageId: "separator" });
      },
    };
  },
};

const maxCommentLines = 3;
// prettier는 주석을 접지 않으므로, 한 줄로 이어 붙인 긴 주석도 이 폭마다 한 줄로 센다.
const commentLineWidth = 120;

const maxCommentLinesRule = {
  meta: {
    /** @type {"suggestion"} */
    type: "suggestion",
    docs: {
      description: `keep a run of comments within ${maxCommentLines} lines`,
    },
    schema: [],
    messages: {
      tooLong: `이어진 주석이 {{count}}줄입니다(최대 ${maxCommentLines}줄, 긴 줄은 ${commentLineWidth}자마다 한 줄로 셈). 형·함수의 약속은 주석 대신 형·이름, 시험, 문서(GLOSSARY.md·docs/)에 두고, 코드로 알 수 없는 이유만 ${maxCommentLines}줄 안으로 남기세요${commentGuide}.`,
    },
  },
  create(context) {
    return {
      Program() {
        // 줄이 이어진 주석(블록 하나, 또는 바로 다음 줄로 이어지는 주석들)을 한 덩어리로 센다. 빈 줄은 0줄이다.
        const runs = [];
        for (const comment of proseComments(context.sourceCode)) {
          const last = runs.at(-1);
          const lines = commentLines(comment).reduce(
            (sum, line) =>
              sum + Math.ceil(line.trim().length / commentLineWidth),
            0
          );
          if (last && comment.loc.start.line <= last.end + 1) {
            last.lines += lines;
            last.end = comment.loc.end.line;
          } else
            runs.push({ first: comment, lines, end: comment.loc.end.line });
        }
        for (const run of runs)
          if (run.lines > maxCommentLines)
            context.report({
              loc: run.first.loc,
              messageId: "tooLong",
              data: { count: String(run.lines) },
            });
      },
    };
  },
};

export default {
  rules: {
    "no-history-comment": noHistoryComment,
    "no-separator-comment": noSeparatorComment,
    "max-comment-lines": maxCommentLinesRule,
    "no-assertion-on-parsed-data": noAssertionOnParsedData,
    "no-computed-in": noComputedIn,
    "sync-command-timeout": syncCommandTimeout,
    "no-ignored-error": noIgnoredError,
    "no-io-in-unreadable": noIoInUnreadable,
    "no-chained-settled": noChainedSettled,
    "no-silent-exit-status": noSilentExitStatus,
    "no-undeclared-import": noUndeclaredImport,
    "no-cleanup-chain": noCleanupChain,
    "no-process-group-signal": noProcessGroupSignal,
    "no-direct-launch": noDirectLaunch,
    "launch-boundary": launchBoundary,
    "bounded-command": boundedCommand,
    "package-import-scope": packageImportScope,
    "package-entry-only": packageEntryOnly,
    "no-failure-collecting": noFailureCollecting,
    "no-number-signal": noNumberSignal,
    "no-check-then-reopen": noCheckThenReopen,
    "no-own-untrusted-open": noOwnUntrustedOpen,
    "nul-free-file-shape": nulFreeFileShape,
    "git-path-list-nul": gitPathListNul,
    "no-server-not-running": noServerNotRunning,
    "no-absent-call-as-empty": noAbsentCallAsEmpty,
    "no-folded-union-branch": noFoldedUnionBranch,
  },
};
