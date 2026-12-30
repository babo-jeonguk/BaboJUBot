// `no-restricted-syntax`는 설정 블록끼리 덮어써서 runtime·시험의 기존 금지와 함께 걸 수 없으므로 규칙으로 둔다.
import { METHODS } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, join, relative } from "node:path";
import ts from "typescript";
import {
  asyncLaunchers,
  bindingOf,
  builtInErrors,
  combineVisitors,
  extend,
  importSites,
  keyName,
  methodOf,
  moduleName,
  originName,
  originOf,
  propertyName,
  repositoryPath,
  stringOf,
  targetOf,
  variableIn,
  workspacePackages,
} from "./eslint-imports.mjs";
import {
  NeedsTypeInformation,
  contains,
  delayWaits,
  isFunction,
  keptValue,
  onlyExpression,
  onlyWakes,
  skippedCleanupIn,
  skippedSyncCleanupIn,
} from "./eslint-test-rules.mjs";
import {
  commentLineWidth,
  historyComments,
  longCommentRuns,
  maxCommentLines,
  repositoryOption,
  separatorComments,
} from "./comment-judgment.ts";

const wrappers = new Set([
  "AwaitExpression",
  "ChainExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

function unwrap(node) {
  let value = node;
  while (wrappers.has(value.type))
    value =
      value.type === "AwaitExpression" ? value.argument : value.expression;
  return value;
}

function readsOutsideData(node, sourceCode) {
  const value = unwrap(node);
  if (value.type === "LogicalExpression")
    return (
      readsOutsideData(value.left, sourceCode) ||
      readsOutsideData(value.right, sourceCode)
    );
  if (value.type !== "CallExpression") return false;
  const { callee } = value;
  if (originName(sourceCode, callee) === "global:JSON.parse") return true;
  if (callee.type !== "MemberExpression" || callee.computed) return false;
  // 응답 본문과 그 Promise를 잇는 메서드는 호출 결과(출처를 모르는 값)의 메서드라 이름으로 본다.
  switch (callee.property.name) {
    case "json":
    case "postDataJSON":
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

/** 읽은 값의 형을 아직 정하지 않은 표기(`unknown`, `Promise<unknown>`). */
const leavesUnknown = (sourceCode, type) =>
  type.type === "TSUnknownKeyword" ||
  (type.type === "TSTypeReference" &&
    originName(sourceCode, type.typeName) === "global:Promise" &&
    type.typeArguments?.params.every((each) =>
      leavesUnknown(sourceCode, each)
    ) === true);
const isTypeAssertion = (node) =>
  node.type === "TSAsExpression" || node.type === "TSTypeAssertion";

/**
 * 알려진 한계: 읽는 호출에 바로 붙은 단정과, 형을 적은 변수·필드에 바로 담는 것만 본다. 타입 없는 중간 변수, 조건식, 블록
 * 본문이나 함수 이름으로 넘긴 콜백, `globalThis.JSON`을 거친 값의 단정은 잡지 못하며 그 경우는 리뷰가 본다.
 */
const noAssertionOnParsedData = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "Disallow asserting or declaring a type directly on parsed JSON or a response body",
    },
    schema: [],
    messages: {
      asserted:
        "읽자마자 타입을 단정하면 잘못된 입력이 그대로 내려갑니다. `const value: unknown = ...`으로 받고 스키마(safeParse)나 필드 확인으로 좁히세요.",
    },
  },
  create(context) {
    const judge = (node, type, value) => {
      if (
        type &&
        value &&
        !leavesUnknown(context.sourceCode, type) &&
        readsOutsideData(value, context.sourceCode)
      )
        context.report({ node, messageId: "asserted" });
    };
    /** 담는 값에 단정이 붙었으면 그 단정에서 알린다. */
    const judgeDeclared = (node, annotation, value) => {
      if (value && !isTypeAssertion(value))
        judge(node, annotation?.typeAnnotation, value);
    };
    return {
      "TSAsExpression, TSTypeAssertion"(node) {
        judge(node, node.typeAnnotation, node.expression);
      },
      VariableDeclarator(node) {
        judgeDeclared(node, node.id.typeAnnotation, node.init);
      },
      PropertyDefinition(node) {
        judgeDeclared(node, node.typeAnnotation, node.value);
      },
    };
  },
};

const noDefiniteAssignment = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description: "Disallow declaring a value as assigned when it is not",
    },
    schema: [],
    messages: {
      definite:
        "`let x!: T`는 아직 넣지 않은 값을 넣은 것으로 읽게 합니다. Promise의 resolve를 밖으로 꺼내는 자리면 `Promise.withResolvers()`를 쓰고, 그 밖에는 값을 얻은 뒤에 선언하세요.",
    },
  },
  create: (context) => ({
    ":matches(VariableDeclarator, PropertyDefinition, AccessorProperty)[definite=true]":
      (node) => context.report({ node, messageId: "definite" }),
  }),
};

/** `Reflect.has`는 저장소에 쓰는 곳이 없어 보지 않는다. */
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

const urlMakers = new Set(["global:URL", "module:url:URL"]);
/** URL 파서처럼 앞의 공백과 제어 문자(`!`보다 앞선 글자)는 떼고 읽는다. */
const schemeAtStart = /^[^!-\u{10ffff}]*([A-Za-z][A-Za-z\d+.-]*):/u;
/** 식이 뜻하는 주소의 스킴. 상대 주소이거나 알 수 없으면 undefined다. */
function schemeOf(sourceCode, value, seen = new Set()) {
  if (!value) return undefined;
  const node = unwrap(keptValue(sourceCode, unwrap(value)));
  // 자기 이름을 다시 쓰는 초기값은 제자리로 돌아온다.
  if (seen.has(node)) return undefined;
  seen.add(node);
  const inside = (each) => schemeOf(sourceCode, each, seen);
  switch (node.type) {
    case "Literal":
    case "TemplateLiteral": {
      const text = stringOf(node) ?? node.quasis?.[0].value.cooked ?? "";
      return schemeAtStart.exec(text)?.[1]?.toLowerCase();
    }
    case "MemberExpression":
      if (node.object.type === "MetaProperty")
        return node.object.meta.name === "import" &&
          propertyName(node) === "url"
          ? "file"
          : undefined;
      return propertyName(node) === "href" ? inside(node.object) : undefined;
    case "CallExpression":
      return originName(sourceCode, node.callee) === "module:url:pathToFileURL"
        ? "file"
        : undefined;
    case "NewExpression": {
      if (!urlMakers.has(originName(sourceCode, node.callee) ?? ""))
        return undefined;
      const [address, base] = node.arguments;
      return inside(address) ?? inside(base);
    }
    default:
      return undefined;
  }
}

/** 받은 값이 파일 주소인지는 형이 가리지 않아(둘 다 `URL`), 그 자리에서 만든 것과 `const`에 담은 것만 본다. */
const noFileUrlPathname = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description: "turn a file URL into a path with fileURLToPath",
    },
    schema: [],
    messages: {
      pathname:
        "파일 주소의 `pathname`은 경로가 아닙니다. 공백과 한글이 `%20`처럼 남고 Windows에서는 드라이브 앞에 `/`가 붙습니다. `fileURLToPath(주소)`나 `import.meta.dirname`을 쓰세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const judge = (node, name, value) => {
      if (name === "pathname" && schemeOf(sourceCode, value) === "file")
        context.report({ node, messageId: "pathname" });
    };
    return {
      MemberExpression: (node) => judge(node, propertyName(node), node.object),
      VariableDeclarator({ id, init }) {
        if (id.type !== "ObjectPattern" || !init) return;
        for (const property of id.properties)
          if (property.type === "Property")
            judge(property, keyName(property), init);
      },
    };
  },
};

const childProcess = new Set(["child_process", "node:child_process"]);

/** 상한이 없다는 뜻인 값: Node는 `timeout`이 0이거나 없으면 기다림에 끝을 두지 않는다. */
const unbounded = (value) =>
  (value.type === "Literal" && value.value === 0) ||
  (value.type === "Identifier" && value.name === "undefined");

const optionNamed = (node, name) =>
  node.type === "ObjectExpression"
    ? node.properties.find(
        (property) => property.type === "Property" && keyName(property) === name
      )
    : undefined;
const hasTimeout = (node) => {
  const timeout = optionNamed(node, "timeout");
  return timeout !== undefined && !unbounded(timeout.value);
};
const killsAtTimeout = (node) => {
  const kill = optionNamed(node, "killSignal");
  return (
    kill !== undefined &&
    kill.value.type === "Literal" &&
    kill.value.value === "SIGKILL"
  );
};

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

const handlerPositions = new Map([
  ["catch", 0],
  ["then", 1],
]);
const functionTypes = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
]);

/** `catch` 절은 `{ params, body, scope: 절 }`로 넘긴다. */
function droppedError(context, fn) {
  const [param] = fn.params;
  if (!param) return "unnamed";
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

/** 약속에 처리기만 붙이고 같은 약속을 돌려주는 함수(`p.catch(() => {}); return p;`): 오류는 받은 쪽에 그대로 간다. */
function returnsSamePromise(node) {
  const promise = node.callee.object;
  const statement = node.parent;
  if (
    promise.type !== "Identifier" ||
    statement.type !== "ExpressionStatement" ||
    statement.parent.type !== "BlockStatement"
  )
    return false;
  const { body } = statement.parent;
  const next = body[body.indexOf(statement) + 1];
  return (
    next?.type === "ReturnStatement" &&
    next.argument?.type === "Identifier" &&
    next.argument.name === promise.name
  );
}

const listenerMethods = new Set([
  "on",
  "once",
  "addListener",
  "prependListener",
  "prependOnceListener",
]);
/** 끝날 때 오류(없으면 null)를 첫 인수로 넘기는 마지막 인수 콜백을 받는 호출. */
const errorFirstCalls = new Set([
  "execFile",
  "exec",
  "close",
  "write",
  "end",
  "pipeline",
  "finished",
]);

function calledMethod(callee) {
  if (callee.type !== "MemberExpression") return undefined;
  if (!callee.computed) return callee.property.name;
  return callee.property.type === "Literal" &&
    typeof callee.property.value === "string"
    ? callee.property.value
    : undefined;
}

/**
 * 알려진 한계: 이름으로 넘긴 처리기(`.then(settle, settle)`), 기본값·나머지 매개변수로 받는 오류, `void error`처럼 쓰는 척만 하는 처리,
 * `errorFirstCalls` 밖의 오류 우선 콜백(`fs`의 콜백 등), 글로 넣는 코드(OpenCode plugin·컨테이너 확인 스크립트의 문자열)는 판정하지 않으며 리뷰가 본다.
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
      unnamed: `오류를 받지 않고 버리면 왜 버리는지 보이지 않습니다. 오류를 받아 검사하거나, 원인(cause)으로 넘겨 던지세요. ${ignoredErrorGuide}`,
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
        if (position !== undefined) {
          if (returnsSamePromise(node)) return;
          handler = node.arguments[position];
        } else if (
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

/** 외부 명령 결과를 0과 견주는 식이면 실패 쪽 갈래(`"consequent"`·`"alternate"`). */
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

function emptyValue(node) {
  if (!node) return true; // return; 값 없음
  if (node.type === "Literal")
    return node.value === "" || node.value === null || node.value === false;
  if (node.type === "Identifier") return node.name === "undefined";
  if (node.type === "ArrayExpression") return node.elements.length === 0;
  if (node.type === "ObjectExpression") return node.properties.length === 0;
  return false;
}

function returnsEmpty(statement) {
  if (!statement) return false;
  if (statement.type === "BlockStatement")
    return statement.body.length === 1 && returnsEmpty(statement.body[0]);
  return statement.type === "ReturnStatement" && emptyValue(statement.argument);
}

/** 알려진 한계: 0과 견준 결과를 바로 돌려주는 식(`return code === 0`), 이름을 바꾼 결과 필드, 여러 조건을 묶은 식은 보지 않는다. */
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

const ioPrefix =
  /^(read|write|append|open|exists|realpath|copyFile|mkdir|unlink|rename|spawn|execFile|execSync|fork)/;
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

/** 정규식의 `exec`와 겹치는 child_process `exec`는 가져온 이름으로 부를 때만 본다. */
function ioCallName(callee) {
  if (callee.type === "Identifier" && callee.name === "exec") return "exec";
  return calleeNames(callee).find(
    (name) => ioNames.has(name) || ioPrefix.test(name) || /Sync$/.test(name)
  );
}

/** failure.ts와 그것을 `export *`로 다시 내보내는 패키지 입구. */
const failureFiles = new Set([
  "packages/contracts/src/failure",
  "packages/contracts/src/index",
]);
function failureTool(context, node, name) {
  const origin = originOf(context.sourceCode.getScope(node), node);
  return (
    origin?.module !== undefined &&
    origin.path.length === 1 &&
    origin.path[0] === name &&
    failureFiles.has(targetOf(context.filename, origin.module)?.file)
  );
}

/** 함수를 담은 이름은 부른 결과가 아니므로 그 초기값을 보지 않는다. */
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
      const variable = bindingOf(context.sourceCode, inner);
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

/** `await` 아래는 기다려 끝난 값이라 그 안의 실패는 settled가 아니라 둘러싼 함수로 간다. */
function awaitedWithin(inner, root) {
  for (let node = inner; node; node = node.parent) {
    if (node.type === "AwaitExpression") return true;
    if (node === root) return false;
  }
  return false;
}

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
        "settled의 인자에서 {{how}} 다음 일을 잇습니다. settled는 실패를 받지 않으므로 이은 일의 실패도 원인 없이 버려집니다. 화면의 저장 성공 뒤 일은 mutate의 onSuccess로, 실패해도 이어갈 일은 continueAfterFailure로 원인을 남기고, 정리는 그 실패가 결과를 기다리는 쪽에 닿게 정리를 붙인 promise를 돌려주세요(docs/agents/CODING_STANDARDS.md#product-code).",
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

/** 판정은 호출 이름으로 하므로 같은 이름의 순수 함수(`text()`·`request()` 등)도 짚는다. 그런 함수는 콜백 밖에서 부르고 결과만 해석한다. */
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
    const { visitorKeys } = context.sourceCode;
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
  "서로 무관한 정리는 모두 시도하고 실패를 모아 알리세요. 정리마다 catch를 두고 실패를 모아 원래 실패와 함께 던지거나(`AggregateError`로 모으거나 원래 실패를 원인으로 둔 오류에 함께 담음, apps/server/src/app.ts의 실패한 시작 끄기), 스크립트는 attemptAll(@babojubot/contracts)로 모두 시도합니다. 실패를 스스로 기록하고 던지지 않는 정리(실행 시도 폴더의 `remove` 등)끼리는 Promise.all로 함께 시작해 한 번 기다립니다. 동기 정리는 정리마다 continueAfterFailure(@babojubot/contracts)로 실패를 남기고 다음 정리로 갑니다. 앞 단계가 끝나야 안전한 단계(서비스를 닫은 뒤 그 이벤트 흐름이 끝나기를 기다림)는 그 순서를 이름으로 드러낸 함수 하나로 묶습니다.";

/**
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

/** 번호나 이름으로 프로세스를 끄거나 찾는 명령(경로를 떼고 소문자로, `.exe` 없이). `ps`는 대상(`-p`)이 보이지 않으면 찾는 것이다. */
const numberCommands = new Map([
  ["kill", "signal"],
  ["pkill", "signal"],
  ["killall", "signal"],
  ["taskkill", "signal"],
  ["pgrep", "search"],
  ["pidof", "search"],
  ["tasklist", "search"],
]);
const shells = new Set(["sh", "bash", "dash", "zsh"]);
export const processLaunchers = new Map([
  ["launchTree", "option"],
  ["runTree", "option"],
  ["runForAnswer", "option"],
  ["runCommand", "first"],
  ["readCommand", "first"],
  // 시험 도움(`/test-support`): 확인 명령을 띄운다.
  ["commandFailure", "first"],
  // 시험 도움(`/test-cleanup`): 하위 프로그램을 띄우는 프로그램을 소유자의 트리 실행으로 끝까지 돌린다.
  ["ownedTreeRun", "ownerOption"],
]);
export const processNonLaunchers = [
  "afterOutput",
  "FifoNotMade",
  "makeFifo",
  "releaseReaderAtClose",
  "prepareSupervisor",
  "supervisorEndMs",
  "treeStopLimitMs",
  "ensureSupervisor",
  "unconfirmedEnd",
  "LeftRun",
  "recordFile",
  "supervisorBoot",
  "onlyOutsideLeft",
  "knownProgramsEnded",
  "stopProblemOf",
  "requireSupervisor",
  "TreeLaunchRefused",
  "TreeStopFailure",
  "OutputOpenAfterEnd",
  "CommandOutputOpen",
  "TimeoutFailure",
  "withinOn",
  "pauseOn",
  "repeatOn",
  "createLateWork",
  "TestResourceFailure",
  "TestResourceMisuse",
  "ReadyLineFailure",
  "RequiredTestFailure",
  "CommandCheckFailure",
  "NotAProcessNumber",
  "suiteRefusal",
  "vitestTeardownMs",
  "reportAfter",
  "requestLimitMs",
  "TestAcquireFailure",
  "SwapAlreadyArmed",
  "CallArmingEnded",
  "BoundChildFailure",
  "boundChild",
  "listenAttempt",
  "listeningAddress",
  "fakePrograms",
  "encodeMessage",
  "MessageReader",
  "shellLauncher",
  "FakeProgramBroken",
  "endActed",
  "breakFake",
  "expectSubcommand",
  "FakeFault",
  "processStartTicks",
  "cleanThroughSupervisor",
  "removeFolder",
  "isTransientFileFailure",
  "folderRemoval",
  "removeFolderWithin",
  "lifelineHolder",
  "lifelineClosed",
  "endLifeline",
  "LifelineFailure",
  "ownedConnect",
  "ownedSocket",
  "acquireListener",
  "acquireClosable",
  "acquireRun",
  "separateCleanup",
  "ownedTreeRunCapMs",
  "awaitedLater",
  "acquireLifelines",
  "watchLifelines",
  "hold",
  "testFolders",
  "testedRoundsOn",
  "runSuiteSetup",
  "acquireRunFolder",
  "refuseRealUserInRunFolder",
  "entryState",
  "setup",
  "testRunFolder",
  "OutputLines",
  "lineMatching",
  "OrganizationStreamFailure",
  "readOnEvent",
  "pollFor",
  "boundedBy",
  "ownedUntil",
  "observeWithin",
  "manualClock",
  "unreadableByMode",
  "unwritableByMode",
  "fileLinks",
  "probeEnvironment",
  "python3",
  "dualStack",
  "endsItselfBy",
  "needs",
  "noteCase",
  "endCase",
  "absenceOf",
  "missingOn",
  "probedNeed",
  "testSystem",
  "NotATestSystem",
  "skipText",
  "SkipRecordInvalid",
  "readSkipText",
  "skipProblems",
  "skipProblemText",
  "reportedPid",
  "armSwap",
  "swapRaceRounds",
  "SwapRaceFailure",
  "swapAfter",
  "callArming",
  "callAttribution",
  "folderHolds",
  "insideFolder",
  "isEither",
  "isJsonObject",
  "isListOf",
  "isMaybe",
  "isNumber",
  "isObjectOf",
  "isOneOf",
  "isText",
  "readJson",
  "realPlace",
  "watchDiagnostics",
  "diagnosticsIn",
  "failureOf",
  "sameAs",
  "isFailureOf",
  "failureShape",
  "failureNodes",
  "StageTimeout",
  "stagesOf",
  "testBudgetOf",
  "ciStepMs",
  "nodeTestMs",
  "runnerTestMs",
  "UnjudgedStep",
  "roundRecord",
  "tieredRounds",
  "runnerTimeoutRefused",
  "ownedTest",
];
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
const commandName = (file) =>
  file
    .split(/[\\/]/)
    .at(-1)
    .toLowerCase()
    .replace(/\.exe$/, "");
/** 명령과 인자의 글자들. 글자로 적지 않은 자리는 undefined이고, 인자를 목록으로 적지 않았으면 명령만 돌려준다. */
function launchedWords(kind, args, read = stringOf) {
  const words = (node) =>
    node?.type === "ArrayExpression" ? node.elements.map(read) : [];
  if (kind === "first") return [read(args[0]), ...words(args[1])];
  const options = kind === "ownerOption" ? args[1] : args[0];
  if (options?.type !== "ObjectExpression") return [];
  const listed = (key) =>
    words(
      options.properties.find(
        (property) => property.type === "Property" && keyName(property) === key
      )?.value
    );
  return [...listed("command"), ...listed("args")];
}
/** 명령 줄을 셸의 구분자로 나눈 명령마다의 낱말. */
const commandsInLine = (line) =>
  line.split(/[;&|()`{}\n]+/).map((command) => command.trim().split(/\s+/));
/** 셸에 글로 넘긴 명령 줄(`sh -c "…"`). 한 글자 옵션은 묶어 쓸 수 있다(`-lc`). */
function shellLine(words) {
  const [file, ...args] = words;
  if (file === undefined || !shells.has(commandName(file))) return undefined;
  const at = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg ?? ""));
  return at === -1 ? undefined : args[at + 1];
}
function numberCommandIn(words) {
  const [file, ...args] = words;
  if (file === undefined) return undefined;
  const name = commandName(file);
  if (shells.has(name)) {
    const line = shellLine(words);
    return line === undefined
      ? undefined
      : firstNumberCommand(commandsInLine(line));
  }
  if (name === "ps") return args.includes("-p") ? undefined : "search";
  return numberCommands.get(name);
}
function firstNumberCommand(commands) {
  for (const words of commands) {
    const found = numberCommandIn(words);
    if (found) return found;
  }
  return undefined;
}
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
/** 넘긴 글이 프로그램이 되어 도는 자리: 띄우는 호출, 연결을 쥐는 프로그램의 문장(`hold`·`lifelineHolder`), 파일로 쓰는 글. */
const programWriters = new Set(
  ["fs", "fs/promises"].flatMap((module) =>
    ["writeFile", "writeFileSync"].map((name) => `module:${module}:${name}`)
  )
);
function runsItsText(context, callee) {
  const name = originName(context.sourceCode, callee) ?? "";
  return (
    programWriters.has(name) ||
    calledMethod(callee) === "hold" ||
    name.split(":").at(-1) === "lifelineHolder"
  );
}
const signalText = /\bprocess\s*(?:\?\.|\.)\s*kill\b/;
/** 인자 안의 글과, 그 인자가 이름으로 가리키는 상수의 글에 `process.kill`이 있는가. 함수 안과 다른 값의 흐름은 따라가지 않는다. */
function signalsInText(sourceCode, node, seen = new Set()) {
  if (!node || seen.has(node) || isFunction(node)) return false;
  seen.add(node);
  const inside = (child) => signalsInText(sourceCode, child, seen);
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" && signalText.test(node.value);
    case "TemplateLiteral":
      return (
        node.quasis.some(({ value }) => signalText.test(value.cooked ?? "")) ||
        node.expressions.some(inside)
      );
    case "Identifier": {
      const def = variableIn(sourceCode.getScope(node), node.name)?.defs[0];
      return (
        def?.type === "Variable" &&
        def.parent.kind === "const" &&
        def.node.id.type === "Identifier" &&
        inside(def.node.init)
      );
    }
    case "ArrayExpression":
      return node.elements.some(inside);
    case "ObjectExpression":
      return node.properties.some((property) => inside(property.value));
    case "BinaryExpression":
      return inside(node.left) || inside(node.right);
    case "CallExpression":
      return node.arguments.some(inside);
    default:
      return false;
  }
}

/** 구조 분해(선언, 대입, 기본값)로 꺼내는 자리마다 그 값의 출처를 넘긴다. `found`가 참을 돌려준 자리의 안쪽은 보지 않는다. */
const takenByPattern = (sourceCode, found) => {
  const descend = (pattern, origin) => {
    if (pattern.type === "AssignmentPattern") descend(pattern.left, origin);
    if (pattern.type !== "ObjectPattern" || !origin) return;
    for (const property of pattern.properties) {
      if (property.type !== "Property") continue;
      const name = keyName(property);
      if (name === undefined) continue;
      const from = extend(origin, name);
      if (!found(property, from)) descend(property.value, from);
    }
  };
  const take = (pattern, value) => {
    if (value) descend(pattern, originOf(sourceCode.getScope(value), value));
  };
  return {
    VariableDeclarator: ({ id, init }) => take(id, init),
    AssignmentExpression: ({ left, right }) => take(left, right),
    AssignmentPattern: ({ left, right }) => take(left, right),
  };
};

/** `process`의 함수를 얻는 자리마다 그 이름의 판정을 부른다: 꺼내 쓰기, 가져오기, 다시 내보내기, 구조 분해. 다른 이름을 거친 것도 얻은 자리에서 한 번 걸린다. */
const processReferences = (sourceCode, judges) => {
  const judgeOf = (node) =>
    judges.get(
      (originName(sourceCode, node) ?? "").replace(/^global:process\./, "")
    );
  return {
    MemberExpression(node) {
      judgeOf(node)?.(node);
    },
    ImportSpecifier(node) {
      judgeOf(node.local)?.(node);
    },
    ExportSpecifier(node) {
      const { source } = node.parent;
      if (source && /^(?:node:)?process$/.test(source.value))
        judges.get(node.local.name ?? node.local.value)?.(node);
    },
    ...takenByPattern(sourceCode, (property, { global, path }) => {
      const judge =
        global === "process" && path.length === 1
          ? judges.get(path[0])
          : undefined;
      judge?.(property);
      return judge !== undefined;
    }),
  };
};

/**
 * 부르는 모양이 아니라 `kill`을 얻는 자리를 본다: 신호 0, 자기 자신, 이름을 바꾸거나 넘긴 것도 같다. 알려진 한계: 실행하며 만든 글, 변수로
 * 받은 명령, 지역 도움에 넘긴 글은 따라가지 않으며 리뷰가 본다.
 */
const noNumberSignal = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "leave signalling and searching for processes by number to the supervisor, which holds the process it checked",
    },
    schema: [],
    messages: {
      signal:
        "번호(pid)로 프로세스에 신호를 보내거나 살아 있는지 묻습니다. 그 사이 번호가 다른 프로그램에 다시 주어질 수 있습니다. 번호는 기록과 진단 값이지 제어 핸들이 아닙니다. 직접 띄운 자식·트리(launchTree의 stop(), @babojubot/process) 또는 등록된 상대의 연결(acquireLifelines, @babojubot/process/lifelines)을 사용하고, 서버와 실행기가 함께 죽은 뒤의 남은 프로그램은 재시작 복구의 cleanThroughSupervisor(@babojubot/process/recovery)로 끄세요. 끝을 확인하지 못하면 원인과 폴더를 남기세요.",
      search:
        "이름이나 명령 줄로 프로세스를 찾습니다. 같은 글을 가진 다른 프로그램이 걸리고, 찾은 번호는 그 사이 다른 프로그램에 다시 주어질 수 있으며, 아무도 찾지 못한 것은 끝났다는 증거가 아닙니다. 직접 띄운 자식·트리 또는 등록된 상대의 연결(acquireLifelines, @babojubot/process/lifelines)로 보고, 끝을 확인하지 못하면 원인과 폴더를 남기세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const signal = (node) => context.report({ node, messageId: "signal" });
    return {
      ...processReferences(sourceCode, new Map([["kill", signal]])),
      CallExpression(node) {
        const { callee, arguments: args } = node;
        const kind = launcherKind(context, callee);
        if (kind) {
          const found = firstNumberCommand(
            kind === "line"
              ? commandsInLine(stringOf(args[0]) ?? "")
              : [launchedWords(kind, args)]
          );
          if (found) context.report({ node, messageId: found });
        }
        if (
          (kind || runsItsText(context, callee)) &&
          args.some((argument) => signalsInText(sourceCode, argument))
        )
          signal(node);
      },
    };
  },
};

const afterOutputFile = "packages/process/src/after-output";
/** 알려진 한계: 자식에게 넘기는 프로그램 글 안의 `process.exit()`과 계산한 이름은 보지 않으며 리뷰가 본다. */
const exitAfterOutput = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "end the process only once its output has gone through, in one shape",
    },
    schema: [],
    messages: {
      exit: "`process.exit()`은 파이프로 이어진 표준 출력·오류에 아직 쓰지 못한 출력을 버립니다. `process.exit(await afterOutput(코드))`(@babojubot/process/after-output) 모양으로만 끝내세요. 막힌 출력을 기다릴 수 없는 비상 종료는 `afterOutput(코드, { urgent: 시계 })`입니다. 저장소의 모듈을 가져올 수 없는 프로그램은 `process.exitCode`를 정하고 붙드는 것을 놓아 스스로 끝나게 합니다. 다른 이름을 붙이거나 함수로 넘기지 않습니다.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const isAfterOutput = (callee) => {
      const origin = originOf(sourceCode.getScope(callee), callee);
      return (
        origin?.module !== undefined &&
        origin.path.join(".") === "afterOutput" &&
        targetOf(context.filename, origin.module)?.file === afterOutputFile
      );
    };
    const exits = (node) => {
      const { parent } = node;
      const [code, ...rest] =
        parent.type === "CallExpression" && parent.callee === node
          ? parent.arguments
          : [];
      if (
        code?.type === "AwaitExpression" &&
        rest.length === 0 &&
        code.argument.type === "CallExpression" &&
        isAfterOutput(code.argument.callee)
      )
        return;
      context.report({ node, messageId: "exit" });
    };
    const refused = (node) => context.report({ node, messageId: "exit" });
    return processReferences(
      sourceCode,
      new Map([
        ["exit", exits],
        ["reallyExit", refused],
      ])
    );
  },
};

const pgCtlFile = /(?:^|[\\/])pg_ctl(?:\.exe)?$/i;
/**
 * 부르는 모양이 아니라 `pg_ctl`의 경로를 쓰는 자리를 본다. 사용자에게 알리는 글도 같다: 잠금 파일만 보고 끄라고 하면 남의 프로그램을 끄게
 * 할 수 있다. 알려진 한계: 이름을 글 속에 바로 적은 것은 따라가지 않으며 리뷰가 본다.
 */
const noPgCtlRun = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "start and stop embedded Postgres only through its supervised tree",
    },
    schema: [],
    messages: {
      run: "pg_ctl을 돌리거나 그 경로를 씁니다. pg_ctl은 잠금 파일의 번호로 신호하므로 그 사이 번호가 다른 프로그램에 다시 주어질 수 있고, 서버가 갑자기 끝나면 Postgres를 끌 쪽이 남지 않습니다. 켜기는 launchTree(@babojubot/process), 끄기와 끝의 확인은 그 트리의 stop()(시험이 갑자기 죽이는 것은 killLeader()), 남이 폴더를 쥐었는지는 awaitClusterUse(cluster-use.ts)로 하세요. 사용자에게도 이 명령으로 끄라고 하지 않고, 폴더를 쓰는 인스턴스가 있는지 확인하라고 알립니다.",
    },
  },
  create(context) {
    const report = (node) => context.report({ node, messageId: "run" });
    const isPgCtl = ({ key, property }) => {
      const name = key ?? property;
      return pgCtlFile.test(name.name ?? stringOf(name) ?? "");
    };
    const pathText = (node) => {
      if (
        pgCtlFile.test(stringOf(node) ?? "") &&
        node.parent.type !== "MemberExpression" &&
        node.parent.type !== "Property"
      )
        report(node);
    };
    return {
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern") return;
        for (const property of node.id.properties) {
          if (property.type !== "Property" || !isPgCtl(property)) continue;
          for (const variable of context.sourceCode.getDeclaredVariables(node))
            if (property.value === variable.identifiers[0])
              for (const { identifier, init } of variable.references)
                if (!init) report(identifier);
        }
      },
      MemberExpression(node) {
        if (isPgCtl(node)) report(node);
      },
      Literal: pathText,
      TemplateLiteral: pathText,
    };
  },
};

/** `extends Error`와 `super()`, 실패를 모으는 `AggregateError`는 만드는 것으로 세지 않는다. */
const noBareError = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description: "tell failures apart by a class and a code, not by text",
    },
    schema: [],
    messages: {
      bare: "내장 오류를 바로 만듭니다. 받는 쪽과 로그·시험이 글로만 구별하게 됩니다. 이름(`name`)과 `code`를 가진 실패 class로 던지세요: 그 파일이나 패키지에 뜻이 맞는 class가 있으면 거기에 code를 더하고, 일어날 수 없는 자리와 잘못 부른 것은 invariantBroken·unreachable(@babojubot/contracts/failure)로 보냅니다. 원래 오류는 `cause`로 남깁니다.",
    },
  },
  create(context) {
    const check = (node) => {
      if (builtInErrors.has(originName(context.sourceCode, node.callee) ?? ""))
        context.report({ node, messageId: "bare" });
    };
    return { NewExpression: check, CallExpression: check };
  },
};

/** 실패 class는 간접으로 물려받은 것까지 자기 이름을 가진다: 없으면 `failureCode`와 로그가 부모의 이름을 낸다. */
const namedFailure = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description: "every failure class carries its own name as a literal",
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      unnamed:
        '실패 class에 자기 이름이 없습니다(부모의 형을 알 수 없으면 실패일 수 있다고 봅니다). `failureCode`와 로그가 부모의 이름("Error" 등)을 내어 글로만 구별됩니다. class에 이름을 붙이고 같은 글자를 필드로 두세요: `override readonly name = "그 class 이름"`. 부모의 `name`이 글자 형이라 바꿀 수 없으면 부모의 필드에 `: string`을 붙입니다.',
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program)
      throw new NeedsTypeInformation("product/named-failure");
    const { program } = services;
    const checker = program.getTypeChecker();
    const builtInError = (type) =>
      type.symbol?.name === "Error" &&
      (type.symbol.declarations ?? []).some((declaration) =>
        program.isSourceFileDefaultLibrary(declaration.getSourceFile())
      );
    /** 부모의 형을 모르면(any) 실패일 수 있다고 본다. */
    const failure = (type) =>
      (type.flags & ts.TypeFlags.Any) !== 0 ||
      builtInError(type) ||
      (type.isIntersection()
        ? type.types
        : (checker.getBaseTypes(type.target ?? type) ?? [])
      ).some(failure);
    const ownName = (node) =>
      node.body.body.some(
        (member) =>
          member.type === "PropertyDefinition" &&
          !member.static &&
          keyName(member) === "name" &&
          member.value?.type === "Literal" &&
          member.value.value === node.id?.name
      );
    const check = (node) => {
      if (!node.superClass || ownName(node)) return;
      const { symbol } = services.esTreeNodeToTSNodeMap.get(node);
      if (failure(checker.getDeclaredTypeOfSymbol(symbol)))
        context.report({ node: node.id ?? node, messageId: "unnamed" });
    };
    return { ClassDeclaration: check, ClassExpression: check };
  },
};

/** 같은 값 하나를 묻고 꺼내는 식만 본다. 갈래를 나눠 쓰거나 다른 글로 갈음하는 것은 사본이 아니다. */
const failureMessageOnly = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description: "take a failure's text only through failureMessage",
    },
    schema: [],
    messages: {
      copied:
        "실패의 글을 꺼내는 식을 다시 적었습니다. 이 식이 퍼지면 원인을 버리고 글만 옮기는 모양도 함께 퍼집니다. 사람에게 보일 글은 failureMessage(@babojubot/contracts/failure)로 꺼내고, 실패를 새로 만들 때는 원래 오류를 `cause`로 넘깁니다. 패키지를 설치하기 전에 도는 스크립트는 String(…)을 씁니다.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const text = (node) => sourceCode.getText(node);
    return {
      ConditionalExpression(node) {
        const { test, consequent, alternate } = node;
        if (
          test.type === "BinaryExpression" &&
          test.operator === "instanceof" &&
          originName(sourceCode, test.right) === "global:Error" &&
          propertyName(consequent) === "message" &&
          text(consequent.object) === text(test.left) &&
          alternate.type === "CallExpression" &&
          originName(sourceCode, alternate.callee) === "global:String" &&
          alternate.arguments.length === 1 &&
          text(alternate.arguments[0]) === text(test.left)
        )
          context.report({ node, messageId: "copied" });
      },
    };
  },
};

const crossSpawn = "cross-spawn";
const launchAlternatives =
  "오래 도는 자식은 공용 실행으로 띄우세요: launchTree(@babojubot/process, 그 패키지 안은 launch.ts)가 띄우면서 그 트리를 끄는 stop()을 함께 돌려줍니다(Linux·macOS는 프로세스 그룹과 표식, Windows는 묶음). 끝까지 돌릴 짧은 명령은 runTree가 상한·취소에서 트리를 끄고 확인합니다. 결과를 기다려도 되는 짧은 명령은 timeout을 둔 동기 실행(execFileSync·spawnSync)을 씁니다. 트리를 끄면 안 되는 실행(그 자체가 데몬을 띄움)만 eslint.config.js의 launchOwners에 이유와 함께 올립니다.";

const launchModule = (source) =>
  childProcess.has(source)
    ? "child_process"
    : source === crossSpawn
      ? crossSpawn
      : undefined;

/** 동기 실행(`*Sync`, cross-spawn `.sync`)의 상한은 `sync-command-timeout`이 본다. 알려진 한계: 모듈 객체를 다른 변수·함수로 넘긴 뒤의 호출은 따라가지 않는다. */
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
      if (!module || site.typeOnly) return;
      switch (site.kind) {
        case "resolve":
          return;
        case "dynamic":
          return report(site.node, `${site.source}의 dynamic import`, "loaded");
        case "require":
          return report(
            site.node,
            `${site.loader}("${site.source}")`,
            "loaded"
          );
        case "export":
          if (site.names.some((n) => n.imported === "*"))
            return report(site.node, `${site.source}의 export *`);
          break;
        case "import":
          break;
      }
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
      // 불러오는 호출(`require`·`import()`)의 구조 분해는 가져오는 자리(위)가 본다.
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
          const name = keyName(property);
          if (name === undefined) report(property, `${where}[…]`);
          else if (banned(module, name)) report(property, `${where}.${name}`);
        }
      },
    });
  },
};

const boundaryLaunchers = new Set([
  "child_process",
  "node:child_process",
  "cross-spawn",
]);
const boundaryLoaders = new Set(["module", "node:module"]);
/** createRequire가 만든 함수와 getBuiltinModule은 그 함수를 얻는 길(node:module, getBuiltinModule)을 막아 알린다. */
const boundaryLoadersSeen = new Set([
  "import",
  "export",
  "import()",
  "require",
  "import =",
]);

/** 이름을 부르거나 그 타입을 읽는 것 말고는, 값이 다른 이름이나 다른 파일로 나갈 수 있는 자리다. */
const handsOver = ({ identifier }) =>
  !(
    (identifier.parent.type === "CallExpression" &&
      identifier.parent.callee === identifier) ||
    identifier.parent.type === "TSTypeQuery"
  );

/** 계산한 경로의 import·getBuiltinModule·process의 계산한 이름은 eslint.config.js의 launchBoundary가 no-restricted-syntax로 막는다. */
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
        properties: {
          message: { type: "string" },
          // 패키지가 스스로 띄우는 파일. 확장자를 뗀 저장소 기준 경로로 적는다.
          ownLauncher: { type: "string" },
          // 이 자리에 열어 준 띄우는 길 하나. 없으면 둘 다 닫혀 있다.
          allows: { enum: ["programs", "ownLauncher"] },
        },
        required: ["message"],
        additionalProperties: false,
      },
    ],
    messages: {
      launch: "{{source}}: {{message}}",
      ownLauncher: "{{source}}: {{message}}",
      handedOver:
        "{{source}}: 이 파일은 띄우는 함수를 이름으로 가져와 부르기만 합니다. 다시 내보내거나 다른 이름·인자로 넘기면 허용하지 않은 파일이 띄울 수 있습니다. {{message}}",
      loader:
        "{{source}}: node:module은 createRequire·Module._load처럼 import 검사를 거치지 않고 모듈을 불러오는 길이 있어 child_process 금지를 피합니다. 패키지는 import로 가져오세요. {{message}}",
    },
  },
  create(context) {
    const { message, ownLauncher, allows } = context.options[0];
    const checkCalls = (site, report) => {
      for (const name of site.names) {
        if (name.typeOnly) continue;
        if (site.loader !== "import" || name.imported === "*")
          return report(site.node, "handedOver");
        for (const variable of context.sourceCode.getDeclaredVariables(
          name.node
        ))
          for (const reference of variable.references.filter(handsOver))
            report(reference.identifier, "handedOver");
      }
    };
    return importSites(context, (site) => {
      if (site.typeOnly || !boundaryLoadersSeen.has(site.loader)) return;
      const report = (node, messageId) =>
        context.report({
          node,
          messageId,
          data: { source: site.source, message },
        });
      if (boundaryLoaders.has(site.source)) return report(site.node, "loader");
      if (boundaryLaunchers.has(site.source)) {
        if (allows !== "programs") report(site.node, "launch");
        return;
      }
      if (
        ownLauncher === undefined ||
        targetOf(context.filename, site.source)?.file !== ownLauncher
      )
        return;
      if (allows === "ownLauncher") checkCalls(site, report);
      else report(site.node, "ownLauncher");
    });
  },
};

/** 알려진 한계: 모듈 객체를 다른 변수로 넘긴 뒤의 호출, 옵션을 변수로 넘긴 `spawn`의 `timeout`은 보지 않는다. */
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
 * `packages`는 패키지 이름마다 이 자리에서 가져와도 되는 입구(패키지 이름 경로)의 목록이고, 빈 목록이면 그 패키지를 가져오지 않는다.
 * 입구가 아닌 안쪽 파일은 이 규칙이 보지 않는다(다른 패키지 안쪽과 내보내지 않은 하위 경로는 product/package-entry-only가 본다).
 */
const importScopeAlternatives =
  "프로세스 띄우기·끄기와 짧은 명령은 @babojubot/process(launchTree·runTree·runCommand·readCommand), 시험의 정리 도움은 @babojubot/process/test-cleanup·/remove-folder·/lifelines·/testing에 있습니다. 서버와 함께 죽은 실행의 정리와 부팅을 읽는 입구(@babojubot/process/recovery)는 runtime의 재시작 복구만 씁니다. 다른 곳은 띄울 때 launchTree가 돌려준 stop()으로 끕니다(docs/architecture/architecture.md 패키지 구성).";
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
        "{{source}}: 다른 패키지({{name}})의 폴더 안을 상대 경로로 가져옵니다. 그 패키지 안을 바꿀 때 함께 깨지고, 패키지 경계를 넘는 모양이 퍼집니다. 패키지 이름으로 그 package.json exports의 입구({{entries}})에서 가져오세요. 필요한 것이 입구에 없으면 그 패키지 exports에 의미 있는 입구를 더합니다(시험 전용이면 시험 입구로). docs/architecture/architecture.md 패키지 구성",
      unexported:
        "{{source}}: {{name}}이 package.json exports로 내보내지 않은 하위 경로입니다. 내보낸 입구({{entries}})에서 가져오세요. 필요한 것이 입구에 없으면 그 패키지 exports에 의미 있는 입구를 더합니다(시험 전용이면 시험 입구로). docs/architecture/architecture.md 패키지 구성",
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

function mentions(node, names) {
  let found = false;
  walk(node, (inner) => {
    if (found || inner.type !== "Identifier" || !names.has(inner.name)) return;
    const parent = inner.parent;
    const namesProperty =
      (parent?.type === "MemberExpression" &&
        parent.property === inner &&
        !parent.computed) ||
      (parent?.type === "Property" &&
        parent.key === inner &&
        !parent.computed &&
        !parent.shorthand);
    if (!namesProperty) found = true;
  });
  return found;
}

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

const calleeName = (callee) =>
  callee.type === "Identifier" ? callee.name : calledMethod(callee);

function failureHandlerArgument(call, context) {
  // continueAfterFailure를 먼저 출처로 본다: 이름공간 속성이면 아래 메서드 분기가 먼저 돌아 놓친다.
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

function handlerFunction(sourceCode, node) {
  if (!node) return undefined;
  if (functionTypes.has(node.type)) return node;
  if (node.type !== "Identifier") return undefined;
  const definition = bindingOf(sourceCode, node)?.defs[0]?.node;
  if (definition?.type === "FunctionDeclaration") return definition;
  if (
    definition?.type === "VariableDeclarator" &&
    definition.init &&
    functionTypes.has(definition.init.type)
  )
    return definition.init;
  return undefined;
}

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

/** 본문 실패를 처리기 밖 변수에 담는 모양은 한 실패의 결과를 값으로 넘기는 한 번 기록과 모양이 같아 보지 않으며 리뷰가 본다. */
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
    const points = [];
    const checked = new Set();
    const outside = (target, owner) => {
      let root = target;
      while (root.type === "MemberExpression" || root.type === "CallExpression")
        root = root.type === "MemberExpression" ? root.object : root.callee;
      if (root.type !== "Identifier") return root.type === "ThisExpression";
      const definition = bindingOf(sourceCode, root)?.defs[0]?.name;
      return !definition || !contains(owner, definition);
    };
    /** 받은 오류를 넘겨 부르는 같은 파일의 함수는 한 단계만 따라간다. 그 함수가 다시 부르는 함수는 받은 값을 쓰는 일반 함수다(저장 쿼리의 `.set` 등). */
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
        const definition = bindingOf(sourceCode, root)?.defs[0]?.name;
        if (!definition || contains(owner, definition)) return;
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

function packageOf(specifier) {
  if (/^[./#]/.test(specifier) || specifier.startsWith("node:"))
    return undefined;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@")
    ? parts.slice(0, 2).join("/")
    : parts[0];
  return builtins.has(name) ? undefined : name;
}

const manifests = new Map();
function manifestFor(file) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (manifests.has(dir)) return manifests.get(dir);
    const at = join(dir, "package.json");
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
    if (dirname(dir) === dir) return undefined;
  }
}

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
    const where = relative(context.cwd, manifest.file) || "package.json";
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
/** 경로를 다시 열며 마지막 칸의 링크를 따라간다. */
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
const readCalls = new Set(["readFile", "readFileSync", "createReadStream"]);

function fsFunction(context, callee) {
  const origin = originOf(context.sourceCode.getScope(callee), callee);
  if (!origin?.module || origin.path.length !== 1) return undefined;
  return origin.module === "fs" || origin.module === "fs/promises"
    ? origin.path[0]
    : undefined;
}

function samePath(context, a, b) {
  const { sourceCode } = context;
  if (sourceCode.getText(a) !== sourceCode.getText(b)) return false;
  const names = (node) => {
    const found = [];
    const visit = (at) => {
      if (!at || typeof at.type !== "string") return;
      if (at.type === "Identifier") {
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

/** 지우기·이름 바꾸기(`rm`·`unlink`·`rename`)는 이름 자체에 하는 일이라 링크를 따라가지 않으므로 보지 않는다(CodeQL `js/file-system-race`도 같다). */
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
            !(existenceChecks.has(each.name) && readCalls.has(name)) &&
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

const ownOpenFlags = new Set(["O_NOFOLLOW", "O_NONBLOCK"]);
const ownOpenText = /\bO_NOFOLLOW\b|\bO_NONBLOCK\b|\.ino\b/;
/**
 * 이름으로 본다: 두 flag는 node:fs `constants`에만 있고 `ino`는 파일 상태의 inode라 어디서 왔는지 따라가지 않아도 같은 뜻이다.
 * 알려진 한계: 계산해 만든 이름(`constants["O_" + name]`), 숫자로 적은 flag, `ino`를 꺼내지 않는 대조(`isDeepStrictEqual`)는 보지 않으며 리뷰가 본다.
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
        const name = propertyName(node);
        if (name !== undefined && flagged(name)) report(node, name);
      },
      Property(node) {
        if (node.parent.type !== "ObjectPattern") return;
        const name = keyName(node);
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

/** 셸이 읽는 글. 실행 중에 정해지는 자리는 낱말이 되지 않는 `$`로 둔다. */
function lineText(sourceCode, node) {
  const value = unwrap(keptValue(sourceCode, unwrap(node)));
  if (value?.type === "TemplateLiteral")
    return value.quasis.map(({ value: text }) => text.cooked ?? "").join("$");
  if (value?.type === "BinaryExpression" && value.operator === "+")
    return `${lineText(sourceCode, value.left)}${lineText(sourceCode, value.right)}`;
  return stringOf(value) ?? "$";
}
/** 명령 줄의 명령마다 앞의 변수 정하기(`A=1 git …`)를 뺀 프로그램 이름. */
const lineRunsGit = (line) =>
  commandsInLine(line).some((words) => {
    const file = words.find((word) => !/^\w+=/.test(word)) ?? "";
    return commandName(file.replace(/^(["'])(.*)\1$/, "$2")) === "git";
  });

/**
 * 알려진 한계: 셸 글은 인용을 모르고 구분자로 나누므로 따옴표 안의 글도 명령으로 읽고, 빈칸이 든 경로의 git은 놓친다. 다른 프로그램을 거친
 * 실행(`command git`), 변수에 담은 인수 목록, 밖에서 받은 명령(매개변수, 실행 중에 만든 글)은 따라가지 않으며 리뷰가 본다.
 */
const gitThroughOneModule = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: { description: "launch git only from scripts/git.ts" },
    schema: [],
    messages: {
      launched:
        "git을 직접 띄웁니다. 줄 단위 경로 목록, 다른 환경의 저장소, 끝까지 돌지 못한 git을 답으로 읽는 실수가 자리마다 다시 생깁니다. 묻는 것은 scripts/git.ts의 함수로(없으면 거기에 이름을 붙여 더하기), 시험의 저장소는 scripts/git-fixture.ts로 만드세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      CallExpression(node) {
        const kind = launcherKind(context, node.callee);
        if (!kind) return;
        const words =
          kind === "line"
            ? []
            : launchedWords(kind, node.arguments, (word) =>
                lineText(sourceCode, word)
              );
        // `shell` 옵션을 주면 첫 자리도 명령 줄이다.
        const line =
          kind === "line"
            ? lineText(sourceCode, node.arguments[0])
            : (shellLine(words) ?? words[0] ?? "");
        if (commandName(words[0] ?? "") === "git" || lineRunsGit(line))
          context.report({ node, messageId: "launched" });
      },
    };
  },
};

/**
 * 주소 조회를 거치는 듣기(`listen(0, "127.0.0.1")`)에 듣기 시도가 끝나기 전에 `close`를 부르면 Node는 그 듣기를 취소하고 닫기는 이 오류로 끝난다.
 * 듣기 시도의 끝을 본 뒤에 닫으면 들은 서버의 닫기 오류는 무엇이든 실패라 제품 코드에 이 이름이 쓰일 곳이 없다.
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

/** `unwrap`과 달리 선택 사슬(`ChainExpression`)은 벗기지 않는다. */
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

function isEmptyLiteral(node) {
  const value = withoutAssertions(node);
  return (
    (value.type === "ArrayExpression" && value.elements.length === 0) ||
    (value.type === "ObjectExpression" && value.properties.length === 0)
  );
}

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

/** @type {(statement: any, also?: (statement: any) => boolean, failing?: (statement: any) => boolean) => boolean} */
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

/** 실패로 끝나는 블록도 throw 앞에서 빠져나가면 일을 한다. */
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

/** `void 호출`은 값이 없어도 일을 하므로 없음이 아니다. */
function nothing(node) {
  return (
    (node.type === "Literal" && node.value === null) ||
    (node.type === "Identifier" && node.name === "undefined")
  );
}

const loopTypes = new Set([
  "WhileStatement",
  "DoWhileStatement",
  "ForStatement",
]);
/** 같은 함수 안에서 `node`를 감싼 반복(while·do·보통 for). 함수 경계에서 멈춘다. */
function loopAround(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === "FunctionDeclaration" || isFunction(parent))
      return undefined;
    if (loopTypes.has(parent.type)) return parent;
  }
  return undefined;
}

const isGlobalTimeout = (sourceCode, call) =>
  call?.type === "CallExpression" &&
  originName(sourceCode, call.callee) === "global:setTimeout";

const promiseExecutor = (sourceCode, node) =>
  node?.type === "NewExpression" &&
  originName(sourceCode, node.callee) === "global:Promise" &&
  isFunction(node.arguments[0])
    ? node.arguments[0]
    : undefined;

/** 함수 몸이 값 하나만 돌려주면 그 식. */
function returnedOnly(fn) {
  if (!fn) return undefined;
  if (fn.body.type !== "BlockStatement") return fn.body;
  const [only] = fn.body.body;
  return fn.body.body.length === 1 && only.type === "ReturnStatement"
    ? (only.argument ?? undefined)
    : undefined;
}

/** 같은 파일에 선언한 함수(선언이나 const 함수). */
function localFunction(sourceCode, callee) {
  if (callee.type !== "Identifier") return undefined;
  const def = bindingOf(sourceCode, callee)?.defs[0];
  if (def?.type === "FunctionName") return def.node;
  return def?.type === "Variable" &&
    def.parent.kind === "const" &&
    isFunction(def.node.init)
    ? def.node.init
    : undefined;
}

/** 타이머만 푸는 약속: timers/promises 잠, setTimeout으로 resolve만 하는 약속, 그것만 돌려주는 같은 파일 함수의 호출. */
function wakesOnTimerOnly(sourceCode, node, throughWrapper = true) {
  if (
    node?.type === "CallExpression" &&
    delayWaits.has(originName(sourceCode, node.callee) ?? "")
  )
    return true;
  const executor = promiseExecutor(sourceCode, node);
  const resolve = executor?.params[0];
  if (resolve?.type === "Identifier") {
    const timer = onlyExpression(executor);
    return (
      isGlobalTimeout(sourceCode, timer) &&
      onlyWakes(timer.arguments[0], resolve.name, sourceCode)
    );
  }
  if (!throughWrapper || node?.type !== "CallExpression") return false;
  return wakesOnTimerOnly(
    sourceCode,
    returnedOnly(localFunction(sourceCode, node.callee)),
    false
  );
}

/** 타이머로만 거절하는 약속(그 자리의 식이나 그것을 담은 const). */
function rejectsOnTimerOnly(sourceCode, node) {
  if (node?.type === "Identifier") {
    const def = bindingOf(sourceCode, node)?.defs[0];
    return (
      def?.type === "Variable" &&
      def.parent.kind === "const" &&
      rejectsOnTimerOnly(sourceCode, def.node.init)
    );
  }
  const executor = promiseExecutor(sourceCode, node);
  const reject = executor?.params[1];
  if (reject?.type !== "Identifier") return false;
  let timer = onlyExpression(executor);
  if (timer?.type === "AssignmentExpression") timer = timer.right;
  if (!isGlobalTimeout(sourceCode, timer)) return false;
  const [callback] = timer.arguments;
  if (callback?.type === "Identifier") return callback.name === reject.name;
  const fired = onlyExpression(callback);
  return (
    fired?.type === "CallExpression" &&
    fired.callee.type === "Identifier" &&
    fired.callee.name === reject.name
  );
}

/** timers/promises 잠에 던지기만 하는 `then`을 이은 약속. */
function throwsAfterSleep(sourceCode, node) {
  if (
    node?.type !== "CallExpression" ||
    node.callee.type !== "MemberExpression" ||
    node.callee.property.type !== "Identifier" ||
    node.callee.property.name !== "then"
  )
    return false;
  const sleep = node.callee.object;
  const [onWake] = node.arguments;
  return (
    sleep.type === "CallExpression" &&
    delayWaits.has(originName(sourceCode, sleep.callee) ?? "") &&
    isFunction(onWake) &&
    onWake.body.type === "BlockStatement" &&
    onWake.body.body.length === 1 &&
    onWake.body.body[0].type === "ThrowStatement"
  );
}

const settleRaces = new Set(["global:Promise.race", "global:Promise.any"]);
const clockReads = new Set(["global:Date.now", "global:performance.now"]);

/** 식 안에서 실제 시계를 읽는 호출이 있는지. 안쪽 함수는 보지 않는다. */
function readsClock(sourceCode, node) {
  if (!node || typeof node.type !== "string" || isFunction(node)) return false;
  if (
    node.type === "CallExpression" &&
    clockReads.has(originName(sourceCode, node.callee) ?? "")
  )
    return true;
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "parent" &&
      (Array.isArray(value)
        ? value.some((item) => readsClock(sourceCode, item))
        : typeof value === "object" && readsClock(sourceCode, value))
  );
}

/** 식 안의 이름 참조. 안쪽 함수와 멤버 이름은 보지 않는다. */
function namesIn(node, found = []) {
  if (!node || typeof node.type !== "string" || isFunction(node)) return found;
  if (node.type === "Identifier") found.push(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    if (
      node.type === "MemberExpression" &&
      key === "property" &&
      !node.computed
    )
      continue;
    if (Array.isArray(value)) for (const item of value) namesIn(item, found);
    else if (typeof value === "object") namesIn(value, found);
  }
  return found;
}

/**
 * 시한 판정의 시계 읽기: 그 식에서 직접, 또는 같은 반복 안에서 시계를 읽어 둔 const 하나를 거쳐. 반복 밖에서 한 번 읽은 시각은
 * 고정된 값이라 견줘도 손 시한이 아니다.
 */
function readsClockAt(sourceCode, test) {
  if (readsClock(sourceCode, test)) return true;
  const loop = loopAround(test);
  return namesIn(test).some((name) => {
    const def = bindingOf(sourceCode, name)?.defs[0];
    return (
      def?.type === "Variable" &&
      def.parent.kind === "const" &&
      loopAround(def.node) === loop &&
      readsClock(sourceCode, def.node.init)
    );
  });
}

const loopExits = new Set([
  "ThrowStatement",
  "BreakStatement",
  "ReturnStatement",
]);
const breakTargets = new Set([
  ...loopTypes,
  "ForOfStatement",
  "ForInStatement",
  "SwitchStatement",
]);
/** 라벨 없는 `break`가 끝내는 것이 `switch`인지: 감싼 것 가운데 가장 가까운 반복·switch를 본다. */
function breaksSwitch(statement) {
  for (let parent = statement.parent; parent; parent = parent.parent) {
    if (parent.type === "FunctionDeclaration" || isFunction(parent))
      return false;
    if (breakTargets.has(parent.type)) return parent.type === "SwitchStatement";
  }
  return false;
}

/** 갈래가 반복을 끝내는지: 던지기·빠져나가기·돌려주기, 또는 그것으로 끝나는 블록. `switch`만 끝내는 `break`는 빼고 센다. */
function exitsLoop(branch) {
  const last = branch?.type === "BlockStatement" ? branch.body.at(-1) : branch;
  if (last?.type === "BreakStatement" && last.label === null)
    return !breaksSwitch(last);
  return loopExits.has(last?.type);
}

const noHandPoll = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow hand-written polling sleeps and timer races in tool scripts; wait with the shared helpers on an injected clock",
    },
    schema: [],
    messages: {
      loop: "반복 안에서 타이머만 푸는 약속을 기다려 상태를 다시 묻습니다. 잠든 시간은 신호가 아니고, 멈춤 요청은 잠이 끝나야 닿으며, 시험이 시간을 정할 수 없습니다. 사건(준비 줄·끝남)을 기다리거나, 다시 묻기는 pollFor, 소유한 일의 상한은 boundedBy, 남이 끝을 소유한 약속을 상한까지만 보기는 observeWithin(@babojubot/process/test-cleanup)에 시계와 멈춤 신호를 넘겨 쓰세요.",
      race: "타이머로만 거절하는 약속과 경주시켜 손으로 상한을 둡니다. 상한이 와도 기다리던 일은 멈추지 않고 계속 돕니다. 소유한 일은 boundedBy(@babojubot/process/test-cleanup)로 감싸면 상한에서 그 일이 받은 신호가 끊기고 그 끝까지 기다립니다. 남이 끝을 소유한 약속(트리의 끝남 등)은 observeWithin으로 상한까지만 봅니다.",
      deadline:
        "반복 조건이나 반복을 끝내는 if에서 실제 시계로 시한을 잽니다. 시험이 시간을 정할 수 없고 멈춤 요청은 다음 조건까지 닿지 않습니다. 다시 묻기는 pollFor(@babojubot/process/test-cleanup)에 timeoutMs·시계·멈춤 신호를 넘겨 쓰세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      AwaitExpression(node) {
        if (loopAround(node) && wakesOnTimerOnly(sourceCode, node.argument))
          context.report({ node, messageId: "loop" });
      },
      CallExpression(node) {
        if (!settleRaces.has(originName(sourceCode, node.callee) ?? "")) return;
        const [members] = node.arguments;
        if (
          members?.type === "ArrayExpression" &&
          members.elements.some(
            (member) =>
              rejectsOnTimerOnly(sourceCode, member) ||
              throwsAfterSleep(sourceCode, member)
          )
        )
          context.report({ node, messageId: "race" });
      },
      "WhileStatement, DoWhileStatement, ForStatement"(node) {
        if (readsClock(sourceCode, node.test))
          context.report({ node: node.test, messageId: "deadline" });
      },
      IfStatement(node) {
        if (
          loopAround(node) &&
          readsClockAt(sourceCode, node.test) &&
          (exitsLoop(node.consequent) || exitsLoop(node.alternate))
        )
          context.report({ node: node.test, messageId: "deadline" });
      },
    };
  },
};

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
      throw new NeedsTypeInformation("product/no-folded-union-branch");
    const checker = services.program.getTypeChecker();
    const typeOf = (node) => services.getTypeAtLocation(node);
    const nameOf = (type) => checker.typeToString(type);
    const membersOf = (type) =>
      (type.isUnion() ? type.types : [type]).filter(
        (each) => !(each.flags & nullishFlags)
      );
    const isUnit = (type) => (type.flags & unitFlags) !== 0;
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
     * Node 실행 환경이 선언한 집합(`NodeJS.Platform`·`NodeJS.Signals`·`BufferEncoding` 등, 별칭의 선언이 @types/node에 있음)은
     * "이것 대 나머지"가 뜻인 열린 집합이라 갈래마다 처리를 정하지 않는다.
     */
    const nodeEnvironment = (node) =>
      declaredTypes(node).some((type) =>
        (type.aliasSymbol?.declarations ?? []).some((declaration) =>
          /[\\/]node_modules[\\/]@types[\\/]node[\\/]/.test(
            declaration.getSourceFile().fileName
          )
        )
      );
    const subjectUnits = (node) => {
      // typeof는 언어가 정한 집합이다. 그 값을 담은 const도 같다.
      const value =
        node.type === "Identifier" ? (constInit(node) ?? node) : node;
      if (value.type === "UnaryExpression" && value.operator === "typeof")
        return undefined;
      const units = membersOf(typeOf(node)).filter(isUnit).map(nameOf);
      return units.length >= 3 && !nodeEnvironment(node) ? units : undefined;
    };
    const constInit = (identifier) => {
      const def = bindingOf(sourceCode, identifier)?.defs[0];
      return def?.type === "Variable" && def.parent.kind === "const"
        ? def.node.init
        : undefined;
    };
    const stripped = (node) =>
      transparent.has(node.type) ? stripped(node.expression) : node;
    const resolved = (node) => {
      const bare = stripped(node);
      return bare.type === "Identifier"
        ? stripped(constInit(bare) ?? bare)
        : bare;
    };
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
    /** `&&`·`||`의 오른쪽이나 사슬 뒤쪽은 앞 판정이 좁힌 뒤라 갈래 수는 보지 않는다. */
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
    /** 한쪽이 갈래로 나뉘는 값이고 다른 쪽이 그 갈래의 이름인 비교. */
    const eitherSideNamed = (left, right, { positive, test }) => {
      for (const [subject, member] of [
        [left, right],
        [right, left],
      ]) {
        const units = subjectUnits(subject);
        const name = units && unitName(member);
        if (name && units.includes(name))
          return {
            subject,
            units: units.length,
            named: new Set([name]),
            positive,
            test,
          };
      }
      return undefined;
    };
    /** `positive`는 이름 붙인 갈래일 때 판정이 참인지다. 판정이 아니면 undefined. */
    const membership = (node) => {
      const test = sourceCode.getText(node);
      if (transparent.has(node.type)) return membership(node.expression);
      if (node.type === "BinaryExpression" && equalities.has(node.operator)) {
        return eitherSideNamed(node.left, node.right, {
          positive: node.operator.startsWith("="),
          test,
        });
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
        const [left, right] = node.arguments;
        return left && right
          ? eitherSideNamed(left, right, { positive: true, test })
          : undefined;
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
    const givesNothing = (side, conditional) =>
      nothing(side) ||
      (side.type === "ArrayExpression" &&
        side.elements.length === 0 &&
        flatMapResult(conditional));
    const keeps = (side, conditional, found) =>
      side.type === "ArrayExpression" &&
      side.elements.length === 1 &&
      side.elements[0]?.type !== "SpreadElement" &&
      side.elements[0] !== null &&
      passedOn(side.elements[0], found) &&
      flatMapResult(conditional);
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
     * 읽지 않음이 증명되지 않으면 참이다: 가르는 값은 이름 하나에서 정적 속성을 따라간 것(`s`, `e.type`)이어야 하고,
     * `side`가 그 이름을 읽는 자리가 모두 다른 정적 속성(`e.payload`)으로 갈라질 때만 읽지 않는 것이다.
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
      const root = variableIn(sourceCode.getScope(base), base.name);
      if (!root) return true;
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
          const variable = variableIn(sourceCode.getScope(inner), inner.name);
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
        const variable = variableIn(sourceCode.getScope(node), node.name);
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
      let parent;
      let values = new Set([!found.positive]);
      for (;;) {
        parent = at.parent;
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

const commentGuide = "(docs/agents/CODING_STANDARDS.md#comments)";
// lint·TypeScript·시험 러너·번들러가 읽는 지시 주석. 주석 모양 규칙은 이것을 보지 않는다.
const directiveComment =
  /^\s*(eslint|globals? |exported |@ts-|[vc]8 ignore|istanbul |prettier-ignore|@vitest-environment|\/ *<|[@#]__PURE__)/;

function proseComments(sourceCode) {
  return sourceCode
    .getAllComments()
    .filter(
      (comment) =>
        comment.type !== "Shebang" && !directiveComment.test(comment.value)
    );
}

/** 판정 모듈이 읽는 모양. 블록 주석은 `/**`·`/*!` 뒤 `*`·`!`와 둘째 줄부터의 줄 앞 `*`를 뗀다. */
const judgedComments = (sourceCode) =>
  proseComments(sourceCode).map((comment) => ({
    at: comment,
    line: comment.loc.start.line,
    endLine: comment.loc.end.line,
    before: sourceCode.text.slice(
      comment.range[0] - comment.loc.start.column,
      comment.range[0]
    ),
    open: comment.type === "Line" ? "//" : "/*",
    close: comment.type === "Line" ? "" : "*/",
    counted: true,
    lines: comment.value
      .split("\n")
      .map((line, index) =>
        comment.type === "Block"
          ? line.replace(index === 0 ? /^[*!]/u : /^\s*\*/u, "")
          : line
      ),
  }));

const noHistoryComment = {
  meta: {
    /** @type {"suggestion"} */
    type: "suggestion",
    docs: {
      description:
        "keep work history such as issue and PR numbers out of comments",
    },
    schema: [repositoryOption],
    messages: {
      history: `주석에 작업 이력(이슈·PR 번호, 회차)이 있습니다. 이력은 git과 PR에 남으니 지우고, 코드로 알 수 없는 이유만 남기세요. 다른 저장소의 이슈는 \`owner/repo#번호\`로 적습니다${commentGuide}.`,
    },
  },
  create(context) {
    const [{ repository }] = context.options;
    return {
      Program() {
        for (const { at } of historyComments(
          judgedComments(context.sourceCode),
          repository
        ))
          context.report({ loc: at.loc, messageId: "history" });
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
        for (const { at } of separatorComments(
          judgedComments(context.sourceCode)
        ))
          context.report({ loc: at.loc, messageId: "separator" });
      },
    };
  },
};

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
        for (const { at, count } of longCommentRuns(
          judgedComments(context.sourceCode)
        ))
          context.report({
            loc: at.loc,
            messageId: "tooLong",
            data: { count: String(count) },
          });
      },
    };
  },
};

const globalTimers = new Set(["setTimeout", "setInterval", "setImmediate"]);
const timerModules = new Set(["timers", "timers/promises"]);
/** @param {import("./eslint-imports.mjs").Origin | undefined} origin */
const isGlobalTimer = (origin) =>
  origin?.global !== undefined &&
  ((origin.path.length === 0 && globalTimers.has(origin.global)) ||
    (origin.global === "AbortSignal" &&
      origin.path.length === 1 &&
      origin.path[0] === "timeout"));

const noGlobalTimer = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description: "time product work on the clock it was given",
    },
    schema: [],
    messages: {
      timer:
        "전역 타이머를 꺼내 씁니다. 받은 시계가 아니라 온 프로세스의 시계로 재므로, 시계를 넣는 시험은 그 시한을 보지 못하고 조용히 통과합니다. 받은 `Clock`(@babojubot/process)의 `setTimeout`·`clearTimeout`을 쓰세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const report = (node) => context.report({ node, messageId: "timer" });
    // 다른 이름에 담거나 넘겨도 전역에서 꺼낸 자리에서 한 번 본다.
    const taken = takenByPattern(sourceCode, (property, origin) => {
      const timer = isGlobalTimer(origin);
      if (timer) report(property);
      return timer;
    });
    const imports = importSites(context, (site) => {
      if (!site.typeOnly && timerModules.has(moduleName(site.source)))
        report(site.sourceNode);
    });
    return combineVisitors(imports, {
      Program(program) {
        const scope = sourceCode.getScope(program);
        for (const { identifier } of [
          ...scope.through,
          ...scope.variables
            .filter(({ defs }) => defs.length === 0)
            .flatMap(({ references }) => references),
        ])
          if (
            globalTimers.has(identifier.name) &&
            identifier.parent.type !== "TSTypeQuery"
          )
            report(identifier);
      },
      MemberExpression(node) {
        if (isGlobalTimer(originOf(sourceCode.getScope(node), node)))
          report(node);
      },
      ...taken,
    });
  },
};

/** `new Date()`는 저장할 시각이라 막지 않는다. 그 값을 `getTime()`으로 바꿔 재는 것은 보지 못한다. */
const ownClockReads = new Set(["Date.now", "performance.now"]);
const processClockReads = ["hrtime", "uptime"];
/** Node의 연결·요청·서버가 스스로 재는 시한. 타이머 함수의 선언(timers)은 no-global-timer가 본다. */
const nodeIdleTimers = /[\\/]@types[\\/]node[\\/](?!timers\b)/;

/** 아무것도 내보내지 않는 파일은 부르는 쪽이 없는 프로그램이라, 시계를 넘겨받을 곳이 없다. */
const isProgram = (sourceCode) =>
  sourceCode.ast.body.every(({ type }) => !type.startsWith("Export"));

/** 가장 바깥 자리에서 그대로 두거나 넘긴다. 함수 안이나 `??`·기본값처럼 빠뜨린 시계를 메우는 자리는 아니다. */
function handedOn({ parent }, scope) {
  if (scope.variableScope.type !== "module") return false;
  switch (parent.type) {
    case "VariableDeclarator":
    case "Property":
    case "CallExpression":
    case "NewExpression":
    case "TSTypeQuery":
      return true;
    default:
      return false;
  }
}

const noOwnClock = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "decide by time only on the clock that was given, not on one read or armed here",
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      read: "실제 시계를 직접 읽습니다. 마감이 받은 시계의 타이머와 다른 시계로 흘러, 시계를 넣는 시험이 실제 시간과 겨룹니다. 받은 `Clock`(@babojubot/process)의 `now()`를 쓰세요. 저장할 시각은 `new Date()`입니다.",
      chosen:
        "실제 시계를 스스로 고릅니다. 기본값이 있으면 시계를 빠뜨린 호출이 형 검사를 통과하고 실제 시간으로 흐릅니다. 시계를 필수로 받고, 실제 시계는 프로그램을 조립하는 자리(아무것도 내보내지 않는 파일의 가장 바깥)가 한 번 골라 넘기세요.",
      idle: "Node가 스스로 재는 시한(`setTimeout` 메서드)을 겁니다. 받은 시계로 옮길 수 없고, 연결이 오간 때마다 다시 재므로 전체 시한도 아닙니다. 받은 `Clock`(@babojubot/process)의 `setTimeout`으로 재고, 지나면 그 연결을 끊으세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const report = (node) => context.report({ node, messageId: "read" });
    /** @param {import("./eslint-imports.mjs").Origin | undefined} origin */
    const judge = (node, origin) => {
      const messageId = !origin
        ? undefined
        : ownClockReads.has([origin.global, ...origin.path].join("."))
          ? "read"
          : origin.module !== undefined &&
              origin.path.length === 1 &&
              origin.path[0] === "realClock"
            ? "chosen"
            : undefined;
      if (messageId) context.report({ node, messageId });
      return messageId !== undefined;
    };
    const taken = takenByPattern(sourceCode, judge);
    return combineVisitors(
      membersByDeclaration(
        context,
        "product/no-own-clock",
        (name, declaration) =>
          name === "setTimeout" &&
          nodeIdleTimers.test(declaration.getSourceFile().fileName),
        "idle"
      ),
      processReferences(
        sourceCode,
        new Map(processClockReads.map((name) => [name, report]))
      ),
      taken,
      {
        MemberExpression(node) {
          judge(node, originOf(sourceCode.getScope(node), node));
        },
        ImportSpecifier(node) {
          if (node.importKind === "type" || node.parent.importKind === "type")
            return;
          const [chosen] = sourceCode.getDeclaredVariables(node);
          if (
            node.imported.name === "realClock" &&
            isProgram(sourceCode) &&
            chosen?.references.every(({ identifier, from }) =>
              handedOn(identifier, from)
            )
          )
            return;
          judge(node, originOf(sourceCode.getScope(node), node.local));
        },
        ExportSpecifier(node) {
          const { source } = node.parent;
          if (
            source &&
            moduleName(source.value) === "perf_hooks" &&
            node.exportKind !== "type" &&
            node.parent.exportKind !== "type" &&
            node.local.name === "performance"
          )
            report(node);
        },
      }
    );
  },
};

const noDotDotPrefix = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description: "do not tell a place outside a folder by a `..` prefix",
    },
    schema: [],
    messages: {
      prefix:
        "`..`로 시작하는지만 보면 이름이 `..`로 시작하는 안쪽 칸(`..cache`)도 바깥으로 봅니다. 폴더 안쪽 판정은 @babojubot/process의 folderHolds로 합니다(위로 나가는 칸은 `..` 하나이거나 `..`와 구분자로 시작한다).",
    },
  },
  create(context) {
    const report = (node) => context.report({ node, messageId: "prefix" });
    return {
      "CallExpression[callee.property.name='startsWith'][arguments.0.value='..']":
        report,
      "CallExpression[callee.property.name='startsWith'][arguments.0.type='TemplateLiteral'][arguments.0.expressions.length=0][arguments.0.quasis.0.value.cooked='..']":
        report,
    };
  },
};

/** rm·rmSync는 recursive일 때만 폴더를 지우고(파일 지우기는 허용), rmdir·rmdirSync는 옵션 없이도 빈 폴더를 지운다. */
const entryRemovers = new Map([
  ["module:fs:rm", "recursive"],
  ["module:fs:rmSync", "recursive"],
  ["module:fs/promises:rm", "recursive"],
  ["module:fs:rmdir", "always"],
  ["module:fs:rmdirSync", "always"],
  ["module:fs/promises:rmdir", "always"],
]);
const folderHelpers = new Set(["removeFolder", "removeFolderWithin"]);
/** 소유자가 자원을 놓을 때 부르는 함수의 인자 자리. */
const releaseArgument = new Map([
  ["acquire", 1],
  ["own", 0],
]);

/** rm의 옵션이 폴더 지우기를 말하는가. 이 자리에서 읽을 수 없으면 undefined. */
function removesRecursively(args) {
  if (args.some((each) => each.type === "SpreadElement")) return undefined;
  const options = args[1] && unwrap(args[1]);
  if (options === undefined || isFunction(options)) return false;
  if (options.type !== "ObjectExpression") return undefined;
  const names = options.properties.map((each) =>
    each.type === "Property" ? keyName(each) : undefined
  );
  if (names.includes("recursive")) return true;
  return names.includes(undefined) ? undefined : false;
}

const folderRemoval = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "remove a folder only through removeFolder, outside an owner's release",
    },
    schema: [],
    messages: {
      raw: "폴더를 fs로 바로 지웁니다. 시험은 removeFolder(@babojubot/process/remove-folder)로, 스크립트는 상한이 있는 removeFolderWithin(@babojubot/process/test-cleanup)으로 지웁니다. 폴더 안에서 돈 프로그램의 종료와 stdio 닫힘을 먼저 기다린 뒤 부르세요. Windows의 일시적인 잠김만 정해진 횟수 다시 시도합니다.",
      unreadable:
        "fs의 지우기 함수가 파일을 지우는지 폴더를 지우는지 이 자리에서 읽을 수 없습니다. 파일이면 그 자리에서 옵션을 적어 부르고(`rm(file, { force: true })`), 폴더면 removeFolder·removeFolderWithin으로 지우세요.",
      inRelease:
        '소유자의 놓기 안에서 폴더를 지우면 그 폴더를 쓰던 일의 끝 확인과 폴더 단계(FOLDER_REMOVE, 폴더 지우기 상한, 실패의 folder 필드)를 건너뜁니다. 지울 폴더는 make·adopt나 "remove folder"·removeFolders 놓기로 소유자에 맡기고, 다른 정리와 따로 지워야 하면 그 획득을 separateCleanup을 쓰는 도움 안에서 합니다(예: acquireRunFolder).',
    },
  },
  create(context) {
    const { sourceCode } = context;
    const outermost = (node) => {
      let value = node;
      while (
        wrappers.has(value.parent.type) &&
        value.parent.type !== "AwaitExpression"
      )
        value = value.parent;
      return value;
    };
    const judge = (node) => {
      const removes = entryRemovers.get(originName(sourceCode, node) ?? "");
      if (removes === undefined) return;
      const value = outermost(node);
      const { parent } = value;
      if (parent.type === "TSTypeQuery" || parent.type === "TSQualifiedName")
        return;
      // const로 붙인 다른 이름은 그 이름을 쓰는 자리에서 판정한다.
      if (
        parent.type === "VariableDeclarator" &&
        parent.parent.kind === "const" &&
        parent.id.type === "Identifier"
      )
        return;
      if (parent.type !== "CallExpression" || parent.callee !== value) {
        context.report({ node, messageId: "unreadable" });
        return;
      }
      const folder =
        removes === "always" || removesRecursively(parent.arguments);
      if (folder === false) return;
      context.report({
        node: parent,
        messageId: folder ? "raw" : "unreadable",
      });
    };
    const helperName = (callee) => {
      const origin = originOf(sourceCode.getScope(callee), callee);
      return (
        origin?.path.at(-1) ??
        (callee.type === "Identifier" ? callee.name : undefined)
      );
    };
    const inRelease = (node) =>
      sourceCode.getAncestors(node).some((each) => {
        if (!isFunction(each)) return false;
        const at = releaseArgument.get(methodOf(each.parent) ?? "");
        return at !== undefined && each.parent.arguments[at] === each;
      });
    return {
      MemberExpression: judge,
      CallExpression(node) {
        if (folderHelpers.has(helperName(node.callee) ?? "") && inRelease(node))
          context.report({ node, messageId: "inRelease" });
      },
      "Program:exit"() {
        for (const scope of sourceCode.scopeManager.scopes)
          for (const { identifier, init } of scope.references)
            if (identifier.type === "Identifier" && !init) judge(identifier);
      },
    };
  },
};

/** 저장 결과를 알리고 촉진하는 메서드와 그것을 선언한 파일. */
const commitEffects = [
  {
    file: /[\\/]apps[\\/]server[\\/]src[\\/]event-hub\.ts$/,
    names: new Set(["publish", "publishSettingsChanged"]),
  },
  {
    file: /[\\/]apps[\\/]server[\\/]src[\\/]dispatcher\.ts$/,
    names: new Set(["cancel", "kick", "kickOrganization", "kickProvider"]),
  },
];

/**
 * 읽은 속성을 이름이 아니라 선언으로 가린다: 좁힌 형(`Pick`)과 다른 이름으로 받은 값의 메서드도 같은 선언이다. 같은 메서드를 새로
 * 선언한 구조적 형(`{ publish(): void }`)으로 받은 값은 보지 못한다.
 */
function membersByDeclaration(context, rule, matches, messageId) {
  const services = context.sourceCode.parserServices;
  if (!services?.program) throw new NeedsTypeInformation(rule);
  const checker = services.program.getTypeChecker();
  const isMatch = (property) =>
    (property?.declarations ?? []).some((declaration) =>
      matches(property.name, declaration)
    );
  /** 계산한 이름은 그 형의 어느 메서드든 될 수 있다고 보고 거절한다. 이름을 그 자리에 적으면 판정한다. */
  const judge = (node, holder, name) => {
    const type = checker.getNonNullableType(
      checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(holder))
    );
    const reached =
      name === undefined
        ? checker.getPropertiesOfType(type)
        : [checker.getPropertyOfType(type, name)];
    if (reached.some(isMatch)) context.report({ node, messageId });
  };
  return {
    MemberExpression(node) {
      if (node.property.type !== "PrivateIdentifier")
        judge(node, node.object, propertyName(node));
    },
    "ObjectPattern > Property": (node) =>
      judge(node, node.parent, keyName(node)),
  };
}

const afterCommitOnly = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "publish events and wake runs only as the after-commit effects of a stored result",
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      direct:
        "저장 결과의 commit 뒤 할 일(알림, 실행 취소·촉진)을 바로 부릅니다. 저장 결과에 담아 applyAfterCommit으로 적용합니다.",
    },
  },
  create: (context) =>
    membersByDeclaration(
      context,
      "product/after-commit-only",
      (name, declaration) =>
        commitEffects.some(
          ({ file, names }) =>
            names.has(name) && file.test(declaration.getSourceFile().fileName)
        ),
      "direct"
    ),
};

/** Express가 경로에 처리 함수를 거는 메서드. `use`는 조립이 쓰므로 뺀다. */
const routeMethods = new Set([
  ...METHODS.map((method) => method.toLowerCase()),
  "all",
  "route",
]);
/** 그 메서드를 선언한 형. 같은 파일의 `Request`·`Response`에도 `get`이 있다. */
const routeHolders = new Set(["Application", "IRouter", "IRoute"]);

const noOwnExpressRoute = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "register HTTP routes only in the modules that own a list of routes",
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      own: "Express에 경로를 바로 겁니다. 사용자 경로의 거부 시험은 owner-routes.ts의 목록으로 빠진 경로를 가리므로, 목록에 줄을 더하고 `owner.on(…)`으로 거세요.",
    },
  },
  create: (context) =>
    membersByDeclaration(
      context,
      "product/no-own-express-route",
      (name, declaration) =>
        routeMethods.has(name) &&
        routeHolders.has(declaration.parent.name?.text) &&
        /[\\/]@types[\\/]express-serve-static-core[\\/]/.test(
          declaration.getSourceFile().fileName
        ),
      "own"
    ),
};

/** TypeScript가 함께 주는 DOM 선언 파일(`lib.dom.d.ts`, `lib.dom.iterable.d.ts` 등)인가. */
const declaresDom = (program, file) =>
  program.isSourceFileDefaultLibrary(file) &&
  basename(file.fileName).startsWith("lib.dom.");
const namesType = (node, name) =>
  (ts.isIdentifier(node) && node.text === name) ||
  ts.forEachChild(node, (child) => namesType(child, name)) === true;
/** DOM 메서드의 형 변수 가운데 매개변수에 나오지 않는 것. 실행 때 아무것도 확인하지 않고 부르는 쪽이 결과의 형을 정한다. */
const claimedParameter = (program, declaration) =>
  declaration &&
  declaresDom(program, declaration.getSourceFile()) &&
  declaration.typeParameters?.find(
    ({ name }) =>
      !declaration.parameters.some((each) => namesType(each, name.text))
  );

/**
 * 알려진 한계: 메서드를 형이 적힌 함수 자리에 부르지 않고 넘기는 것(`const find: (s: string) => HTMLElement | null = root.querySelector`)은
 * 보지 못한다.
 */
const noClaimedElement = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "Disallow naming the class of an element looked up in the DOM without checking it",
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      written:
        "`querySelector<HTMLElement>(…)`의 형 인자는 단언(`as`)과 같아, 찾은 요소가 그 class인지 아무도 확인하지 않습니다. 형 인자를 빼고 `instanceof`로 확인한 요소만 쓰세요(화면 코드는 apps/web/src/elements.ts의 elementsOf).",
      inferred:
        "찾은 요소를 더 좁은 형의 자리에 바로 넣으면 그 형이 형 인자로 정해져 단언(`as`)과 같습니다. `Element`로 받아 `instanceof`로 확인한 요소만 쓰세요(화면 코드는 apps/web/src/elements.ts의 elementsOf).",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program)
      throw new NeedsTypeInformation("product/no-claimed-element");
    const { program } = services;
    const checker = program.getTypeChecker();
    return {
      CallExpression(node) {
        const signature = checker.getResolvedSignature(
          services.esTreeNodeToTSNodeMap.get(node)
        );
        const claimed = claimedParameter(program, signature?.declaration);
        if (!claimed) return;
        if (node.typeArguments)
          return context.report({ node, messageId: "written" });
        const [chosen] =
          checker.getTypeArgumentsForResolvedSignature(signature) ?? [];
        const unchosen = claimed.default ?? claimed.constraint;
        if (
          chosen &&
          unchosen &&
          !checker.isTypeAssignableTo(
            checker.getTypeFromTypeNode(unchosen),
            chosen
          )
        )
          context.report({ node, messageId: "inferred" });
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
    "no-definite-assignment": noDefiniteAssignment,
    "no-claimed-element": noClaimedElement,
    "no-computed-in": noComputedIn,
    "no-file-url-pathname": noFileUrlPathname,
    "sync-command-timeout": syncCommandTimeout,
    "no-ignored-error": noIgnoredError,
    "no-io-in-unreadable": noIoInUnreadable,
    "no-chained-settled": noChainedSettled,
    "no-silent-exit-status": noSilentExitStatus,
    "no-undeclared-import": noUndeclaredImport,
    "no-cleanup-chain": noCleanupChain,
    "no-direct-launch": noDirectLaunch,
    "launch-boundary": launchBoundary,
    "bounded-command": boundedCommand,
    "package-import-scope": packageImportScope,
    "package-entry-only": packageEntryOnly,
    "no-failure-collecting": noFailureCollecting,
    "no-number-signal": noNumberSignal,
    "exit-after-output": exitAfterOutput,
    "no-pg-ctl-run": noPgCtlRun,
    "no-bare-error": noBareError,
    "named-failure": namedFailure,
    "failure-message": failureMessageOnly,
    "no-check-then-reopen": noCheckThenReopen,
    "no-own-untrusted-open": noOwnUntrustedOpen,
    "git-through-one-module": gitThroughOneModule,
    "no-server-not-running": noServerNotRunning,
    "no-absent-call-as-empty": noAbsentCallAsEmpty,
    "no-folded-union-branch": noFoldedUnionBranch,
    "no-hand-poll": noHandPoll,
    "no-global-timer": noGlobalTimer,
    "no-own-clock": noOwnClock,
    "no-dot-dot-prefix": noDotDotPrefix,
    "folder-removal": folderRemoval,
    "after-commit-only": afterCommitOnly,
    "no-own-express-route": noOwnExpressRoute,
  },
};
