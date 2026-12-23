// 시험 코드 전용 lint 규칙 가운데 선택자만으로는 판단할 수 없는 것(값이 어디로 가는지, 타이머가 무엇을 하는지)을 둔다.
import ts from "typescript";
import {
  asyncLaunchers,
  combineVisitors,
  importSites,
  keyName,
  loadsPromise,
  mockLoaders,
  moduleName,
  originName,
  originOf,
  propertyName,
  targetOf,
  variableIn,
} from "./eslint-imports.mjs";
import { repositoryOption, workHistoryIn } from "./comment-judgment.ts";

/** 형으로 판정하는 규칙이 형 정보 없이 불렸다: 판정하지 않고 통과시키지 않고 lint를 멈춘다. */
export class NeedsTypeInformation extends Error {
  /** @param {string} rule */
  constructor(rule) {
    super(`${rule} needs type information (parserOptions.projectService)`);
    this.name = "NeedsTypeInformation";
    this.rule = rule;
  }
}

const comesFrom = (sourceCode, node, ...names) =>
  names.includes(originName(sourceCode, node));
const expectOrigins = [
  "global:expect",
  "module:vitest:expect",
  "module:@playwright/test:expect",
];
const isExpect = (sourceCode, node) =>
  comesFrom(sourceCode, node, ...expectOrigins);
const isExpectMethod = (sourceCode, node, method) =>
  comesFrom(
    sourceCode,
    node,
    ...expectOrigins.map((origin) => `${origin}.${method}`)
  );
/** node:test의 `assert`는 단언 함수가 아니라 단언을 등록하는 객체(`assert.register`)이고, `console.assert`는 실패해도 던지지 않아 넣지 않는다. */
const isAssert = (sourceCode, node) =>
  /^(global:assert|module:assert(\/strict)?:.*|module:vitest:(assert|chai\.expect))(\..*)?$/.test(
    originName(sourceCode, node) ?? ""
  );

const clockReads = new Set(["global:Date.now", "global:performance.now"]);
const readsClock = (node, sourceCode) =>
  node?.type === "CallExpression" &&
  clockReads.has(originName(sourceCode, node.callee) ?? "");

function isAssertion(call, sourceCode) {
  for (let callee = call.callee; ;) {
    if (isExpect(sourceCode, callee) || isAssert(sourceCode, callee))
      return true;
    if (callee.type === "MemberExpression") callee = callee.object;
    else if (callee.type === "CallExpression") callee = callee.callee;
    else return false;
  }
}

function keepsValue(parent, child, sourceCode) {
  switch (parent.type) {
    case "BinaryExpression":
    case "UnaryExpression":
    case "TSNonNullExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "ChainExpression":
      return true;
    case "CallExpression":
      return (
        parent.arguments.includes(child) &&
        /^global:Math\./.test(originName(sourceCode, parent.callee) ?? "")
      );
    default:
      return false;
  }
}

/**
 * 시각을 객체 속성·Promise에 담았다 뺀 값(`signal.at - term.at`), 다른 함수에 넘긴 값, 경과 시간으로 흐름을 가르는 것
 * (`Date.now() - t < 900 ? a : b`)은 짚지 않는다.
 */
const noElapsedTimeAssertion = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow asserting real elapsed time measured with Date.now() or performance.now() in tests",
    },
    schema: [],
    messages: {
      elapsed:
        "시험이 실제로 잰 경과 시간을 단언합니다. 결과가 실행기 속도에 달려 느린 실행기에서 깨집니다. 시한·타이머 순서는 가짜 시계(@babojubot/process/test-support의 `manualClock`)를 주입해 시험이 정하고, 그 밖에는 걸린 시간 대신 순서·상태(처리 끝 신호, 시한을 적은 진단, 시험 시한)를 단언하세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;

    function follow(node, seen) {
      let child = node;
      for (let parent = child.parent; parent; parent = child.parent) {
        if (
          parent.type === "CallExpression" &&
          parent.arguments.includes(child) &&
          isAssertion(parent, sourceCode)
        )
          return true;
        if (
          parent.type === "VariableDeclarator" &&
          parent.init === child &&
          parent.id.type === "Identifier"
        )
          return sourceCode
            .getDeclaredVariables(parent)
            .some((variable) => readsReach(variable, seen));
        if (
          parent.type === "AssignmentExpression" &&
          parent.right === child &&
          parent.left.type === "Identifier"
        ) {
          const variable = findVariable(parent.left);
          return variable ? readsReach(variable, seen) : false;
        }
        // 객체·다른 함수·문·함수 경계에 닿으면 더 따라가지 않는다(반환값도 따라가지 않는다).
        if (!keepsValue(parent, child, sourceCode)) return false;
        child = parent;
      }
      return false;
    }

    function readsReach(variable, seen) {
      if (seen.has(variable)) return false;
      seen.add(variable);
      return variable.references.some(
        (reference) => reference.isRead() && follow(reference.identifier, seen)
      );
    }

    function isClockTime(node) {
      if (readsClock(node, sourceCode)) return true;
      if (node.type !== "Identifier") return false;
      const variable = findVariable(node);
      return (
        variable?.references.some(
          (reference) =>
            reference.writeExpr && readsClock(reference.writeExpr, sourceCode)
        ) ?? false
      );
    }

    function findVariable(identifier) {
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

    return {
      BinaryExpression(node) {
        if (node.operator !== "-" || !isClockTime(node.left)) return;
        // 상수를 뺀 것은 지난 시각을 만드는 것이다.
        if (node.right.type === "Literal") return;
        if (follow(node, new Set()))
          context.report({ node, messageId: "elapsed" });
      },
    };
  },
};

export const isFunction = (node) =>
  node?.type === "ArrowFunctionExpression" ||
  node?.type === "FunctionExpression";

function raceMember(node, sourceCode) {
  const array = node.parent;
  if (array?.type !== "ArrayExpression") return false;
  const call = array.parent;
  return (
    call?.type === "CallExpression" &&
    call.arguments[0] === array &&
    comesFrom(
      sourceCode,
      call.callee,
      "global:Promise.race",
      "global:Promise.any"
    )
  );
}

function enclosingExecutor(node, sourceCode) {
  for (let parent = node.parent; parent; parent = parent.parent)
    if (
      isFunction(parent) &&
      parent.parent?.type === "NewExpression" &&
      comesFrom(sourceCode, parent.parent.callee, "global:Promise") &&
      parent.parent.arguments[0] === parent
    )
      return parent;
  return undefined;
}

export function onlyWakes(callback, resolve) {
  if (callback?.type === "Identifier") return callback.name === resolve;
  if (!isFunction(callback)) return false;
  let body = callback.body;
  if (body.type === "BlockStatement") {
    if (body.body.length !== 1 || body.body[0].type !== "ExpressionStatement")
      return false;
    body = body.body[0].expression;
  }
  return (
    body.type === "CallExpression" &&
    body.callee.type === "Identifier" &&
    body.callee.name === resolve &&
    body.arguments.length === 0
  );
}

export function onlyExpression(callback) {
  if (!isFunction(callback)) return undefined;
  const body = callback.body;
  if (body.type !== "BlockStatement") return body;
  return body.body.length === 1 && body.body[0].type === "ExpressionStatement"
    ? body.body[0].expression
    : undefined;
}

const onlyAborts = (callback) => methodOf(onlyExpression(callback)) === "abort";

function onlyStatement(body) {
  if (body.type !== "BlockStatement") return body;
  return body.body.length === 1 ? body.body[0] : undefined;
}

// Node 문서에서 `scheduler.wait`는 `setTimeout`과 같다.
export const delayWaits = new Set([
  "module:timers/promises:setTimeout",
  "module:timers/promises:setInterval",
  "module:timers/promises:scheduler.wait",
]);
// Node 문서에서 `scheduler.yield`는 `setImmediate()`와 같다.
const promiseTurns = new Set([
  "module:timers/promises:setImmediate",
  "module:timers/promises:scheduler.yield",
]);
const timeouts = new Set(["global:setTimeout"]);
const turnSchedulers = new Set([
  "global:setImmediate",
  "global:queueMicrotask",
  "global:process.nextTick",
]);
function schedulesTurn(call, resolve, sourceCode) {
  if (call?.type !== "CallExpression") return false;
  const name = originName(sourceCode, call.callee) ?? "";
  if (timeouts.has(name)) {
    const delay = call.arguments[1];
    if (delay && !(delay.type === "Literal" && delay.value === 0)) return false;
  } else if (!turnSchedulers.has(name)) return false;
  return onlyWakes(call.arguments[0], resolve);
}

function waitsOneTurn(statement, sourceCode) {
  if (statement?.type !== "ExpressionStatement") return false;
  const awaited = statement.expression;
  if (awaited.type !== "AwaitExpression") return false;
  const value = awaited.argument;
  if (
    value?.type === "CallExpression" &&
    promiseTurns.has(originName(sourceCode, value.callee) ?? "")
  )
    return true;
  if (
    value?.type === "CallExpression" &&
    comesFrom(sourceCode, value.callee, "global:Promise.resolve")
  )
    return value.arguments.length === 0;
  if (
    value?.type !== "NewExpression" ||
    !comesFrom(sourceCode, value.callee, "global:Promise")
  )
    return false;
  const executor = value.arguments[0];
  const resolve = executor?.params?.[0];
  return (
    isFunction(executor) &&
    resolve?.type === "Identifier" &&
    schedulesTurn(onlyExpression(executor), resolve.name, sourceCode)
  );
}

/**
 * 깨어나 같은 조건을 다시 확인하는 타이머(`setTimeout(poll, N)`)와 조건을 다시 확인하는 반복은 상한이 있는지 보지 않고,
 * 도움 함수를 부르는 반복도 짚지 않는다.
 */
const abortNames = /TimeoutError|AbortError/;
function namesAbort(node) {
  if (node.type === "Literal")
    return abortNames.test(String(node.regex?.pattern ?? node.value));
  return (
    node.type === "ObjectExpression" &&
    node.properties.some((p) => p.type === "Property" && namesAbort(p.value))
  );
}

const relations = new Set(["<", "<=", ">", ">=", "!==", "!="]);
const steps = (node, name) =>
  (node?.type === "UpdateExpression" &&
    node.argument.type === "Identifier" &&
    node.argument.name === name) ||
  (node?.type === "AssignmentExpression" &&
    (node.operator === "+=" || node.operator === "-=") &&
    node.left.type === "Identifier" &&
    node.left.name === name);
function countedTest(test) {
  if (test?.type !== "BinaryExpression" || !relations.has(test.operator))
    return undefined;
  for (const [counter, limit] of [
    [test.left, test.right],
    [test.right, test.left],
  ]) {
    if (limit.type !== "Literal" || typeof limit.value !== "number") continue;
    if (counter.type === "Identifier")
      return { name: counter.name, stepsInTest: false };
    if (
      counter.type === "UpdateExpression" &&
      counter.argument.type === "Identifier"
    )
      return { name: counter.argument.name, stepsInTest: true };
  }
  return undefined;
}

function optionsObjectOf(sourceCode, argument) {
  if (argument.type === "ObjectExpression") return argument;
  if (argument.type !== "Identifier") return undefined;
  const def = bindingOf(sourceCode, argument)?.defs[0];
  return def?.type === "Variable" &&
    def.parent.kind === "const" &&
    def.node.init?.type === "ObjectExpression"
    ? def.node.init
    : undefined;
}

const noFixedTimeWait = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow waiting a fixed time or a fixed number of event loop turns in tests instead of a state or a signal",
    },
    schema: [],
    messages: {
      abortAfter:
        "정해진 시간 뒤에 중단합니다. 상대가 그때쯤 기다리는 분기에 들어갔으리라는 가정이라, 늦거나 빠르면 그 분기를 거치지 않고 통과하거나 맞는 제품에서 실패합니다. 상대가 그 분기에 들어갔다는 신호(실행 활동의 진행 문구, 가짜 프로그램이 받은 요청, 붙잡은 gate에 도착)를 받은 뒤 중단하세요. 상한으로 쓰는 타이머는 담아 두고 clearTimeout으로 풉니다.",
      turns:
        "이벤트 루프 차례를 정해진 횟수만큼 넘기고 처리가 끝났다고 봅니다. 처리에 차례가 더 걸리면 끝나기 전에 보고, '아무 일도 없었다'는 확인이 거짓으로 통과합니다. 처리 끝 신호(요청 시작·완료, 응답, 진행 문구)를 기다리거나, 가짜 타이머를 남은 것이 없을 때까지 돌리세요(vi.runAllTimersAsync).",
      fixed:
        "시험이 정해진 시간만큼 잠들어 기다립니다. 잠든 시간은 신호가 아니어서 느린 실행기에서는 기다리던 일이 아직 끝나지 않습니다. 상태·준비 줄·처리 끝 신호를 기다리세요: 티어 소유자로 옮긴 시험은 소유자의 관찰이나 단계 하나 안의 다시 읽기로, 아직 옮기지 않은 시험은 vi.waitFor·expect.poll로, 브라우저 시험의 화면은 web-first 단언으로 기다립니다. 타이머 순서는 시계를 주입해(manualClock·가짜 타이머) 시험이 정하세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const report = (node) => context.report({ node, messageId: "fixed" });
    const loop = (node) => {
      if (waitsOneTurn(onlyStatement(node.body), sourceCode))
        context.report({ node, messageId: "turns" });
    };
    const countedLoop = (node) => {
      const body =
        node.body.type === "BlockStatement" ? node.body.body : [node.body];
      const breaksOn = (statement) =>
        statement.type === "IfStatement" &&
        !statement.alternate &&
        onlyStatement(statement.consequent)?.type === "BreakStatement" &&
        !onlyStatement(statement.consequent).label
          ? countedTest(statement.test)
          : undefined;
      const endless =
        !node.test ||
        (node.test.type === "Literal" && node.test.value === true);
      const counted = endless
        ? body.map(breaksOn).find(Boolean)
        : countedTest(node.test);
      if (!counted) return;
      const counts = (statement) =>
        statement.type === "ExpressionStatement" &&
        steps(statement.expression, counted.name);
      const waits = body.filter(
        (statement) => !counts(statement) && !breaksOn(statement)
      );
      if (
        (counted.stepsInTest || body.some(counts)) &&
        waits.length === 1 &&
        waitsOneTurn(waits[0], sourceCode)
      )
        context.report({ node, messageId: "turns" });
    };
    const consecutive = (statements) => {
      for (let i = 0; i + 1 < statements.length; i++) {
        if (
          !waitsOneTurn(statements[i], sourceCode) ||
          !waitsOneTurn(statements[i + 1], sourceCode)
        )
          continue;
        context.report({ node: statements[i], messageId: "turns" });
        while (
          i + 1 < statements.length &&
          waitsOneTurn(statements[i + 1], sourceCode)
        )
          i++;
      }
    };
    /** 호출 결과의 출처는 끝에 `()`가 붙는다. */
    const timedSignal = (node) =>
      comesFrom(sourceCode, node, "global:AbortSignal.timeout()");
    const optionsObject = (argument) => optionsObjectOf(sourceCode, argument);
    const takesTimedSignal = (call) =>
      call.arguments.some(
        (argument) =>
          timedSignal(argument) ||
          (optionsObject(argument)?.properties.some(
            (property) =>
              property.type === "Property" && timedSignal(property.value)
          ) ??
            false)
      );
    const expectsAbort = (call) => {
      const parent = call.parent;
      if (parent?.type !== "CallExpression" || parent.arguments[0] !== call)
        return false;
      if (isExpect(sourceCode, parent.callee)) {
        if (memberName(parent.parent) !== "rejects") return false;
        let matcher = parent.parent;
        while (matcher.parent?.type === "MemberExpression")
          matcher = matcher.parent;
        return (
          matcher.parent?.type === "CallExpression" &&
          matcher.parent.callee === matcher &&
          matcher.parent.arguments.some(namesAbort)
        );
      }
      return (
        /^(global:assert\.|module:assert(\/strict)?:)rejects$/.test(
          originName(sourceCode, parent.callee) ?? ""
        ) && parent.arguments.slice(1).some(namesAbort)
      );
    };
    return {
      ForStatement(node) {
        loop(node);
        if (!node.test) countedLoop(node);
      },
      ForOfStatement: loop,
      ForInStatement: loop,
      WhileStatement: countedLoop,
      DoWhileStatement: countedLoop,
      Program: (node) => consecutive(node.body),
      BlockStatement: (node) => consecutive(node.body),
      CallExpression(node) {
        const { callee } = node;
        if (takesTimedSignal(node) && expectsAbort(node))
          return context.report({ node, messageId: "abortAfter" });
        if (memberName(callee) === "waitForTimeout") return report(node);
        const name = originName(sourceCode, callee) ?? "";
        if (delayWaits.has(name)) return report(node);
        if (!timeouts.has(name)) return;
        const delay = node.arguments[1];
        if (!delay || (delay.type === "Literal" && delay.value === 0)) return;
        if (
          node.parent.type === "ExpressionStatement" &&
          onlyAborts(node.arguments[0])
        )
          return context.report({ node, messageId: "abortAfter" });
        const executor = enclosingExecutor(node, sourceCode);
        const resolve = executor?.params[0];
        if (
          resolve?.type !== "Identifier" ||
          raceMember(executor.parent, sourceCode)
        )
          return;
        if (onlyWakes(node.arguments[0], resolve.name)) report(node);
      },
    };
  },
};

const methodOf = (node) =>
  node?.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  !node.callee.computed &&
  node.callee.property.type === "Identifier"
    ? node.callee.property.name
    : undefined;
const positions = new Set(["first", "last", "nth"]);
const queries = /^(getBy[A-Z][A-Za-z]*|locator)$/;
const nameQueries = new Set([
  "getByText",
  "getByLabel",
  "getByTitle",
  "getByAltText",
  "getByPlaceholder",
]);
const hasOption = (argument, name) =>
  argument?.type === "ObjectExpression" &&
  argument.properties.some(
    (p) =>
      p.type === "Property" &&
      !p.computed &&
      p.key.type === "Identifier" &&
      p.key.name === name
  );
function matchesByName(call) {
  const method = methodOf(call);
  return (
    nameQueries.has(method) ||
    (method === "getByRole" && hasOption(call.arguments[1], "name")) ||
    (method === "filter" && hasOption(call.arguments[0], "hasText"))
  );
}

/** 변수에 담은 locator는 따라가지 않는다. */
const noPageWideLocator = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow finding an E2E target by text on the whole page or by position among page-wide or same-name matches",
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      pageText:
        "화면 전체에서 글자로 대상을 찾습니다. 같은 글이 대화 목록·활동·알림 같은 다른 영역에 생기면 다른 요소를 잡거나 여럿이 잡혀 실패합니다. 그 조직·대화·영역 locator(영역 이름, 조직 ID로 고른 locator) 안에서 찾고, 기다릴 대상은 동작이 새로 만든 ID로 찾으세요.",
      pagePosition:
        "화면 전체에서 찾은 여러 요소 중 순서(first·last·nth)로 하나를 고릅니다. 화면이 바뀌면 다른 요소를 고릅니다. 그 영역 locator 안에서 하나만 맞게 찾고, 동작이 새로 만든 것은 그 ID로 찾으세요.",
      namePosition:
        "이름·글자로 찾은 요소가 여럿이라 순서(first·last·nth)로 고릅니다. 이번 동작의 것인지 가리지 못해, 앞서 있던 같은 이름을 잡고 기다리지 않고 통과할 수 있습니다. 동작이 새로 만든 ID(data 속성, 주소)로 하나만 고르거나 그 영역 안으로 좁히세요. 순서 자체를 확인할 때는 이름 없이 목록 항목을 순서로 고르세요.",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program)
      throw new NeedsTypeInformation("tests/no-page-wide-locator");
    const isPage = (node) =>
      services.getTypeAtLocation(node).getSymbol()?.getName() === "Page";
    return {
      CallExpression(node) {
        const method = methodOf(node);
        if (method === "getByText" && isPage(node.callee.object))
          return context.report({ node, messageId: "pageText" });
        if (!positions.has(method)) return;
        let found = node.callee.object;
        let byName = false;
        for (;;) {
          byName ||= matchesByName(found);
          const step = methodOf(found);
          if (step !== "filter" && step !== "and") break;
          found = found.callee.object;
        }
        if (queries.test(methodOf(found) ?? "") && isPage(found.callee.object))
          return context.report({ node, messageId: "pagePosition" });
        if (byName) context.report({ node, messageId: "namePosition" });
      },
    };
  },
};

const locatorReads = new Map([
  ["isChecked", "toBeChecked"],
  ["isVisible", "toBeVisible"],
  ["isHidden", "toBeHidden"],
  ["isEnabled", "toBeEnabled"],
  ["isDisabled", "toBeDisabled"],
  ["isEditable", "toBeEditable"],
  ["getAttribute", "toHaveAttribute"],
  ["textContent", "toHaveText"],
  ["innerText", "toHaveText"],
  ["innerHTML", "toHaveText"],
  ["allTextContents", "toHaveText"],
  ["allInnerTexts", "toHaveText"],
  ["inputValue", "toHaveValue"],
  ["count", "toHaveCount"],
]);
const pageReads = new Map([["title", "toHaveTitle"]]);
const conversions = ["global:Number", "global:String", "global:Boolean"];

function memberName(member) {
  if (member.type !== "MemberExpression") return undefined;
  if (!member.computed) return member.property.name;
  return member.property.type === "Literal" &&
    typeof member.property.value === "string"
    ? member.property.value
    : undefined;
}

function carriesRead(parent, child, sourceCode) {
  switch (parent.type) {
    case "AwaitExpression":
    case "UnaryExpression":
    case "BinaryExpression":
    case "LogicalExpression":
    case "TSNonNullExpression":
    case "TSAsExpression":
    case "ChainExpression":
      return true;
    case "MemberExpression":
      return parent.object === child;
    case "CallExpression":
      return (
        parent.callee === child ||
        (parent.arguments.includes(child) &&
          comesFrom(sourceCode, parent.callee, ...conversions))
      );
    default:
      return false;
  }
}

function returningFunction(node) {
  if (node.type === "ArrowFunctionExpression") return node;
  for (let parent = node.parent; parent; parent = parent.parent)
    if (isFunction(parent) || parent.type === "FunctionDeclaration")
      return parent;
  return undefined;
}

function retriedArgument(value, sourceCode) {
  const call = value.parent;
  if (call?.type !== "CallExpression" || call.arguments[0] !== value)
    return false;
  const { callee } = call;
  return (
    isExpectMethod(sourceCode, callee, "poll") ||
    (isExpect(sourceCode, callee) && memberName(call.parent) === "toPass")
  );
}

function retryingFunction(node, sourceCode) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!isFunction(parent) && parent.type !== "FunctionDeclaration") continue;
    if (retriedArgument(parent, sourceCode)) return parent;
    const declarator = parent.parent;
    const variable =
      parent.type === "FunctionDeclaration"
        ? sourceCode.getDeclaredVariables(parent)[0]
        : declarator?.type === "VariableDeclarator" &&
            declarator.init === parent
          ? sourceCode.getDeclaredVariables(declarator)[0]
          : undefined;
    if (
      variable?.references.some((r) =>
        retriedArgument(r.identifier, sourceCode)
      )
    )
      return parent;
  }
  return undefined;
}

function assertionSubject(call, child, sourceCode) {
  if (call.type !== "CallExpression" || call.arguments[0] !== child)
    return false;
  const { callee } = call;
  return (
    isExpect(sourceCode, callee) || isExpectMethod(sourceCode, callee, "soft")
  );
}

/**
 * 객체·배열에 담았다 꺼낸 값, 다른 파일의 함수가 돌려준 값, `evaluate`로 읽은 값은 따라가지 않고, 읽은 값으로 흐름을 가르는 것(`if`)은
 * 짚지 않는다.
 */
const noOneShotUiRead = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow asserting a UI state read once from a Playwright locator instead of a retrying web-first assertion",
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      once: "화면 상태를 {{method}}()로 한 번 읽어 단언합니다. 읽는 순간 화면이 아직 바뀌지 않았으면 실패하고, 바뀌기 전의 값을 읽어 통과하기도 합니다. 다시 시도하며 기다리는 web-first 단언(`await expect(locator).{{matcher}}(…)`)이나 `expect.poll`로 확인하세요. 동작 전후의 순간 값을 비교하는 것이 계약이면 읽은 값은 기대값 자리에 둡니다(`toBeChecked({ checked: !before })`).",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const services = sourceCode.parserServices;
    if (!services?.program)
      throw new NeedsTypeInformation("tests/no-one-shot-ui-read");
    const typeName = (node) =>
      services.getTypeAtLocation(node).getSymbol()?.getName();

    /**
     * `origin`은 값을 얻는 자리(읽기 또는 도움 함수 호출)다.
     * 그 자리와 단언이 함께 다시 시도하는 함수(`expect.poll`·`toPass`) 안에 있으면 다시 읽으므로 한 번 읽기가 아니다.
     */
    function reachesSubject(node, seen, origin = node) {
      let child = node;
      for (let parent = child.parent; parent; parent = child.parent) {
        if (assertionSubject(parent, child, sourceCode)) {
          const retry = retryingFunction(parent, sourceCode);
          return !retry || !contains(retry, origin);
        }
        if (
          parent.type === "VariableDeclarator" &&
          parent.init === child &&
          parent.id.type === "Identifier"
        )
          return sourceCode
            .getDeclaredVariables(parent)
            .some((variable) => readsReach(variable, seen, origin));
        if (
          parent.type === "AssignmentExpression" &&
          parent.right === child &&
          parent.left.type === "Identifier"
        ) {
          const variable = bindingOf(sourceCode, parent.left);
          return variable ? readsReach(variable, seen, origin) : false;
        }
        if (
          parent.type === "ReturnStatement" ||
          (parent.type === "ArrowFunctionExpression" && parent.body === child)
        )
          return callsReach(returningFunction(parent), seen);
        if (
          memberName(parent) === "then" &&
          parent.object === child &&
          parent.parent.type === "CallExpression" &&
          parent.parent.callee === parent
        ) {
          const handler = parent.parent.arguments[0];
          const param = isFunction(handler) ? handler.params[0] : undefined;
          if (
            param &&
            sourceCode
              .getDeclaredVariables(handler)
              .some(
                (variable) =>
                  variable.defs.some((def) => contains(param, def.name)) &&
                  readsReach(variable, seen, origin)
              )
          )
            return true;
        }
        if (!carriesRead(parent, child, sourceCode)) return false;
        child = parent;
      }
      return false;
    }

    function readsReach(variable, seen, origin) {
      if (seen.has(variable)) return false;
      seen.add(variable);
      return variable.references.some(
        (reference) =>
          reference.isRead() &&
          reachesSubject(reference.identifier, seen, origin)
      );
    }

    function callsReach(fn, seen) {
      const variable = functionVariable(sourceCode, fn);
      if (!variable || seen.has(fn)) return false;
      seen.add(fn);
      return variable.references.some(({ identifier }) => {
        const call = identifier.parent;
        return (
          call.type === "CallExpression" &&
          call.callee === identifier &&
          reachesSubject(call, seen, call)
        );
      });
    }

    return {
      CallExpression(node) {
        const method = memberName(node.callee);
        const reads =
          locatorReads.has(method) && typeName(node.callee.object) === "Locator"
            ? locatorReads
            : pageReads.has(method) && typeName(node.callee.object) === "Page"
              ? pageReads
              : undefined;
        if (!reads || !reachesSubject(node, new Set())) return;
        context.report({
          node,
          messageId: "once",
          data: { method, matcher: reads.get(method) },
        });
      },
    };
  },
};

/** 선언 없는 전역(설정한 전역 포함)이면 undefined. */
export function bindingOf(sourceCode, identifier) {
  for (
    let scope = sourceCode.getScope(identifier);
    scope;
    scope = scope.upper
  ) {
    const variable = scope.set.get(identifier.name);
    if (variable) return variable.defs.length > 0 ? variable : undefined;
  }
  return undefined;
}

const contains = (outer, inner) =>
  outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1];

/** 이름 없이 넘긴 함수면 undefined. */
function functionVariable(sourceCode, fn) {
  if (fn?.type === "FunctionDeclaration" && fn.id)
    return sourceCode
      .getDeclaredVariables(fn)
      .find((variable) => variable.name === fn.id.name);
  const declarator = fn?.parent;
  if (
    declarator?.type === "VariableDeclarator" &&
    declarator.init === fn &&
    declarator.id.type === "Identifier"
  )
    return sourceCode.getDeclaredVariables(declarator)[0];
  return undefined;
}

function walkBody(fn, found) {
  const visit = (node) => {
    if (!node || typeof node.type !== "string") return;
    if (
      node !== fn &&
      (isFunction(node) || node.type === "FunctionDeclaration")
    )
      return;
    found(node);
    for (const key of Object.keys(node)) {
      if (key === "parent") continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === "string") visit(value);
    }
  };
  visit(fn);
}

function processKill(call, sourceCode) {
  return comesFrom(sourceCode, call.callee, "global:process.kill");
}

/** `process.kill`은 대상이 이미 사라지면 ESRCH로 던진다. */
function throwsSync(call, sourceCode) {
  const { callee } = call;
  const name =
    callee.type === "Identifier"
      ? callee.name
      : callee.type === "MemberExpression" && !callee.computed
        ? callee.property.name
        : undefined;
  return (
    processKill(call, sourceCode) || (name !== undefined && /Sync$/.test(name))
  );
}

/** `finally` 안에 정의한 함수의 몸과 기다리지 않는 다른 호출(`clearTimeout`·`mockRestore`·`child.kill`)은 보지 않는다. */
const noCleanupInFinally = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow waiting or calling a cleanup that can throw in a test's finally block",
    },
    schema: [],
    messages: {
      awaited:
        "finally에서 정리를 기다립니다. 정리가 실패하면 그 오류가 시험의 원래 실패를 가리고, 앞 정리가 실패하면 뒤 정리를 건너뛰어 프로그램·폴더가 남습니다. 자원을 잡은 직후 정리를 등록하세요: Vitest는 onTestFinished, node:test·Playwright·개발 도구는 withOwner(@babojubot/process/test-cleanup)의 소유자로 얻기. 등록한 정리는 역순으로 모두 돌고 그 실패는 원래 실패와 함께 보고됩니다. 앞 단계가 끝나야 하는 정리(프로그램을 끈 뒤 그 폴더 지우기)는 한 등록 안에 차례로 두고, 서로 무관한 단계는 attemptAll로 모두 시도하세요.",
      thrown:
        "finally에서 던질 수 있는 동기 정리(process.kill·*Sync)를 부릅니다. 대상이 이미 끝났거나 지우기가 실패하면 그 오류가 시험의 원래 실패를 가리고 뒤 정리를 건너뜁니다. 이미 사라진 대상만 넘어가는 끄기 함수(killAndWait 등)를 쓰고, 정리는 자원을 잡은 직후 onTestFinished로 등록하거나 withOwner(@babojubot/process/test-cleanup)의 소유자로 얻으세요.",
    },
  },
  create(context) {
    const reported = new Set();
    function enclosingFinally(node, guardable) {
      let child = node;
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (isFunction(parent) || parent.type === "FunctionDeclaration")
          return undefined;
        if (parent.type === "TryStatement") {
          if (parent.finalizer === child) return parent.finalizer;
          if (guardable && parent.block === child && parent.handler)
            return undefined;
        }
        child = parent;
      }
      return undefined;
    }
    const awaited = (node) => {
      const block = enclosingFinally(node, false);
      // 한 블록은 한 번만 알린다. 정리를 옮기면 블록의 기다림이 모두 없어진다.
      if (!block || reported.has(block)) return;
      reported.add(block);
      context.report({ node, messageId: "awaited" });
    };
    return {
      AwaitExpression: awaited,
      ForOfStatement(node) {
        if (node.await) awaited(node);
      },
      CallExpression(node) {
        if (
          throwsSync(node, context.sourceCode) &&
          enclosingFinally(node, true)
        )
          context.report({ node, messageId: "thrown" });
      },
    };
  },
};

/** vitest의 `it`은 `test`와 같은 함수이고, node:test는 모듈 자체가 시험 함수다(기본 내보내기·`test`·`it`이 모두 그 함수). */
const testFunctions = new Set([
  "module:@playwright/test:test",
  "module:vitest:test",
  "module:node:test:",
]);

/** `global`이면 선언 없는 전역(Vitest globals와 다른 파일이 둔 `…Test`)도 받는다. */
function isTestOrigin(origin, global) {
  if (!origin) return false;
  let { path } = origin;
  while (path.at(-1) === "extend()") path = path.slice(0, -1);
  if (origin.global !== undefined)
    return global && path.length === 0 && testNames.test(origin.global);
  // 저장소 도움은 시험 함수 이름(`…Test`)의 값이거나, 그 이름의 함수가 만들어 돌려준 시험 함수(`holdingTest(소유자)`)다.
  return (
    testFunctions.has(`module:${origin.module}:${path.join(".")}`) ||
    (repoModule.test(origin.module) &&
      path.length === 1 &&
      testNames.test(path[0].replace(/\(\)$/, "")))
  );
}

const hookModules = new Set(["vitest", "node:test"]);
function hookOf(origin, names) {
  if (!origin) return undefined;
  if (origin.global !== undefined && origin.path.length === 0)
    return names.has(origin.global) ? origin.global : undefined;
  const name = origin.path.at(-1);
  if (!names.has(name)) return undefined;
  const base = { ...origin, path: origin.path.slice(0, -1) };
  return (base.path.length === 0 && hookModules.has(base.module)) ||
    isTestOrigin(base, true)
    ? name
    : undefined;
}

const sharedHookNames = new Set(["afterEach", "afterAll", "after"]);

const sharedHook = (call, sourceCode) =>
  hookOf(
    originOf(sourceCode.getScope(call.callee), call.callee),
    sharedHookNames
  ) !== undefined;

function localFunction(identifier, sourceCode) {
  const variable = bindingOf(sourceCode, identifier);
  if (variable?.defs.length !== 1) return undefined;
  const [def] = variable.defs;
  const fn =
    def.type === "FunctionName" && def.node.type === "FunctionDeclaration"
      ? def.node
      : def.type === "Variable" &&
          def.parent.kind === "const" &&
          isFunction(def.node.init)
        ? def.node.init
        : undefined;
  if (
    !fn ||
    variable.references.some(
      (reference) => reference.isWrite() && !reference.init
    )
  )
    return undefined;
  return { fn, variable };
}

const cleanupNames =
  /^(close|dispose|destroy|end|release|terminate|cleanUp|cleanup|stop[A-Z]?\w*|remove[A-Z]?\w*|kill[A-Z]?\w*)$/;
function cleanupCall(argument, loopVariables, context) {
  const { sourceCode } = context;
  const call =
    argument.type === "ChainExpression" ? argument.expression : argument;
  if (
    call.type === "NewExpression" &&
    comesFrom(sourceCode, call.callee, "global:Promise")
  ) {
    const only = onlyExpression(call.arguments[0]);
    return only !== undefined && cleanupCall(only, new Set(), context);
  }
  if (call.type !== "CallExpression") return false;
  if (folderRemoval(call, context)) return true;
  const { callee } = call;
  if (callee.type === "Identifier")
    return cleanupNames.test(callee.name) || loopVariables.has(callee.name);
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    cleanupNames.test(callee.property.name)
  );
}

const removeFolderFile = "packages/process/src/remove-folder";
function folderRemoval(argument, context) {
  const call =
    argument.type === "ChainExpression" ? argument.expression : argument;
  if (call.type !== "CallExpression") return false;
  const origin = originOf(context.sourceCode.getScope(call), call.callee);
  return (
    origin?.module !== undefined &&
    origin.path.length === 1 &&
    origin.path[0] === "removeFolder" &&
    targetOf(context.filename, origin.module)?.file === removeFolderFile
  );
}

const loopTypes = new Set([
  "ForOfStatement",
  "ForInStatement",
  "ForStatement",
  "WhileStatement",
  "DoWhileStatement",
]);
function failurePath(node, fn) {
  const loopVariables = new Set();
  let guard;
  let inLoop = false;
  let child = node;
  for (
    let parent = node.parent;
    parent && parent !== fn;
    parent = parent.parent
  ) {
    if (
      !guard &&
      parent.type === "TryStatement" &&
      parent.block === child &&
      parent.handler
    )
      guard = parent;
    if (loopTypes.has(parent.type) && parent.body === child) {
      if (!guard) inLoop = true;
      const left = parent.left?.declarations?.[0]?.id ?? parent.left;
      if (left?.type === "Identifier") loopVariables.add(left.name);
    }
    child = parent;
  }
  return { guard, inLoop, loopVariables };
}

const statementsOf = (node) =>
  node.type === "BlockStatement" ||
  node.type === "StaticBlock" ||
  node.type === "Program"
    ? node.body
    : node.type === "SwitchCase"
      ? node.consequent
      : undefined;
const ends = (statement) =>
  statement.type === "ReturnStatement" || statement.type === "ThrowStatement";
function endsAfter(parent, child, until) {
  const list = statementsOf(parent);
  if (!list) return false;
  const to = until === undefined ? list.length : list.indexOf(until);
  return list.slice(list.indexOf(child) + 1, to).some(ends);
}
function mayFollow(a, b) {
  const above = new Set();
  for (let node = a; node; node = node.parent) above.add(node);
  let common = b;
  let bSide;
  while (!above.has(common)) {
    bSide = common;
    common = common.parent;
  }
  if (common === a) return false;
  let aSide = a;
  for (let parent = a.parent; parent !== common; parent = parent.parent) {
    if (endsAfter(parent, aSide)) return false;
    aSide = parent;
  }
  if (
    (common.type === "IfStatement" ||
      common.type === "ConditionalExpression") &&
    aSide !== common.test &&
    bSide !== common.test
  )
    return false;
  return !endsAfter(common, aSide, bSide);
}

/** 끄기 뒤에 폴더 지우기만 이어지면 짚지 않는다: 그 폴더를 쓰는 프로그램을 끈 뒤에 지우는 순서라, 끄기가 실패하면 폴더를 남기는 것이 맞다. */
function firstSkipped(fn, awaits, context) {
  for (const [index, node] of awaits.entries()) {
    const path = failurePath(node, fn);
    if (!cleanupCall(node.argument, path.loopVariables, context)) continue;
    const messageId = path.guard ? "caught" : "skipped";
    if (path.inLoop) return { node, messageId };
    let later = awaits.slice(index + 1).filter((next) => mayFollow(node, next));
    if (path.guard)
      later = later.filter(
        (next) =>
          contains(path.guard.block, next) &&
          cleanupCall(
            next.argument,
            failurePath(next, fn).loopVariables,
            context
          )
      );
    if (later.length === 0) continue;
    if (
      !folderRemoval(node.argument, context) &&
      later.every((next) => folderRemoval(next.argument, context))
    )
      continue;
    return { node, messageId };
  }
  return undefined;
}

function awaitsIn(fn, { forAwait = false } = {}) {
  const awaits = [];
  walkBody(fn, (node) => {
    if (
      node.type === "AwaitExpression" ||
      (forAwait && node.type === "ForOfStatement" && node.await)
    )
      awaits.push(node);
  });
  return awaits;
}

export const skippedCleanupIn = (block, context) =>
  firstSkipped(block, awaitsIn(block), context);

export function skippedSyncCleanupIn(block, context) {
  const steps = [];
  walkBody(block, (node) => {
    if (node.type === "CallExpression" && throwsSync(node, context.sourceCode))
      steps.push({ node, sync: true });
    else if (
      node.type === "AwaitExpression" &&
      cleanupCall(
        node.argument,
        failurePath(node, block).loopVariables,
        context
      )
    )
      steps.push({ node, sync: false });
  });
  for (const [index, step] of steps.entries()) {
    const path = failurePath(step.node, block);
    const messageId = path.guard ? "caught" : "skipped";
    if (step.sync && path.inLoop) return { node: step.node, messageId };
    const skipped = steps
      .slice(index + 1)
      .filter((next) => step.sync || next.sync)
      .filter((next) => !path.guard || contains(path.guard.block, next.node))
      .some((next) => mayFollow(step.node, next.node));
    if (skipped) return { node: step.node, messageId };
  }
  return undefined;
}

/** hook이 부르는 같은 파일 함수는 hook만 부르고 다시 대입하지 않는 한 단계까지만 보고, 다른 곳에서도 부르는 함수는 보지 않는다. */
const noSkippedCleanup = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow a shared cleanup hook or fixture that stops at the first failing cleanup",
    },
    schema: [],
    messages: {
      skipped:
        "정리 hook·fixture가 정리를 차례로 기다립니다. 앞 정리가 실패하면 거기서 끝나 뒤 자원(서버·listener·폴더)이 남습니다. 자원을 잡은 직후 onTestFinished(Vitest)로 각각 등록하거나 withOwner의 소유자로 얻거나, 서로 무관한 단계는 attemptAll(@babojubot/contracts)로 모두 시도하세요. 앞 단계가 끝나야 안전한 단계(프로그램을 끈 뒤 그 폴더 지우기)는 소유자 획득의 차례(늦게 얻은 것부터 놓음)에 맡기거나 attemptAll의 한 단계 안에 차례로 둡니다.",
      caught:
        "정리 hook·fixture가 정리 여러 개를 한 try…catch로 감쌉니다. 앞 정리가 실패하면 catch로 넘어가, 실패는 모아도 같은 try의 뒤 정리(반복이면 남은 차례)를 건너뛰어 뒤 자원이 남습니다. 서로 무관한 단계는 attemptAll(@babojubot/contracts)로 모두 시도하거나 자원을 잡은 직후 onTestFinished(Vitest)로 각각 등록하거나 withOwner의 소유자로 얻고, 직접 모으려면 정리마다(반복이면 차례마다) catch를 두세요. 앞 단계가 끝나야 안전한 단계(프로그램을 끈 뒤 그 폴더 지우기)는 소유자 획득의 차례(늦게 얻은 것부터 놓음)에 맡기거나 attemptAll의 한 단계 안에 차례로 둡니다.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const hooks = [];
    const fixtures = [];
    function hookFunction(call) {
      const argument = call.arguments.find(
        (a) => isFunction(a) || a.type === "Identifier"
      );
      if (isFunction(argument)) return argument;
      return argument && localFunction(argument, sourceCode)?.fn;
    }
    function addFixtures(call) {
      const [fixtureObject] = call.arguments;
      if (fixtureObject?.type !== "ObjectExpression") return;
      for (const property of fixtureObject.properties) {
        if (property.type !== "Property") continue;
        const value =
          property.value.type === "ArrayExpression"
            ? property.value.elements[0]
            : property.value;
        const use = value && isFunction(value) ? value.params[1] : undefined;
        if (use?.type !== "Identifier") continue;
        const provided = sourceCode
          .getDeclaredVariables(value)
          .find((variable) => variable.name === use.name);
        const awaits = awaitsIn(value);
        const at = awaits.findIndex(
          ({ argument }) =>
            argument.type === "CallExpression" &&
            provided.references.some(
              (reference) => reference.identifier === argument.callee
            )
        );
        if (at >= 0) fixtures.push({ fn: value, awaits: awaits.slice(at + 1) });
      }
    }
    function helpersOf(hook, hookFunctions, hookCalls) {
      const helpers = [];
      walkBody(hook, (node) => {
        if (node.type !== "CallExpression" || node.callee.type !== "Identifier")
          return;
        const local = localFunction(node.callee, sourceCode);
        if (!local || local.fn === hook || helpers.includes(local.fn)) return;
        const uses = local.variable.references.filter((r) => !r.init);
        const onlyHooks = uses.every(({ identifier }) => {
          if (hookCalls.has(identifier.parent)) return true;
          if (
            identifier.parent.type !== "CallExpression" ||
            identifier.parent.callee !== identifier
          )
            return false;
          for (let up = identifier.parent; up; up = up.parent)
            if (isFunction(up) || up.type === "FunctionDeclaration")
              return hookFunctions.has(up);
          return false;
        });
        if (onlyHooks) helpers.push(local.fn);
      });
      return helpers;
    }
    const reported = new Set();
    function report(found) {
      if (!found || reported.has(found.node)) return Boolean(found);
      reported.add(found.node);
      context.report({ node: found.node, messageId: found.messageId });
      return true;
    }
    return {
      CallExpression(call) {
        if (sharedHook(call, sourceCode)) {
          const fn = hookFunction(call);
          if (fn) hooks.push({ fn, call });
        }
        const made = originOf(sourceCode.getScope(call.callee), call.callee);
        if (
          made?.path.at(-1) === "extend" &&
          isTestOrigin({ ...made, path: made.path.slice(0, -1) }, false)
        )
          addFixtures(call);
      },
      "Program:exit"() {
        const hookFunctions = new Set(hooks.map(({ fn }) => fn));
        const hookCalls = new Set(hooks.map(({ call }) => call));
        for (const { fn } of hooks) {
          if (report(firstSkipped(fn, awaitsIn(fn), context))) continue;
          for (const helper of helpersOf(fn, hookFunctions, hookCalls))
            if (report(firstSkipped(helper, awaitsIn(helper), context))) break;
        }
        for (const { fn, awaits } of fixtures)
          report(firstSkipped(fn, awaits, context));
      },
    };
  },
};

function rethrows(handler) {
  let found = false;
  walkBody(handler.body, (node) => {
    if (node.type === "ThrowStatement") found = true;
  });
  return found;
}

function killsIn(block, sourceCode) {
  const kills = [];
  const visit = (node) => {
    if (!node || typeof node.type !== "string") return;
    if (isFunction(node) || node.type === "FunctionDeclaration") return;
    if (node.type === "CallExpression" && processKill(node, sourceCode))
      kills.push(node);
    if (
      node.type === "TryStatement" &&
      node.handler &&
      !rethrows(node.handler)
    ) {
      visit(node.handler);
      visit(node.finalizer);
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === "parent") continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === "string") visit(value);
    }
  };
  visit(block);
  return kills;
}

const consoleCall = (call, sourceCode) =>
  call?.type === "CallExpression" &&
  /^global:console\.[^.]+$/.test(originName(sourceCode, call.callee) ?? "");

function inConsoleArgument(node, sourceCode) {
  for (
    let child = node, parent = node.parent;
    parent &&
    !isFunction(parent) &&
    !/(Statement|Declaration)$/.test(parent.type);
    child = parent, parent = parent.parent
  )
    if (consoleCall(parent, sourceCode) && parent.arguments.includes(child))
      return true;
  return false;
}

/** console에 남기는 글 안에서는 다른 호출로 읽어도(`codeOf(error)`) 로그로만 남긴 것이다. */
function onlyLogged(identifier, sourceCode) {
  if (inConsoleArgument(identifier, sourceCode)) return true;
  let child = identifier;
  for (
    let parent = child.parent;
    parent;
    child = parent, parent = parent.parent
  ) {
    if (parent.type === "UnaryExpression" && parent.operator === "void")
      return parent.parent.type === "ExpressionStatement";
    if (parent.type === "CallExpression") {
      if (!parent.arguments.includes(child)) return false;
      if (consoleCall(parent, sourceCode)) return true;
      if (comesFrom(sourceCode, parent.callee, "global:String")) continue;
      return false;
    }
    if (
      parent.type === "TemplateLiteral" ||
      (parent.type === "BinaryExpression" && parent.operator === "+") ||
      (parent.type === "MemberExpression" &&
        parent.object === child &&
        !parent.computed)
    )
      continue;
    return false;
  }
  return false;
}

function loggingStatement(statement, sourceCode) {
  switch (statement.type) {
    case "EmptyStatement":
      return true;
    case "ExpressionStatement":
      return (
        consoleCall(statement.expression, sourceCode) ||
        (statement.expression.type === "UnaryExpression" &&
          statement.expression.operator === "void")
      );
    case "ReturnStatement": {
      const value = statement.argument;
      return (
        !value ||
        value.type === "Literal" ||
        (value.type === "Identifier" &&
          value.name === "undefined" &&
          !bindingOf(sourceCode, value)) ||
        (value.type === "TemplateLiteral" && value.expressions.length === 0)
      );
    }
    default:
      return false;
  }
}

const noIgnoredKillError = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description: "disallow ignoring the error of process.kill in tests",
    },
    schema: [],
    messages: {
      probe:
        '신호 0의 실패를 오류 코드를 보지 않고 넘깁니다(로그만 남기고 넘겨도 같습니다). 권한 거부(EPERM)·I/O 오류까지 "프로세스가 끝났다"로 숨어, 남은 프로그램의 폴더를 지우거나 멈춤 확인이 일찍 통과합니다. processAlive(@babojubot/process/test-cleanup)를 쓰세요. "프로세스 없음"(ESRCH)만 끝난 것으로 보고 다른 실패는 pid·원인과 함께 던집니다.',
      signal:
        '끄는 신호의 실패를 오류 코드를 보지 않고 넘깁니다(로그만 남기고 넘겨도 같습니다). 권한 거부(EPERM) 같은 실패까지 "이미 끝났다"로 숨어 프로그램이 남습니다. killUnlessGone(@babojubot/process/test-cleanup)을 쓰세요. 이미 끝난 대상(ESRCH)만 넘어가고 다른 실패는 pid·신호·원인과 함께 던집니다.',
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      TryStatement(node) {
        if (!node.handler || !ignoresError(node.handler, sourceCode)) return;
        const kills = killsIn(node.block, sourceCode);
        if (kills.length === 0) return;
        const probe = kills.some(
          ({ arguments: [, signal] }) =>
            signal?.type === "Literal" && signal.value === 0
        );
        context.report({
          node: node.handler,
          messageId: probe ? "probe" : "signal",
        });
      },
    };
  },
};

/** net·http·https·tls·http2의 서버는 모두 net.Server를 이어받아 `close(callback)`가 닫기 실패를 콜백의 첫 인수로 알린다(Node 문서). */
const serverMakers =
  /^module:(net|http|https|tls|http2):(createServer|createSecureServer)$/;
const serverClasses = /^module:(net|http|https|tls):Server$/;
const arrayCopies = new Set([
  "splice",
  "slice",
  "reverse",
  "toReversed",
  "filter",
  "concat",
]);
const elementCallbacks = new Set([
  "map",
  "flatMap",
  "forEach",
  "filter",
  "some",
  "every",
  "find",
]);
const SERVER = "server";

/** 타입 정보 없이 같은 파일 안에서 확인할 수 있는 출처만 따라가므로, 다른 파일에서 받은 서버는 Node 서버로 보지 않는다. */
function serverShapes(sourceCode) {
  const visiting = new Set();
  const serverType = (name) =>
    name.type === "Identifier"
      ? serverClasses.test(originName(sourceCode, name) ?? "")
      : name.type === "TSQualifiedName" &&
        name.right.name === "Server" &&
        /^module:(net|http|https|tls):$/.test(
          originName(sourceCode, name.left) ?? ""
        );
  function typeShape(type) {
    switch (type?.type) {
      case "TSTypeAnnotation":
        return typeShape(type.typeAnnotation);
      case "TSArrayType":
        return { element: typeShape(type.elementType) };
      case "TSTypeLiteral":
        return {
          property: (name) =>
            typeShape(
              type.members.find(
                (member) =>
                  member.type === "TSPropertySignature" &&
                  !member.computed &&
                  member.key.name === name
              )?.typeAnnotation
            ),
        };
      case "TSTypeReference": {
        const name = type.typeName;
        if (name.type === "Identifier" && name.name === "Array")
          return { element: typeShape(type.typeArguments?.params[0]) };
        return serverType(name) ? SERVER : undefined;
      }
      default:
        return undefined;
    }
  }
  function returnedShape(fn) {
    if (fn.body.type !== "BlockStatement") return shape(fn.body);
    let found;
    walkBody(fn, (node) => {
      if (!found && node.type === "ReturnStatement")
        found = shape(node.argument);
    });
    return found;
  }
  function variableShape(identifier) {
    const variable = bindingOf(sourceCode, identifier);
    if (variable?.defs.length !== 1 || visiting.has(variable)) return undefined;
    visiting.add(variable);
    try {
      const [def] = variable.defs;
      const declared = typeShape(def.name.typeAnnotation);
      if (declared) return declared;
      if (def.type === "Variable") {
        const loop = def.parent.parent;
        if (loop.type === "ForOfStatement" && loop.left === def.parent)
          return shape(loop.right)?.element;
        return shape(def.node.init);
      }
      if (def.type === "Parameter") {
        const call = def.node.parent;
        return call?.type === "CallExpression" &&
          call.arguments[0] === def.node &&
          def.node.params[0] === def.name &&
          elementCallbacks.has(methodOf(call))
          ? shape(call.callee.object)?.element
          : undefined;
      }
      return undefined;
    } finally {
      visiting.delete(variable);
    }
  }
  function shape(node) {
    switch (node?.type) {
      case "AwaitExpression":
        return shape(node.argument);
      case "ChainExpression":
      case "TSNonNullExpression":
        return shape(node.expression);
      case "TSAsExpression":
      case "TSSatisfiesExpression":
        return typeShape(node.typeAnnotation) ?? shape(node.expression);
      case "NewExpression":
        return serverClasses.test(originName(sourceCode, node.callee) ?? "")
          ? SERVER
          : undefined;
      case "Identifier":
        return variableShape(node);
      case "MemberExpression":
        return node.computed
          ? undefined
          : shape(node.object)?.property?.(node.property.name);
      case "ObjectExpression":
        return {
          property: (name) =>
            shape(
              node.properties.find(
                (p) =>
                  p.type === "Property" && !p.computed && p.key.name === name
              )?.value
            ),
        };
      case "CallExpression": {
        const { callee } = node;
        if (serverMakers.test(originName(sourceCode, callee) ?? ""))
          return SERVER;
        if (callee.type === "Identifier") {
          const local = localFunction(callee, sourceCode);
          if (!local || visiting.has(local.fn)) return undefined;
          visiting.add(local.fn);
          try {
            return returnedShape(local.fn);
          } finally {
            visiting.delete(local.fn);
          }
        }
        return arrayCopies.has(methodOf(node))
          ? shape(callee.object)
          : undefined;
      }
      default:
        return undefined;
    }
  }
  return shape;
}

function dropsCloseError(callback, resolver, sourceCode) {
  if (callback.type === "Identifier")
    return resolver.references.some(
      (reference) => reference.identifier === callback
    );
  if (!isFunction(callback)) return false;
  const [error] = callback.params;
  if (error) {
    if (error.type !== "Identifier") return false;
    const [received] = sourceCode
      .getDeclaredVariables(callback)
      .filter((variable) => variable.name === error.name);
    if (received.references.length > 0) return false;
  }
  return resolver.references.some(
    ({ identifier }) =>
      identifier.parent.type === "CallExpression" &&
      identifier.parent.callee === identifier &&
      contains(callback, identifier)
  );
}

/** 같은 파일에서 출처를 확인할 수 없는 서버의 `close` 콜백은 짚지 않는다. */
const noIgnoredCloseError = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow fulfilling a Promise with the error of a Node server's close in tests",
    },
    schema: [],
    messages: {
      dropped:
        "서버 닫기의 실패를 버립니다. Node 서버의 close는 실패(이미 닫힘·열린 적 없음)를 콜백의 첫 인수로 알리는데, 그 콜백이 resolve이거나 오류를 읽지 않고 resolve를 부르면 Promise가 이행해 정리 실패가 보고되지 않습니다. close((error) => (error ? reject(error) : resolve()))로 거절하세요. 서버 여러 개를 닫으면 하나가 실패해도 나머지를 닫게 attemptAll(@babojubot/contracts)의 단계로 나누거나 서버마다 onTestFinished로 등록합니다.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const shape = serverShapes(sourceCode);
    return {
      CallExpression(call) {
        if (methodOf(call) !== "close" || call.arguments.length !== 1) return;
        const executor = enclosingExecutor(call, sourceCode);
        if (!executor || bindingOf(sourceCode, executor.parent.callee)) return;
        const [resolve] = executor.params;
        if (resolve?.type !== "Identifier") return;
        const [resolver] = sourceCode
          .getDeclaredVariables(executor)
          .filter((variable) => variable.name === resolve.name);
        if (
          dropsCloseError(call.arguments[0], resolver, sourceCode) &&
          shape(call.callee.object) === SERVER
        )
          context.report({ node: call, messageId: "dropped" });
      },
    };
  },
};

const testNames = /^(it|test)$|Test$/;
const caseModifiers = new Set([
  "only",
  "skip",
  "fixme",
  "fail",
  "fails",
  "concurrent",
  "sequential",
  "todo",
]);

function testBody(call, sourceCode) {
  const origin = originOf(sourceCode.getScope(call.callee), call.callee);
  if (!origin) return undefined;
  let { path } = origin;
  if (path.at(-1) === "each()" || path.at(-1) === "for()")
    path = path.slice(0, -1);
  while (caseModifiers.has(path.at(-1))) path = path.slice(0, -1);
  if (!isTestOrigin({ ...origin, path }, true)) return undefined;
  const body = call.arguments.at(-1);
  return isFunction(body) ? body : undefined;
}

const groupNames = new Set(["describe", "suite"]);
function isTestOrGroup(origin) {
  if (isTestOrigin(origin, true)) return true;
  if (!origin) return false;
  if (origin.global !== undefined)
    return origin.path.length === 0 && groupNames.has(origin.global);
  if (!groupNames.has(origin.path.at(-1))) return false;
  const base = { ...origin, path: origin.path.slice(0, -1) };
  return (
    (base.path.length === 0 && hookModules.has(base.module)) ||
    isTestOrigin(base, true)
  );
}

// 제목 인자 앞에 오는 수식어: 표 돌리기, 조건 건너뜀, 실행 방식.
const titleModifiers = new Set([
  ...caseModifiers,
  "each()",
  "for()",
  "skipIf()",
  "runIf()",
  "serial",
  "parallel",
]);

// 보간 자리를 공백으로 이어 읽어 보간이 낸 번호(`#${n}`)는 보지 못하고, 보간된 저장소 이름 뒤의 `#`번호는 다른 저장소의 이슈라도 이력으로 본다.
// 문자열 이어붙임·변수로 넘긴 제목·`test.skip` 사유 글은 보지 않는다.
function titleText(node) {
  if (node?.type === "Literal" && typeof node.value === "string")
    return node.value;
  if (node?.type === "TemplateLiteral")
    return node.quasis.map((quasi) => quasi.value.raw).join(" ");
  return undefined;
}

const noHistoryTitle = {
  meta: {
    /** @type {"suggestion"} */
    type: "suggestion",
    docs: {
      description:
        "keep work history such as issue and PR numbers out of test, group and step titles",
    },
    schema: [repositoryOption],
    messages: {
      history:
        "시험·묶음·단계 제목에 작업 이력(이슈·PR 번호, 회차)이 있습니다. 제목은 그 시험이 지키는 동작을 말하게 하고 이력은 git과 PR에 남기세요. 다른 저장소의 이슈는 `owner/repo#번호`로 적습니다(CODING_STANDARDS.md#comments).",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const [{ repository }] = context.options;
    const isHistory = workHistoryIn(repository);
    return {
      CallExpression(node) {
        const title = titleText(node.arguments[0]);
        if (title === undefined || !isHistory(title)) return;
        const origin = originOf(sourceCode.getScope(node.callee), node.callee);
        if (!origin) return;
        let { path } = origin;
        while (titleModifiers.has(path.at(-1))) path = path.slice(0, -1);
        const step =
          path.at(-1) === "step" &&
          isTestOrigin({ ...origin, path: path.slice(0, -1) }, true);
        if (step || isTestOrGroup({ ...origin, path }))
          context.report({ node: node.arguments[0], messageId: "history" });
      },
    };
  },
};

const noExpectedFailure = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow marking a test as expected to fail (test.fail, it.fails)",
    },
    schema: [],
    messages: {
      unfinished:
        "시험을 미완성으로 표시합니다(node:test의 todo, Vitest의 todo, Playwright의 fixme). node:test의 todo 시험은 실패해도 실행이 통과하고, Vitest todo·Playwright fixme는 시험을 돌리지 않고 지나가 결함이 있어도 아무것도 드러나지 않습니다. 시험을 끝까지 써서 넣고, 아직 쓰지 않은 시험은 이슈에 남기세요. 운영체제 등 이유가 있는 건너뜀은 그 조건과 이유를 적은 skip으로 씁니다.",
      expected:
        "시험을 실패할 것으로 표시합니다(test.fail·it.fails). 어떤 이유로 실패해도 기대한 실패로 통과해, 준비가 앞서 실패하거나 정리가 실패해도 드러나지 않습니다. 의도된 실패는 그 실패를 내는 실행을 따로 돌려 종료 코드와 고유한 오류 문구만 실패로 인정하세요(Playwright는 apps/web/e2e/support/playwright-run.ts의 runPlaywright, 거절은 expect(…).rejects.toThrow(문구)).",
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      CallExpression(node) {
        // `it.fails.each(표)(…)`의 바깥 호출은 안쪽 호출(`it.fails.each(표)`)에서 본다.
        if (node.callee.type === "CallExpression") return;
        const origin = originOf(sourceCode.getScope(node.callee), node.callee);
        const at =
          origin?.path.findIndex((name) => /^fails?(\(\))?$/.test(name)) ?? -1;
        if (
          at >= 0 &&
          isTestOrigin({ ...origin, path: origin.path.slice(0, at) }, true)
        )
          context.report({ node, messageId: "expected" });
        const report = () => context.report({ node, messageId: "unfinished" });
        const marked =
          origin?.path.findIndex((name) =>
            /^(todo|fixme)(\(\))?$/.test(name)
          ) ?? -1;
        if (
          marked >= 0 &&
          isTestOrGroup({ ...origin, path: origin.path.slice(0, marked) })
        )
          return report();
        const testContext = (identifier) => {
          if (identifier?.type !== "Identifier") return false;
          const def = bindingOf(sourceCode, identifier)?.defs[0];
          return (
            def?.type === "Parameter" &&
            def.node.params[0] === def.name &&
            def.node.parent?.type === "CallExpression" &&
            testBody(def.node.parent, sourceCode) === def.node
          );
        };
        if (
          (isTestOrGroup(origin) ||
            (memberName(node.callee) === "test" &&
              testContext(node.callee.object))) &&
          node.arguments.some((argument) =>
            optionsObjectOf(sourceCode, argument)?.properties.some(
              (property) =>
                property.type === "Property" &&
                keyName(property) === "todo" &&
                !(
                  property.value.type === "Literal" &&
                  property.value.value === false
                )
            )
          )
        )
          return report();
        if (
          memberName(node.callee) === "todo" &&
          testContext(node.callee.object)
        )
          report();
      },
    };
  },
};

// 준비·정리 hook: 시험 파일이 읽히고 대역(`vi.mock`)이 등록된 뒤에 돈다.
const setupHookNames = new Set([
  "beforeAll",
  "beforeEach",
  "afterAll",
  "afterEach",
  "before",
  "after",
]);

const noStaticImportInSetup = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "allow a test setup file to load repository modules only inside its setup and cleanup hooks",
    },
    schema: [],
    messages: {
      staticImport:
        "시험 준비 파일(setupFiles)이 저장소 모듈 `{{source}}`을(를) hook 밖에서 불러옵니다. 준비 파일은 시험 파일보다 먼저 돌아, 여기서 읽힌 모듈은 시험 파일의 대역(vi.mock)을 받지 못하고 대역을 쓴다고 믿는 시험이 진짜 코드로 통과합니다. beforeAll·afterAll 같은 hook 안에서 `await import(…)`로 불러오고, 타입은 `import type`으로 가져오세요(packages/process/src/launcher-setup-support.ts).",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const inHook = (node) => {
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (!isFunction(parent) && parent.type !== "FunctionDeclaration")
          continue;
        const call = parent.parent;
        return (
          call?.type === "CallExpression" &&
          call.arguments.includes(parent) &&
          hookOf(
            originOf(sourceCode.getScope(call.callee), call.callee),
            setupHookNames
          ) !== undefined
        );
      }
      return false;
    };
    return importSites(context, (site) => {
      if (site.typeOnly || site.kind === "resolve") return;
      if (
        !site.source.startsWith(".") &&
        targetOf(context.filename, site.source) === undefined
      )
        return;
      if (
        (site.kind === "dynamic" || site.kind === "require") &&
        inHook(site.node)
      )
        return;
      context.report({
        node: site.node,
        messageId: "staticImport",
        data: { source: site.source },
      });
    });
  },
};

const perTestHookNames = new Set(["beforeEach", "afterEach"]);
function perTestHook(call, sourceCode) {
  if (
    !hookOf(
      originOf(sourceCode.getScope(call.callee), call.callee),
      perTestHookNames
    )
  )
    return undefined;
  const body = call.arguments.at(-1);
  return isFunction(body) ? body : undefined;
}

function enclosingTestBody(node, bodies) {
  for (let parent = node.parent; parent; parent = parent.parent)
    if (bodies.has(parent)) return parent;
  return undefined;
}

function unwrapType(node) {
  while (
    node &&
    (node.type === "TSAsExpression" ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "TSNonNullExpression")
  )
    node = node.expression;
  return node;
}

const isMadeContainer = (node) =>
  node?.type === "ArrayExpression" ||
  node?.type === "ObjectExpression" ||
  node?.type === "NewExpression";

/**
 * 변수가 그 파일이 만든 그릇(배열·객체 글자, `new`)으로 시작하면 그 종류: 읽기 전용으로 만든 배열·객체 글자(`[…] as const`,
 * `Object.freeze([…])`)는 `"frozen"`, 나머지 그릇(얼린 `new` 그릇 포함)은 `"open"`. 그 밖의 값(함수가 돌려준 소유자·도움 객체, 매개변수)은 undefined:
 * 그 상태는 만든 함수가 정하므로 모양으로 보지 않는다.
 */
function containerKind(variable, sourceCode) {
  const def = variable.defs[0];
  if (def?.type !== "Variable" || !def.node.init) return undefined;
  let init = def.node.init;
  let frozen = false;
  while (
    init.type === "TSAsExpression" ||
    init.type === "TSSatisfiesExpression" ||
    init.type === "TSNonNullExpression"
  ) {
    if (
      init.type === "TSAsExpression" &&
      init.typeAnnotation.type === "TSTypeReference" &&
      init.typeAnnotation.typeName.type === "Identifier" &&
      init.typeAnnotation.typeName.name === "const"
    )
      frozen = true;
    init = init.expression;
  }
  if (
    init.type === "CallExpression" &&
    comesFrom(sourceCode, init.callee, "global:Object.freeze")
  ) {
    frozen = true;
    init = unwrapType(init.arguments[0]);
  }
  if (!isMadeContainer(init)) return undefined;
  // 얼림은 글자로 만든 배열·객체에만 읽기 전용이다: `new`로 만든 그릇(Map·Set·Date)은 얼려도 안 상태가 바뀐다.
  return frozen && init.type !== "NewExpression" ? "frozen" : "open";
}

const typeNoteAround = (node) =>
  (node.parent?.type === "TSNonNullExpression" ||
    node.parent?.type === "TSAsExpression" ||
    node.parent?.type === "TSSatisfiesExpression") &&
  node.parent.expression === node
    ? node.parent
    : undefined;

function isWriteTarget(node) {
  const parent = node.parent;
  switch (parent.type) {
    case "AssignmentExpression":
    case "AssignmentPattern":
      return parent.left === node;
    case "UpdateExpression":
      return true;
    case "UnaryExpression":
      return parent.operator === "delete";
    case "ArrayPattern":
    case "RestElement":
      return true;
    case "Property":
      return parent.value === node && parent.parent.type === "ObjectPattern";
    case "ForOfStatement":
    case "ForInStatement":
      return parent.left === node;
    default:
      return false;
  }
}

/** 그릇을 넘겨받은 함수가 그 그릇에 하는 일은 따라가지 않는다. */
function knownUnchanged(identifier, kind) {
  let node = identifier;
  let member = false;
  for (;;) {
    const around = typeNoteAround(node);
    if (around) node = around;
    else if (
      node.parent?.type === "MemberExpression" &&
      node.parent.object === node
    ) {
      node = node.parent;
      member = true;
    } else break;
  }
  if (!member) return true;
  const parent = node.parent;
  if (parent.type === "CallExpression" && parent.callee === node)
    return (
      kind === "frozen" &&
      node.type === "MemberExpression" &&
      unwrapType(node.object) === identifier
    );
  return !isWriteTarget(node);
}

/**
 * 시험 밖에 정의한 도움 함수의 대입·읽기, 함수에 넘기거나 다른 이름에 담은 그릇, 함수가 돌려준 값(소유자·도움 객체)의 상태는
 * 따라가지 않는다.
 */
const afterEachNames = new Set(["afterEach"]);
const promiseRejectionHandler = (fn) => {
  const call = fn.parent;
  if (
    call?.type !== "CallExpression" ||
    call.callee.type !== "MemberExpression"
  )
    return false;
  const method = call.callee.property;
  if (method.type !== "Identifier") return false;
  return (
    (method.name === "catch" && call.arguments[0] === fn) ||
    (method.name === "then" && call.arguments[1] === fn)
  );
};
const insideFailureHandler = (node) => {
  for (let at = node.parent; at; at = at.parent) {
    if (at.type === "CatchClause") return true;
    if (isFunction(at)) return promiseRejectionHandler(at);
  }
  return false;
};
const tickSchedulers = new Set(["setImmediate", "nextTick", "queueMicrotask"]);
/** `new Promise((resolve) => setImmediate(resolve))`처럼 다음 틱에 풀리기만 하는 Promise. */
const tickPromise = (argument) => {
  if (
    argument.type !== "NewExpression" ||
    argument.callee.type !== "Identifier" ||
    argument.callee.name !== "Promise"
  )
    return false;
  const [executor] = argument.arguments;
  if (!executor || !isFunction(executor)) return false;
  const body =
    executor.body.type === "BlockStatement" && executor.body.body.length === 1
      ? executor.body.body[0].type === "ExpressionStatement"
        ? executor.body.body[0].expression
        : undefined
      : executor.body;
  if (body?.type !== "CallExpression") return false;
  const { callee } = body;
  const name =
    callee.type === "Identifier"
      ? callee.name
      : callee.type === "MemberExpression" &&
          callee.property.type === "Identifier"
        ? callee.property.name
        : undefined;
  return name !== undefined && tickSchedulers.has(name);
};
const isTick = (argument) =>
  (argument.type === "Literal" && argument.value === null) ||
  (argument.type === "Identifier" && argument.name === "undefined") ||
  (argument.type === "CallExpression" &&
    argument.callee.type === "MemberExpression" &&
    argument.callee.object.type === "Identifier" &&
    argument.callee.object.name === "Promise" &&
    argument.callee.property.type === "Identifier" &&
    argument.callee.property.name === "resolve" &&
    argument.arguments.length === 0) ||
  tickPromise(argument);

/** 소유자 엔진으로 옮긴 시험에서 리뷰가 거듭 잡은 모양을 막는다. */
const ownedTestShape = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "keep tests on the owner: no afterEach resets, no owner step inside an acquisition start, and no rethrow used as a type check",
    },
    schema: [],
    messages: {
      afterEach:
        'afterEach는 소유자의 정리보다 먼저 돌아, 정리가 아직 쓰는 대역·결함·환경을 먼저 되돌릴 수 있습니다. 되돌리기는 beforeEach에서 소유자에 맨 먼저 맡기세요(`beforeEach(() => owner.restore(() => { … }, "…"))`, 맨 나중에 돕니다).',
      stepInAcquire:
        "획득의 시작이 소유자 단계를 감싸면 획득은 단계의 Promise를 받고, 단계가 먼저 시한에 닿으면 늦게 끝난 실제 일의 놓기를 아무도 맡지 않습니다. 실제 일을 획득의 시작에 바로 두고 기다림은 `owner.within(acquisition, CODE)`로 하세요.",
      rethrow:
        "`if (!(x instanceof C)) throw x`는 x가 undefined(정상으로 끝남)일 때 undefined를 던져, 그것을 받는 쪽이 실패를 잃을 수 있습니다. 형 확인은 `assert(x instanceof C)`로 하세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      CallExpression(node) {
        if (
          hookOf(
            originOf(sourceCode.getScope(node.callee), node.callee),
            afterEachNames
          ) !== undefined
        )
          context.report({ node, messageId: "afterEach" });
        if (
          node.callee.type === "MemberExpression" &&
          node.callee.property.type === "Identifier" &&
          node.callee.property.name === "step"
        ) {
          for (let at = node.parent; at; at = at.parent) {
            if (!isFunction(at)) continue;
            const call = at.parent;
            if (
              call?.type === "CallExpression" &&
              call.arguments[0] === at &&
              call.callee.type === "MemberExpression" &&
              call.callee.property.type === "Identifier" &&
              call.callee.property.name === "acquire"
            )
              context.report({ node, messageId: "stepInAcquire" });
            break;
          }
        }
      },
      IfStatement(node) {
        const { test } = node;
        if (
          test.type !== "UnaryExpression" ||
          test.operator !== "!" ||
          test.argument.type !== "BinaryExpression" ||
          test.argument.operator !== "instanceof" ||
          test.argument.left.type !== "Identifier"
        )
          return;
        const thrown =
          node.consequent.type === "ThrowStatement"
            ? node.consequent
            : node.consequent.type === "BlockStatement" &&
                node.consequent.body.length === 1 &&
                node.consequent.body[0].type === "ThrowStatement"
              ? node.consequent.body[0]
              : undefined;
        if (
          thrown?.argument?.type !== "Identifier" ||
          thrown.argument.name !== test.argument.left.name ||
          insideFailureHandler(node)
        )
          return;
        context.report({ node, messageId: "rethrow" });
      },
    };
  },
};

/** 사건 대신 틱 수를 세는 기다림. 소유자 엔진 자체의 "아직 끝나지 않음" 시험처럼 기다릴 사건이 없는 곳에는 켜지 않는다. */
const noTickWait = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "wait for the event a test needs instead of counting microtasks or ticks",
    },
    schema: [],
    messages: {
      tick: "마이크로태스크·틱 수를 세는 기다림은 기다리는 사건을 보지 않습니다. 그 사건(신호·gate 도착, `whenScheduled`·`whenOnlyScheduled`, 소유자의 관찰)을 기다리세요.",
    },
  },
  create(context) {
    return {
      "ExpressionStatement > AwaitExpression"(node) {
        if (isTick(node.argument)) context.report({ node, messageId: "tick" });
      },
    };
  },
};

/** 상태를 타이머로 되풀이해 읽는 vitest 기다림. 옮긴 패키지에는 단계 code 없이 도는 기다림이 남지 않는다. */
const pollWaits = [
  "module:vitest:vi.waitFor",
  "module:vitest:vi.waitUntil",
  "global:vi.waitFor",
  "global:vi.waitUntil",
  "module:vitest:expect.poll",
  "global:expect.poll",
];
const noPollWait = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "wait for an event through the owner instead of polling with vitest's waitFor or expect.poll",
    },
    schema: [],
    messages: {
      poll: "vitest의 되풀이 기다림(`vi.waitFor`·`vi.waitUntil`·`expect.poll`)은 단계 code 없이 타이머로 다시 읽어, 멈추면 무엇을 기다렸는지 알리지 못합니다. 사건은 소유자의 관찰(`observe`·`wait`)로 기다리고, 알리지 않는 상태는 단계 하나로 다시 읽는 지원 도움(`@babojubot/process/test-support`의 `readUntil`)을 쓰세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      CallExpression(node) {
        if (comesFrom(sourceCode, node.callee, ...pollWaits))
          context.report({ node, messageId: "poll" });
      },
    };
  },
};

const noMarginImport = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "leave the report margin to the tier and support modules instead of adding it in a test",
    },
    schema: [],
    messages: {
      margin:
        "시험이 보고 여유(`outerMarginMs`)를 더해 시한을 셈합니다. 시한은 그 일을 아는 단계·지원 모듈이 정한 값(`stageTierMs`, `nestedReserveMs`, `reportAfter`, 지원 모듈의 끝 시한)을 씁니다.",
    },
  },
  create(context) {
    const report = (node) => context.report({ node, messageId: "margin" });
    return {
      "ImportSpecifier[imported.name='outerMarginMs']": report,
      "MemberExpression[property.name='outerMarginMs']": report,
    };
  },
};

const pageFunctions = new Set([
  "evaluate",
  "evaluateAll",
  "evaluateHandle",
  "addInitScript",
]);
const noUnsignalledFetch = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "wait for a network answer inside an owner entry by handing fetch that entry's signal",
    },
    schema: [],
    messages: {
      unsignalled:
        "신호 없는 `fetch`는 단계가 끝나도 요청을 끊지 못해, 답이 오지 않으면 시험이 상한 너머까지 남습니다. 소유자의 단계·획득 안에서 그 신호를 옵션 객체에 `signal`로 직접 넘기세요.",
    },
  },
  create(context) {
    /** 화면 안에서 도는 함수(`page.evaluate`·`addInitScript`의 콜백)의 요청은 화면의 일이라 시험의 신호가 닿지 않는다. */
    const runsInPage = (node) =>
      context.sourceCode
        .getAncestors(node)
        .some(
          (ancestor) =>
            functionTypes.has(ancestor.type) &&
            ancestor.parent.type === "CallExpression" &&
            ancestor.parent.arguments[0] === ancestor &&
            ancestor.parent.callee.type === "MemberExpression" &&
            pageFunctions.has(propertyName(ancestor.parent.callee))
        );
    /** 옵션이 다른 곳에서 오면 신호가 있는지 볼 수 없어 막는다. */
    const signalled = (options) =>
      options?.type === "ObjectExpression" &&
      options.properties.some(
        (property) =>
          property.type === "Property" &&
          !property.computed &&
          property.key.type === "Identifier" &&
          property.key.name === "signal"
      );
    return {
      "CallExpression[callee.name='fetch'], CallExpression[callee.object.name='globalThis'][callee.property.name='fetch']"(
        node
      ) {
        if (!signalled(node.arguments[1]) && !runsInPage(node))
          context.report({ node, messageId: "unsignalled" });
      },
    };
  },
};

const noBareScheduleWait = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "wait for a manual clock's schedule inside an owner step of the real-clock owner",
    },
    schema: [],
    messages: {
      bare: "수동 시계의 예약을 단계 밖에서 바로 기다리면, 예약이 생기지 않을 때 단계 code 없이 러너 시한까지 멈춥니다. 바깥(실제 시계) 소유자의 `step(code, () => clock.whenScheduled(…))`로 기다리세요.",
    },
  },
  create(context) {
    /** `<무엇>.<name>(…)` 부름이면 그 부름을, 아니면 없음을 돌려준다. */
    const memberCall = (node, name) =>
      node?.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      propertyName(node.callee) === name
        ? node
        : undefined;
    const scheduleWait = /^when(Only)?Scheduled$/;
    return {
      CallExpression(node) {
        if (node.callee.type !== "MemberExpression") return;
        const name = propertyName(node.callee);
        if (name === undefined || !scheduleWait.test(name)) return;
        // 소유자 단계 안에서만 받는다: `….wait(….observe(이 부름, …), code, …)`이거나, 가장 가까운 함수가
        // `….step(code, 함수)`의 그 함수일 때. 담아 두기·race·then·return 모두 이 밖이면 막는다.
        const observed = memberCall(node.parent, "observe");
        if (
          observed?.arguments[0] === node &&
          memberCall(observed.parent, "wait")?.arguments[0] === observed
        )
          return;
        const around = context.sourceCode
          .getAncestors(node)
          .findLast((ancestor) => functionTypes.has(ancestor.type));
        if (
          around !== undefined &&
          memberCall(around.parent, "step")?.arguments[1] === around
        )
          return;
        context.report({ node, messageId: "bare" });
      },
    };
  },
};

const noExistsSync = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "judge whether an entry is there by its lookup failure code, not by existsSync",
    },
    schema: [],
    messages: {
      existsSync:
        '`existsSync`는 권한 거절 같은 조회 실패도 false로 접어, 항목이 없다는 단언이 다른 실패에도 통과합니다. `entryState`(@babojubot/process/test-support)로 "present"·"absent"를 보세요. ENOENT만 없음이고 다른 조회 실패는 던집니다.',
    },
  },
  create(context) {
    const report = (node) => context.report({ node, messageId: "existsSync" });
    return {
      ImportSpecifier(node) {
        const source = node.parent.source.value;
        if (
          (source === "fs" || source === "node:fs") &&
          node.imported.type === "Identifier" &&
          node.imported.name === "existsSync"
        )
          report(node);
      },
      "MemberExpression[property.type='Identifier'][property.name='existsSync']"(
        node
      ) {
        report(node);
      },
    };
  },
};

// 폴더 감시는 감시가 시작되기 전의 변화를 놓칠 수 있다(macOS는 감시를 다른 스레드에서 늦게 시작한다).
const fileWatchModules = new Set([
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
]);
const fileWatches = new Set([
  "module:fs:watch",
  "module:fs:watchFile",
  "module:fs/promises:watch",
]);
const noFileWatch = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow file watchers in tests and fixture programs; synchronize through a connection or an explicit signal",
    },
    schema: [],
    messages: {
      watch:
        "폴더 감시(`watch`·`watchFile`)는 감시가 시작되기 전의 변화를 놓쳐 기다림이 멈출 수 있습니다. 가짜 프로그램과는 지점 연결(`fixture-points-support.ts`의 `reached`·`release`, 프로그램 쪽 `enterFixturePoint`)이나 명시적 신호로 맞추세요.",
    },
  },
  create(context) {
    const report = (node) => context.report({ node, messageId: "watch" });
    return {
      ImportSpecifier(node) {
        if (
          fileWatchModules.has(node.parent.source.value) &&
          node.imported.type === "Identifier" &&
          (node.imported.name === "watch" || node.imported.name === "watchFile")
        )
          report(node);
      },
      MemberExpression(node) {
        if (fileWatches.has(originName(context.sourceCode, node) ?? ""))
          report(node);
      },
    };
  },
};

const noStateBetweenTests = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow passing state from one test to another through an outer variable or serial mode",
    },
    schema: [],
    messages: {
      shared:
        "다른 시험이 대입하거나 바꾼 값을 이 시험이 읽습니다(`{{name}}`). 앞 시험이 실패하거나 이 시험만 이름으로 돌리면 값이 없어 엉뚱한 곳에서 실패합니다. 준비는 beforeEach·fixture가 시험마다 만들고, 한 동작과 그 뒤의 확인은 한 시험 안에 두세요. 시험이 끝난 뒤(fixture 정리 뒤)의 상태는 그 시험을 따로 실행해 확인합니다(apps/web/e2e/support/playwright-run.ts).",
      serial:
        "시험을 차례대로 묶습니다. 앞 시험이 실패하면 뒤 시험이 돌지 않고, 뒤 시험이 앞 시험이 남긴 상태에 기대게 됩니다. 시험마다 혼자 돌아도 통과하게 준비를 각 시험·beforeEach·fixture에 두세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const bodies = new Set();
    const perTestHooks = new Set();
    const report = (node) => context.report({ node, messageId: "serial" });
    return {
      CallExpression(node) {
        const body = testBody(node, sourceCode);
        if (body) bodies.add(body);
        const hook = perTestHook(node, sourceCode);
        if (hook) perTestHooks.add(hook);
        const origin = originOf(sourceCode.getScope(node.callee), node.callee);
        const method = origin?.path.at(-1);
        const onDescribe =
          origin?.path.at(-2) === "describe" &&
          isTestOrigin({ ...origin, path: origin.path.slice(0, -2) }, true);
        if (method === "serial" && onDescribe) report(node);
        if (
          method === "configure" &&
          onDescribe &&
          node.arguments[0]?.type === "ObjectExpression" &&
          node.arguments[0].properties.some(
            (p) =>
              p.type === "Property" &&
              !p.computed &&
              p.key.type === "Identifier" &&
              p.key.name === "mode" &&
              p.value.type === "Literal" &&
              p.value.value === "serial"
          )
        )
          report(node);
      },
      "Program:exit"() {
        for (const scope of sourceCode.scopeManager.scopes)
          for (const variable of scope.variables) {
            const [declared] = variable.identifiers;
            if (!declared || enclosingTestBody(declared, bodies)) continue;
            const writes = variable.references.filter(
              (reference) => reference.isWrite() && !reference.init
            );
            // 시험마다 도는 hook이 대입하면(afterEach가 비우기 등) 앞 시험의 값이 다음 시험에 남지 않는다.
            if (
              writes.some((reference) =>
                enclosingTestBody(reference.identifier, perTestHooks)
              )
            )
              continue;
            const reported = new Set();
            const kind = containerKind(variable, sourceCode);
            if (kind) {
              const changers = new Set();
              for (const reference of variable.references) {
                const body = enclosingTestBody(reference.identifier, bodies);
                if (body && !knownUnchanged(reference.identifier, kind))
                  changers.add(body);
              }
              for (const reference of variable.references) {
                const body = enclosingTestBody(reference.identifier, bodies);
                if (
                  !body ||
                  reported.has(body) ||
                  ![...changers].some((changer) => changer !== body)
                )
                  continue;
                reported.add(body);
                context.report({
                  node: reference.identifier,
                  messageId: "shared",
                  data: { name: variable.name },
                });
              }
            }
            const writers = new Set();
            for (const reference of writes) {
              const body = enclosingTestBody(reference.identifier, bodies);
              if (body) writers.add(body);
            }
            if (!writers.size) continue;
            // 자기 값을 쓰는 시험: 그 본문에서 이 변수를 처음 만나는 곳이 그 자리를 품은 함수(본문이나 본문 안의 콜백)의 맨 위 문인 그냥 대입(`x = …`)이다.
            const owners = new Set(
              [...writers].filter((body) => {
                const first = variable.references.find(
                  (reference) =>
                    enclosingTestBody(reference.identifier, bodies) === body
                );
                const assignment = first?.identifier.parent;
                return (
                  first.isWrite() &&
                  !first.isRead() &&
                  assignment?.type === "AssignmentExpression" &&
                  assignment.parent.type === "ExpressionStatement" &&
                  assignment.parent.parent ===
                    owningFunction(assignment)?.body &&
                  // 오른쪽에서 같은 변수를 읽으면(`x = x ?? make()`) 없을 때만 넣기와 같다.
                  !variable.references.some(
                    (reference) =>
                      reference.isRead() &&
                      contains(assignment.right, reference.identifier)
                  )
                );
              })
            );
            for (const reference of variable.references) {
              if (!reference.isRead()) continue;
              const body = enclosingTestBody(reference.identifier, bodies);
              if (
                !body ||
                owners.has(body) ||
                reported.has(body) ||
                ![...writers].some((writer) => writer !== body)
              )
                continue;
              {
                reported.add(body);
                context.report({
                  node: reference.identifier,
                  messageId: "shared",
                  data: { name: variable.name },
                });
              }
            }
          }
      },
    };
  },
};

const isProcessEnv = (node, sourceCode) =>
  comesFrom(sourceCode, node, "global:process.env");

const envChangingCalls = [
  "global:Object.assign",
  "global:Object.defineProperty",
  "global:Object.defineProperties",
  "global:Reflect.set",
  "global:Reflect.deleteProperty",
  "global:Reflect.defineProperty",
];

const propertyChangingCalls = [
  "global:Reflect.set",
  "global:Reflect.deleteProperty",
  "global:Reflect.defineProperty",
  "global:Object.defineProperty",
];
const objectChangingCalls = [
  "global:Object.assign",
  "global:Object.defineProperties",
];

function assignedTargets(target) {
  switch (target?.type) {
    case "ArrayPattern":
      return target.elements.flatMap(assignedTargets);
    case "ObjectPattern":
      return target.properties.flatMap((property) =>
        assignedTargets(
          property.type === "RestElement" ? property.argument : property.value
        )
      );
    case "AssignmentPattern":
      return assignedTargets(target.left);
    case "RestElement":
      return assignedTargets(target.argument);
    case undefined:
      return [];
    default:
      return [target];
  }
}

const noProcessEnvChange = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: { description: "disallow changing process.env in tests" },
    schema: [],
    messages: {
      change:
        "시험이 process.env를 직접 바꾸면 원래 값을 잃고(대입·delete), 복원을 빠뜨리거나 다른 정리 뒤에 두면 뒤 시험·같은 프로세스의 다른 파일이 그 값을 물려받습니다. `vi.stubEnv(name, value)`로 바꾸고 바로 `onTestFinished(() => { vi.unstubAllEnvs(); })`(또는 그 일만 하는 `afterEach`)로 시작 전 값으로 돌려놓으세요. 자식 프로세스에 줄 환경은 `{ ...process.env, NAME: value }`처럼 새 객체로 만들어 넘기고, Vitest globalSetup이 시험에 넘길 값은 `provide`·`inject`로, Playwright globalSetup은 파일로 넘깁니다.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const changesEnv = (target) =>
      target.type === "MemberExpression" &&
      (isProcessEnv(target.object, sourceCode) ||
        isProcessEnv(target, sourceCode));
    const report = (node) => context.report({ node, messageId: "change" });
    const isProcess = (node) => comesFrom(sourceCode, node, "global:process");
    const assigns = (node, target) => {
      if (assignedTargets(target).some(changesEnv)) report(node);
    };
    const mayCarryEnv = (argument) =>
      argument?.type !== "ObjectExpression" ||
      argument.properties.some(
        (property) =>
          property.type !== "Property" ||
          keyName(property) === undefined ||
          keyName(property) === "env"
      );
    return {
      AssignmentExpression(node) {
        assigns(node, node.left);
      },
      ForOfStatement(node) {
        assigns(node, node.left);
      },
      ForInStatement(node) {
        assigns(node, node.left);
      },
      UpdateExpression(node) {
        if (changesEnv(node.argument)) report(node);
      },
      UnaryExpression(node) {
        if (node.operator === "delete" && changesEnv(node.argument))
          report(node);
      },
      CallExpression(node) {
        const { callee } = node;
        const [target] = node.arguments;
        if (
          comesFrom(sourceCode, callee, ...envChangingCalls) &&
          target &&
          isProcessEnv(target, sourceCode)
        )
          return report(node);
        if (!target || !isProcess(target)) return;
        const [, key] = node.arguments;
        if (
          comesFrom(sourceCode, callee, ...propertyChangingCalls) &&
          !(key?.type === "Literal" && key.value !== "env")
        )
          return report(node);
        if (
          comesFrom(sourceCode, callee, ...objectChangingCalls) &&
          node.arguments.slice(1).some(mayCarryEnv)
        )
          report(node);
      },
    };
  },
};

/** 받지 않거나 구조 분해로 받으면 undefined. */
function errorVariable(handler, sourceCode) {
  const param =
    handler.type === "CatchClause" ? handler.param : handler.params[0];
  if (param?.type !== "Identifier") return undefined;
  return sourceCode
    .getDeclaredVariables(handler)
    .find((variable) => variable.defs.some((def) => def.name === param));
}

/**
 * 구조 분해로 받으면 받은 오류를 다시 던지지 못하므로 받지 않은 것으로 본다.
 * 모아 둔 로그로 나중에 실패시키는 도움 함수가 있을 수 있어, 로그는 전역 console만 본다.
 */
function ignoresError(handler, sourceCode) {
  const param =
    handler.type === "CatchClause" ? handler.param : handler.params[0];
  const error = param && errorVariable(handler, sourceCode);
  if (!error) return true;
  if (error.references.length === 0) return true;
  const statements =
    handler.body.type === "BlockStatement"
      ? handler.body.body
      : [{ type: "ExpressionStatement", expression: handler.body }];
  return (
    error.references.every(({ identifier }) =>
      onlyLogged(identifier, sourceCode)
    ) &&
    statements.every((statement) => loggingStatement(statement, sourceCode))
  );
}

function exitsIn(block) {
  const exits = [];
  walkBody(block, (node) => {
    if (
      ["ReturnStatement", "BreakStatement", "ContinueStatement"].includes(
        node.type
      )
    )
      exits.push(node);
  });
  return exits;
}

/** 오류의 종류를 담는 칸(Node·DOM 오류의 `code`·`name`). 문구(`message`)는 종류가 아니다. */
const errorKindFields = new Set(["code", "name"]);

function knownRethrow(handler, block, sourceCode) {
  const error = errorVariable(handler, sourceCode);
  if (!error)
    return (
      block.body.at(-1)?.type === "ThrowStatement" &&
      exitsIn(block).length === 0
    );
  const bare = (node) =>
    passThrough.has(node.type) ? bare(node.expression) : node;
  const isError = (node) =>
    error.references.some((reference) => reference.identifier === bare(node));
  const fromError = (node) => {
    const value = bare(node);
    return (
      isError(value) ||
      (value.type === "MemberExpression" &&
        isError(value.object) &&
        propertyName(value) === "cause")
    );
  };
  const judgeCallee = (callee) => {
    const value = bare(callee);
    return value.type === "Identifier"
      ? bindingOf(sourceCode, value) !== undefined
      : value.type === "CallExpression" && judgeCallee(value.callee);
  };
  const judges = (node) => {
    const call = bare(node);
    return (
      call.type === "CallExpression" &&
      judgeCallee(call.callee) &&
      call.arguments.some(fromError)
    );
  };
  const kindOf = (node) => {
    const value = bare(node);
    return (
      (value.type === "MemberExpression" &&
        fromError(value.object) &&
        errorKindFields.has(propertyName(value) ?? "")) ||
      judges(value)
    );
  };
  const kindText = (node) => {
    const value = bare(node);
    return (
      value.type === "Literal" &&
      typeof value.value === "string" &&
      value.value !== ""
    );
  };
  /** 받은 오류를 자기 자신과 견주기는 언제나 참이라 확인이 아니다. */
  const compares = (binary, operators) =>
    operators.includes(binary.operator) &&
    [
      [binary.left, binary.right],
      [binary.right, binary.left],
    ].some(
      ([side, other]) =>
        (isError(side) && !isError(other)) || (kindOf(side) && kindText(other))
    );
  const listed = (call) => {
    const callee = bare(call.callee);
    if (
      callee.type !== "MemberExpression" ||
      propertyName(callee) !== "includes" ||
      call.arguments.length !== 1
    )
      return false;
    if (isError(call.arguments[0])) return true;
    const list = bare(callee.object);
    return (
      list.type === "ArrayExpression" &&
      list.elements.length > 0 &&
      list.elements.every((each) => each && kindText(each)) &&
      kindOf(call.arguments[0])
    );
  };
  /** 조건이 참이면 오류가 확인한 종류다. */
  const passes = (node) => {
    const test = bare(node);
    switch (test.type) {
      case "UnaryExpression":
        return test.operator === "!" && fails(test.argument);
      case "LogicalExpression":
        return test.operator === "&&"
          ? passes(test.left) || passes(test.right)
          : test.operator === "||" && passes(test.left) && passes(test.right);
      case "BinaryExpression":
        return (
          (test.operator === "instanceof" && isError(test.left)) ||
          compares(test, ["===", "=="])
        );
      case "CallExpression":
        return judges(test) || listed(test);
      default:
        return false;
    }
  };
  /** 조건이 거짓이면 오류가 확인한 종류다. */
  const fails = (node) => {
    const test = bare(node);
    switch (test.type) {
      case "UnaryExpression":
        return test.operator === "!" && passes(test.argument);
      case "LogicalExpression":
        return test.operator === "||"
          ? fails(test.left) || fails(test.right)
          : test.operator === "&&" && fails(test.left) && fails(test.right);
      case "BinaryExpression":
        return compares(test, ["!==", "!="]);
      default:
        return false;
    }
  };
  const only = (statement) =>
    statement.type === "BlockStatement"
      ? statement.body.length === 1 && statement.body[0]
      : statement;
  const [first] = block.body;
  if (
    first?.type === "IfStatement" &&
    !first.alternate &&
    (first.consequent.type === "BlockStatement"
      ? first.consequent.body.at(-1)
      : first.consequent
    )?.type === "ThrowStatement" &&
    exitsIn(first.consequent).length === 0 &&
    fails(first.test)
  )
    return true;
  return (
    block.body.at(-1)?.type === "ThrowStatement" &&
    exitsIn(block).every((exit) =>
      block.body.some(
        (statement) =>
          statement.type === "IfStatement" &&
          !statement.alternate &&
          only(statement.consequent) === exit &&
          passes(statement.test)
      )
    )
  );
}

function judgedOnly(identifier) {
  let child = identifier;
  for (
    let parent = child.parent;
    parent;
    child = parent, parent = parent.parent
  ) {
    switch (parent.type) {
      case "IfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
      case "ForStatement":
      case "ConditionalExpression":
        return parent.test === child;
      case "MemberExpression":
        if (parent.object !== child) return false;
        continue;
      case "CallExpression":
        if (!parent.arguments.includes(child)) return false;
        continue;
      case "UnaryExpression":
        if (parent.operator === "void" || parent.operator === "delete")
          return false;
        continue;
      case "BinaryExpression":
      case "LogicalExpression":
        continue;
      default:
        if (passThrough.has(parent.type)) continue;
        return false;
    }
  }
  return false;
}

/**
 * `"ignored"`: 받은 오류를 보지 않고 정상으로 끝날 수 있다(던지지 않으면서 오류를 조건으로만 묻는 처리기 포함).
 * `"unknown"`: 다시 던지는 처리기가 아는 모양이 아니다.
 * undefined: 거절을 이행으로 바꾸지 않는다. 모든 길에서 던지면 오류를 읽지 않아도 그렇다.
 */
function handlerVerdict(handler, sourceCode) {
  const block =
    handler.body.type === "BlockStatement" ? handler.body : undefined;
  let throws = false;
  if (block)
    walkBody(block, (node) => {
      if (node.type === "ThrowStatement") throws = true;
    });
  if (throws && knownRethrow(handler, block, sourceCode)) return undefined;
  if (ignoresError(handler, sourceCode)) return "ignored";
  if (throws) return "unknown";
  const reads =
    errorVariable(handler, sourceCode)?.references.map(
      ({ identifier }) => identifier
    ) ?? [];
  return reads.some(judgedOnly) &&
    reads.every(
      (identifier) =>
        judgedOnly(identifier) || onlyLogged(identifier, sourceCode)
    )
    ? "ignored"
    : undefined;
}

function handlerFunction(handler, sourceCode) {
  if (handler?.type !== "Identifier")
    return isFunction(handler) ? handler : undefined;
  const def = bindingOf(sourceCode, handler)?.defs[0];
  if (def?.type === "FunctionName") return def.node;
  return def?.type === "Variable" &&
    def.parent.kind === "const" &&
    isFunction(def.node.init)
    ? def.node.init
    : undefined;
}

function returnedAsIs(identifier, sourceCode) {
  const variable = bindingOf(sourceCode, identifier);
  if (!variable) return false;
  return variable.references.some((reference) => {
    const { parent } = reference.identifier;
    if (parent.type === "ReturnStatement")
      return returningFunction(parent) === variable.scope.block;
    return (
      parent.type === "Property" &&
      parent.value === reference.identifier &&
      returnedObject(parent.parent) &&
      owningFunction(parent) === variable.scope.block
    );
  });
}

/** `behavior`는 글자 그대로 "wait"·"default"로 적거나 적지 않은 객체만 받는다. */
function dropsHandlerErrors(call, services) {
  const checker = services.program.getTypeChecker();
  const node = services.esTreeNodeToTSNodeMap.get(call);
  const signature = checker.getResolvedSignature(node);
  const declared = signature?.getDeclaration()?.getSourceFile().fileName;
  if (!/[\\/]node_modules[\\/]playwright(-core)?[\\/]/.test(declared ?? ""))
    return false;
  const known = (property) => {
    const name = property.type === "Property" ? keyName(property) : undefined;
    if (name !== "behavior") return name !== undefined;
    const { value } = property;
    return (
      value.type === "Literal" && ["wait", "default"].includes(value.value)
    );
  };
  return call.arguments.some((argument, index) => {
    const parameter = signature.getParameters()[index];
    const type =
      parameter &&
      checker.getNonNullableType(
        checker.getTypeOfSymbolAtLocation(parameter, node)
      );
    if (!type?.getProperty("behavior")) return false;
    return (
      argument.type !== "ObjectExpression" || !argument.properties.every(known)
    );
  });
}

/** 타입 정보 규칙 `no-floating-promises`는 `.catch(…)`가 붙은 Promise를 처리한 것으로 보므로 이 모양이 그 검사를 비켜 간다. */
const noDroppedHandlerErrors = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow a Playwright call in tests that drops the errors of the handlers it takes off",
      // Playwright 메서드인지는 타입으로 본다.
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      handlerErrorsDropped:
        'Playwright가 떼어 낸 처리기의 오류를 버리게 합니다(`behavior: "ignoreErrors"`이거나 판정할 수 없는 옵션 값). 처리기가 실패해도 시험이 보지 못하고, 진행 중인 처리기의 끝도 확인하지 않습니다. 처리기마다 그 일의 결과(Promise)를 시험의 소유자가 받아 두고, 붙잡은 응답을 푼 뒤 `unrouteAll({ behavior: "wait" })`로 처리기가 끝나기를 상한 안에서 기다려 그 결과를 확인하세요. 옵션 값은 글자 그대로 "wait"·"default"로 적습니다.',
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program)
      throw new NeedsTypeInformation("tests/no-dropped-handler-errors");
    return {
      CallExpression(node) {
        if (dropsHandlerErrors(node, services))
          context.report({ node, messageId: "handlerErrorsDropped" });
      },
    };
  },
};

const noDroppedRejection = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow a rejection handler in tests that ends normally without looking at the error it got",
    },
    schema: [],
    messages: {
      oneBranch:
        '다시 던지는 거절 처리기의 모양을 판정할 수 없습니다. 던지지 않는 길이 받은 오류의 종류를 확인한 길인지 알 수 없어, 그 밖의 거절을 조용히 이행으로 바꿀 수 있습니다. 아는 모양으로 쓰세요: 받은 오류를 그 자리에서 종류(instanceof·판정 호출·code·name)로 확인한 맨 위 if에서만 return하고 마지막 문에서 다시 던지거나(`if (hasErrorCode("ENOENT")(error)) return; throw error;`), 첫 문에서 그 확인의 부정으로 다시 던지세요(`if (!hasErrorCode("ENOENT")(error)) throw error;`).',
      dropped:
        '거절 처리기가 받은 오류를 보지 않고(받지 않거나, 읽지 않거나, 로그로만 남기거나, 다시 던지지 않으면서 조건으로만 묻고) 정상으로 끝납니다. 빈 처리기·호출 하나·값으로 바꾸기 모두 그 작업의 어떤 실패도 통과나 그 값으로 바뀌어 시험이 실패를 보지 못합니다. 결과를 기다려 단언하거나, 기대한 한 종류만 받은 오류에서 확인해 넘기고 나머지는 다시 던지세요(`if (hasErrorCode("ENOENT")(error)) return; throw error;`). 나중에 기다릴 Promise가 그 전에 거절될 수 있으면 awaitedLater(@babojubot/process/test-cleanup)로 감싸 두고 그 Promise를 기다립니다.',
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      CallExpression(node) {
        const method = methodOf(node);
        const handler = handlerFunction(
          method === "catch"
            ? node.arguments[0]
            : method === "then"
              ? node.arguments[1]
              : undefined,
          sourceCode
        );
        const verdict = handler && handlerVerdict(handler, sourceCode);
        if (verdict === "unknown")
          return context.report({ node, messageId: "oneBranch" });
        if (verdict !== "ignored") return;
        const promise = node.callee.object;
        if (promise.type === "Identifier" && returnedAsIs(promise, sourceCode))
          return;
        context.report({ node, messageId: "dropped" });
      },
      CatchClause(node) {
        const verdict = handlerVerdict(node, sourceCode);
        if (verdict)
          context.report({
            node,
            messageId: verdict === "unknown" ? "oneBranch" : "dropped",
          });
      },
    };
  },
};

const cleanupFile = "packages/process/src/test-cleanup";
/**
 * 루트가 식별자·`this`가 아니거나(호출 결과 등) 계산된 이름이 끼면 따라갈 수 없어 undefined다.
 * 같은 객체를 다른 이름으로 부르면 다른 경로다.
 */
function objectPath(member) {
  const names = [];
  let node = member;
  while (node.type === "MemberExpression") {
    const name = memberName(node);
    if (name === undefined) return undefined;
    names.unshift(name);
    node = node.object;
  }
  if (node.type === "Identifier") return [node.name, ...names].join(".");
  if (node.type === "ThisExpression") return ["this", ...names].join(".");
  return undefined;
}

function walkAll(node, found) {
  if (!node || typeof node.type !== "string") return;
  found(node);
  for (const key of Object.keys(node)) {
    if (key === "parent") continue;
    const value = node[key];
    if (Array.isArray(value)) value.forEach((item) => walkAll(item, found));
    else if (value && typeof value.type === "string") walkAll(value, found);
  }
}

function alwaysThrows(handler) {
  const body = handler?.body;
  if (body?.type !== "BlockStatement") return false;
  if (body.body.at(-1)?.type !== "ThrowStatement") return false;
  let returns = false;
  walkBody(isFunction(handler) ? handler : body, (node) => {
    if (node.type === "ReturnStatement") returns = true;
  });
  return !returns;
}

const passThrough = new Set([
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "ChainExpression",
]);
const promiseCombinators = new Set(["all", "allSettled", "race", "any"]);
/** 이 저장소의 다른 파일(따라갈 수 없지만 같은 기준으로 리뷰된 시험 도움). 내장·외부 패키지는 결과를 받는지 알 수 없다. */
const repoModule = /^(\.{1,2}\/|@babojubot\/)/;
const functionTypes = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

/** 반복의 몸은 한 번도 돌지 않을 수 있어 분기다. 안에서 밖으로 `{ node, branch }`를 돌려준다. */
function branchesOf(node, caught = undefined) {
  const edges = [];
  let child = node;
  for (let parent = child.parent; parent; parent = child.parent) {
    if (functionTypes.has(parent.type)) break;
    // 시한으로 끝날 수 있는 조합을 기다린 try: 거절이 나지 않은 길이다. 거절은 catch로 간다(그 catch의 갈래와 짝).
    if (parent === caught && parent.block === child)
      edges.push({ node: parent.handler, branch: "not-thrown" });
    if (
      (parent.type === "IfStatement" ||
        parent.type === "ConditionalExpression") &&
      parent.test !== child
    )
      edges.push({
        node: parent,
        branch: parent.consequent === child ? "then" : "else",
      });
    else if (parent.type === "LogicalExpression" && parent.right === child)
      edges.push({ node: parent, branch: "right" });
    else if (parent.type === "SwitchCase" && parent.test !== child)
      edges.push({ node: parent, branch: "case" });
    else if (
      [
        "ForStatement",
        "ForInStatement",
        "ForOfStatement",
        "WhileStatement",
      ].includes(parent.type) &&
      (parent.body === child ||
        (parent.type === "ForStatement" && parent.update === child))
    )
      edges.push({ node: parent, branch: "loop" });
    else if (parent.type === "CatchClause" && parent.body === child)
      edges.push({ node: parent, branch: "catch" });
    child = parent;
  }
  return edges;
}

/** 이 저장소의 다른 파일에서 가져온 함수에 넘긴 값은 따라갈 수 없어 기다린 것으로 센다. */
function waiting(sourceCode, unreachable = new WeakSet()) {
  const enclosingFunction = (node) => {
    for (let at = node.parent; at; at = at.parent)
      if (functionTypes.has(at.type) || at.type === "FunctionDeclaration")
        return at;
    return undefined;
  };
  /** 내보낸·돌려준 함수와 넘긴 이름 없는 콜백은 받은 쪽이 부르는지 따라갈 수 없어 실행되는 것으로 센다. */
  const returnOf = (identifier) => {
    let value = identifier;
    if (
      value.parent?.type === "Property" &&
      value.parent.value === value &&
      value.parent.parent?.type === "ObjectExpression"
    )
      value = value.parent.parent;
    const parent = value.parent;
    if (parent?.type === "ReturnStatement" && parent.argument === value)
      return parent;
    if (parent?.type === "ArrowFunctionExpression" && parent.body === value)
      return value;
    return undefined;
  };
  const pathsTo = (
    node,
    boundary,
    entered = new Set(),
    caught = undefined,
    propagate = false
  ) => {
    const inner = [...branchesOf(node, caught)].reverse();
    const fn = enclosingFunction(node);
    if (!fn || fn === boundary) return [inner];
    if (entered.has(fn)) return [];
    const next = new Set([...entered, fn]);
    const calledAt = (call) => {
      if (!propagate) return pathsTo(call, boundary, next);
      const found = waitOf(call, new Set(), true, boundary, next);
      if (!found) return [];
      // 넘긴 함수 안에서 한 분기에서만 기다렸으면 어떤 분기로도 덮이지 않는 갈래를 붙인다.
      return found.conditional
        ? found.paths.map((path) => [
            ...path,
            { node: call, branch: "conditional" },
          ])
        : found.paths;
    };
    const variable = functionVariable(sourceCode, fn);
    let outer;
    if (!variable) {
      const parent = fn.parent;
      outer =
        propagate &&
        parent?.type === "CallExpression" &&
        (parent.callee === fn ||
          (parent.arguments.includes(fn) &&
            ["then", "catch", "finally"].includes(memberName(parent.callee))))
          ? calledAt(parent)
          : pathsTo(fn, boundary, next);
    } else {
      const declaration =
        fn.type === "FunctionDeclaration" ? fn : fn.parent.parent;
      outer =
        declaration.parent?.type === "ExportNamedDeclaration"
          ? [[]]
          : variable.references.flatMap((reference) => {
              const parent = reference.identifier.parent;
              // 내보내면 다른 파일이 부른다.
              if (
                parent?.type === "ExportSpecifier" ||
                parent?.type === "ExportDefaultDeclaration"
              )
                return [[]];
              // 돌려주면(반환값, 반환하는 객체 식의 속성 값) 내보내기처럼 받은 쪽이 부른다. 그 반환까지의 길에 잇는다.
              const returned = returnOf(reference.identifier);
              if (returned) return pathsTo(returned, boundary, next);
              if (
                !(
                  (parent?.type === "CallExpression" ||
                    (!propagate && parent?.type === "NewExpression")) &&
                  parent.callee === reference.identifier
                ) ||
                unreachable.has(parent)
              )
                return [];
              // 자기 안에서만 부르는 재귀는 실행되지 않는다.
              for (
                let at = enclosingFunction(reference.identifier);
                at;
                at = enclosingFunction(at)
              )
                if (at === fn) return [];
              return calledAt(parent);
            });
    }
    return outer.map((path) => [...path, ...inner]);
  };
  const onlyRejects = (node, seen = new Set()) => {
    if (node?.type === "Identifier") {
      const variable = bindingOf(sourceCode, node);
      const def = variable?.defs[0];
      if (
        !variable ||
        seen.has(variable) ||
        def?.type !== "Variable" ||
        def.parent.kind !== "const" ||
        def.node.id !== def.name
      )
        return false;
      return onlyRejects(def.node.init, new Set([...seen, variable]));
    }
    if (
      node?.type !== "NewExpression" ||
      !comesFrom(sourceCode, node.callee, "global:Promise")
    )
      return false;
    const executor = node.arguments[0];
    if (!executor || !functionTypes.has(executor.type)) return false;
    const resolve = executor.params[0];
    if (!resolve) return true;
    if (resolve.type !== "Identifier") return false;
    return (
      sourceCode
        .getDeclaredVariables(executor)
        .find((variable) => variable.name === resolve.name)?.references
        .length === 0
    );
  };
  const functionOf = (variable) => {
    const def = variable.defs[0];
    if (def?.type === "FunctionName") return def.node;
    if (
      def?.type === "Variable" &&
      def.parent.kind === "const" &&
      def.node.id.type === "Identifier" &&
      ["ArrowFunctionExpression", "FunctionExpression"].includes(
        def.node.init?.type
      )
    )
      return def.node.init;
    return undefined;
  };

  /** 받는 자리는 위치까지 맞아야 한다. 가져온 시험 도움은 첫 인자다(저장소의 기다림 도움 `within`·`settled`는 Promise를 첫 인자로 받는다). */
  const callPasses = (call, index, isArray, seen, element, mustPropagate) => {
    const callee = call.callee;
    const never = { kind: "never", propagate: false };
    // 저장소 도움은 그 함수 자체여야 한다(호출 결과 `()`는 무엇인지 모른다).
    if (
      comesFrom(
        sourceCode,
        callee,
        ...[...promiseCombinators].map((name) => `global:Promise.${name}`)
      )
    ) {
      if (index !== 0 || !isArray) return never;
      // race·any는 먼저 끝나는 쪽에서 끝나므로, 다른 값이 먼저 이행할 수 있으면 표시한 Promise의 거절은 기다리지 않고 지나간다.
      // 다른 값이 모두 거절만 하면(시한, 공용 within의 모양) 시한의 거절로 끝날 때 표시한 Promise를 보지 않았으므로, 그 거절이 시험 실패로 전파되는 자리에서만 센다.
      // 거절만 하는 값(시한) 자신은 조합을 끝내려고만 있으므로, 다른 값이 먼저 끝나 그 뒤의 거절을 보지 않아도 넘긴 것이다.
      if (
        comesFrom(
          sourceCode,
          callee,
          "global:Promise.race",
          "global:Promise.any"
        )
      )
        return onlyRejects(element) ||
          call.arguments[0].elements.every(
            (other) => other === element || onlyRejects(other)
          )
          ? { kind: "always", propagate: true }
          : never;
      // allSettled는 거절을 결과로 바꾼다. 앞에서 거절의 전파가 필요해졌으면 그 거절을 받아 넘기는 자리다.
      if (
        mustPropagate &&
        comesFrom(sourceCode, callee, "global:Promise.allSettled")
      )
        return never;
      return { kind: "always", propagate: false };
    }
    if (isExpect(sourceCode, callee)) {
      const assertion = memberName(call.parent);
      if (
        isArray ||
        index !== 0 ||
        !["rejects", "resolves"].includes(assertion) ||
        call.parent.object !== call
      )
        return never;
      // rejects는 거절을 성공으로 받는다.
      return mustPropagate && assertion === "rejects"
        ? never
        : { kind: "always", propagate: false };
    }
    // 가져온 도움이 돌려준 객체의 메서드는 출처로 구현을 알 수 없어, 다른 저장소 파일에 몸과 함께 선언했고 첫 인자를 Promise 타입으로
    // 받으면 기다린 것으로 센다.
    if (
      !isArray &&
      index === 0 &&
      callee.type === "MemberExpression" &&
      promiseParameter(call, index)
    )
      return { kind: "always", propagate: true };
    // 첫 매개변수를 Promise의 배열로 선언한 저장소 도움(함께 기다리는 allOwned 등)은 첫 인자인 배열 식의 값을 기다린 것으로 센다.
    if (isArray && index === 0 && promiseArrayParameter(call, index))
      return { kind: "always", propagate: true };
    const origin = originOf(sourceCode.getScope(callee), callee);
    // 가져온 저장소 도움(시한 도움 within 등)은 따라갈 수 없어 기다림으로 보되, 그 안이 시한으로 끝내는 race일 수 있으므로 결과의
    // 거절이 전파되는 자리에서만 센다.
    if (origin)
      return !isArray &&
        index === 0 &&
        repoModule.test(origin.module ?? "") &&
        !origin.path.some((name) => name.endsWith("()"))
        ? { kind: "always", propagate: true }
        : never;
    if (isArray || callee.type !== "Identifier") return never;
    const variable = bindingOf(sourceCode, callee);
    if (!variable) return never;
    const fn = functionOf(variable);
    const param = fn?.params[index];
    if (!fn || seen.has(fn) || param?.type !== "Identifier") return never;
    const parameter = sourceCode
      .getDeclaredVariables(fn)
      .find((each) => each.name === param.name);
    return classifyWaits(
      parameter.references
        .filter((reference) => reference.isRead())
        .map((reference) => reference.identifier),
      new Set([...seen, fn]),
      mustPropagate,
      fn
    );
  };
  const caughtBy = (node) => {
    let child = node;
    for (let parent = child.parent; parent; parent = child.parent) {
      if (functionTypes.has(parent.type)) return undefined;
      if (
        parent.type === "TryStatement" &&
        parent.block === child &&
        parent.handler
      )
        return parent;
      child = parent;
    }
    return undefined;
  };
  const waitOf = (
    node,
    seen = new Set(),
    mustPropagate = false,
    boundary = undefined,
    entered = new Set()
  ) => {
    let child = node;
    // 아직 그 Promise 자신인가(호출 결과로 바뀌기 전). 자신의 속성은 then·catch·finally 호출만 결과를 받는다.
    let original = true;
    let conditional = false;
    // 배열은 그것을 받는 호출(Promise.all 등)을 거쳐야 기다림에 닿는다.
    let inArray = false;
    let element;
    for (let parent = child.parent; parent; parent = child.parent) {
      if (
        parent.type === "AwaitExpression" ||
        parent.type === "ReturnStatement" ||
        (parent.type === "ArrowFunctionExpression" && parent.body === child)
      ) {
        if (inArray) return undefined;
        // 시한으로 끝날 수 있는 조합의 거절을 try/catch로 받으면, 그 기다림은 거절이 나지 않은 길만 덮는다. 거절이 catch로 간
        // 길은 catch 안에서 표시한 Promise를 따로 기다려야 덮인다.
        // catch가 모든 길에서 다시 던지면 거절은 그대로 전파된다.
        const catching =
          mustPropagate && parent.type === "AwaitExpression"
            ? caughtBy(parent)
            : undefined;
        const caught = alwaysThrows(catching?.handler) ? undefined : catching;
        // 실행되지 않는 기다림은 기다림이 아니다: 도달할 수 없는 코드(조기 return 뒤 등), 아무도 부르지 않는 함수 안.
        // try/catch가 받지 않은 거절은 그 함수의 결과로 나가므로, 거절이 전파되어야 하면 부르는 자리에서도 전파되어야 한다.
        if (unreachable.has(parent)) return undefined;
        const paths = pathsTo(
          node,
          boundary,
          entered,
          caught,
          mustPropagate && !caught
        );
        if (paths.length === 0) return undefined;
        return { paths, conditional, mustPropagate };
      }
      if (parent.type === "ArrayExpression") {
        inArray = true;
        element = child;
        child = parent;
        continue;
      }
      // 돌려주는 객체 식의 속성 값은 돌려준 것이다(받은 쪽이 기다린다). 돌려주지 않은 객체(담아 두기, 기다리기)는 기다림이 아니다.
      if (
        !inArray &&
        parent.type === "Property" &&
        parent.value === child &&
        parent.parent.type === "ObjectExpression" &&
        returnOf(child)
      ) {
        child = parent.parent;
        continue;
      }
      // 대입 식의 값은 대입한 값이다(`stopped ??= stopOnce()`, `return (current = p)`).
      if (
        passThrough.has(parent.type) ||
        (parent.type === "ConditionalExpression" && parent.test !== child) ||
        parent.type === "LogicalExpression" ||
        (parent.type === "AssignmentExpression" && parent.right === child)
      ) {
        child = parent;
        continue;
      }
      if (parent.type === "MemberExpression" && parent.object === child) {
        if (inArray) return undefined;
        const settles =
          ["then", "catch", "finally"].includes(memberName(parent)) &&
          parent.parent.type === "CallExpression" &&
          parent.parent.callee === parent;
        if (original && !settles) return undefined;
        // 시한으로 끝날 수 있는 조합의 거절을 처리기로 받으면(catch, then의 둘째 인자) 표시한 Promise를 보지 않고 지나간다.
        // 그 처리기가 모든 길에서 다시 던지면 거절은 그대로 전파된다.
        if (
          mustPropagate &&
          settles &&
          (memberName(parent) === "catch" ||
            (memberName(parent) === "then" &&
              parent.parent.arguments.length > 1)) &&
          !alwaysThrows(
            parent.parent.arguments[memberName(parent) === "catch" ? 0 : 1]
          )
        )
          return undefined;
        child = parent;
        continue;
      }
      if (parent.type === "CallExpression" && parent.callee === child) {
        original = false;
        child = parent;
        continue;
      }
      if (
        parent.type === "CallExpression" &&
        parent.arguments.includes(child)
      ) {
        const passed = callPasses(
          parent,
          parent.arguments.indexOf(child),
          child.type === "ArrayExpression",
          seen,
          element,
          mustPropagate
        );
        if (passed.kind === "never") return undefined;
        if (passed.kind === "branch") conditional = true;
        if (passed.propagate) mustPropagate = true;
        inArray = false;
        original = false;
        child = parent;
        continue;
      }
      return undefined;
    }
    return undefined;
  };
  /** propagate는 센 기다림 중 결과의 거절이 전파되어야 하는 것(시한으로 끝날 수 있는 조합을 거친 것)이 있는지다. */
  const classifyWaits = (
    nodes,
    seen = new Set(),
    mustPropagate = false,
    boundary = undefined
  ) => {
    const waits = nodes.flatMap((node) => {
      const found = waitOf(node, seen, mustPropagate, boundary);
      return found ? [found] : [];
    });
    if (waits.length === 0) return { kind: "never", propagate: false };
    // 넘긴 함수 안에서 한 분기에서만 기다린 자리는 모든 길을 덮지 못한다. 분기는 바깥부터 본다.
    const paths = waits.filter((w) => !w.conditional).flatMap((w) => w.paths);
    return {
      kind: covers(paths) ? "always" : "branch",
      propagate: waits.some((w) => w.mustPropagate),
    };
  };
  const classify = (nodes) => classifyWaits(nodes).kind;
  const takes = (call, index, isArray, element) =>
    callPasses(call, index, isArray, new Set(), element, false).kind !==
      "never" ||
    (!isArray && promiseParameter(call, index));
  /** 다른 저장소 파일에 몸과 함께 선언한 도움이면 그 `index`번 매개변수의 형(이 호출로 풀린 것)과 그 형을 읽는 길. */
  const helperParameter = (call, index) => {
    const services = sourceCode.parserServices;
    if (!services?.program) return undefined;
    const checker = services.program.getTypeChecker();
    const node = services.esTreeNodeToTSNodeMap.get(call);
    const signature = checker.getResolvedSignature(node);
    const declaration = signature?.getDeclaration();
    const declared = declaration?.getSourceFile().fileName;
    if (
      !declared ||
      declared.split(/[\\/]/).includes("node_modules") ||
      declared === node.getSourceFile().fileName ||
      !("body" in declaration) ||
      !declaration.body
    )
      return undefined;
    const parameter = signature.getParameters()[index];
    return parameter === undefined
      ? undefined
      : {
          checker,
          node,
          type: checker.getTypeOfSymbolAtLocation(parameter, node),
        };
  };
  /** 다른 저장소 파일의 구현이 받은 Promise를 담아 두기만 하는 것과 이 규칙이 걸리지 않는 파일의 구현도 기다린 것으로 센다. */
  const promiseParameter = (call, index) => {
    const found = helperParameter(call, index);
    return (
      found !== undefined && thenable(found.checker, found.type, found.node)
    );
  };
  /** 매개변수가 Promise의 배열(`readonly Promise<T>[]` 등)로 선언된 도움인가. */
  const promiseArrayParameter = (call, index) => {
    const found = helperParameter(call, index);
    if (found === undefined || !found.checker.isArrayType(found.type))
      return false;
    const [element] = found.checker.getTypeArguments(found.type);
    return (
      element !== undefined && thenable(found.checker, element, found.node)
    );
  };
  const covers = (paths) => {
    if (paths.some((path) => path.length === 0)) return true;
    const rest = (node, branch) =>
      paths
        .filter((path) => path[0].node === node && path[0].branch === branch)
        .map((path) => path.slice(1));
    const firsts = new Set(paths.map((path) => path[0].node));
    for (const node of firsts)
      if (
        (node.type === "IfStatement" ||
          node.type === "ConditionalExpression") &&
        covers(rest(node, "then")) &&
        covers(rest(node, "else"))
      )
        return true;
    // 시한으로 끝날 수 있는 조합을 try에서 기다렸으면, 거절이 나지 않은 길과 catch 길이 모두 덮여야 한다.
    for (const node of firsts)
      if (
        node.type === "CatchClause" &&
        covers(rest(node, "not-thrown")) &&
        covers(rest(node, "catch"))
      )
        return true;
    // default가 있는 switch는 내용이 있는 모든 case가 덮이면 된다(내용 없는 case는 다음 case로 이어진다).
    const switches = new Set(
      [...firsts]
        .filter((node) => node.type === "SwitchCase")
        .map((node) => node.parent)
    );
    for (const statement of switches)
      if (
        statement.cases.some((each) => each.test === null) &&
        statement.cases.every(
          (each) => each.consequent.length === 0 || covers(rest(each, "case"))
        )
      )
        return true;
    return false;
  };
  return { classify, takes };
}

function awaitedLaterOrigin(context, node) {
  const origin = originOf(context.sourceCode.getScope(node), node);
  return (
    origin?.module !== undefined &&
    targetOf(context.filename, origin.module)?.file === cleanupFile &&
    origin.path.length === 1 &&
    origin.path[0] === "awaitedLater"
  );
}

function thenable(checker, type, at) {
  return (type.isUnion() ? type.types : [type]).some((each) => {
    const then = each.getProperty("then");
    return (
      then !== undefined &&
      checker.getTypeOfSymbolAtLocation(then, at).getCallSignatures().length > 0
    );
  });
}

function owningFunction(node) {
  for (let parent = node.parent; parent; parent = parent.parent)
    if (
      isFunction(parent) ||
      parent.type === "FunctionDeclaration" ||
      parent.type === "Program"
    )
      return parent;
  return undefined;
}

function waitsIn(fn) {
  const waits = [];
  walkBody(fn, (node) => {
    if (
      node.type === "AwaitExpression" ||
      (node.type === "ForOfStatement" && node.await)
    )
      waits.push(node);
  });
  return waits;
}

function handsOver(read, takes) {
  let child = read;
  let parent = child.parent;
  let element;
  while (passThrough.has(parent.type) || parent.type === "ArrayExpression") {
    if (parent.type === "ArrayExpression" && element === undefined)
      element = child;
    child = parent;
    parent = child.parent;
  }
  const inArray = element !== undefined;
  if (parent.type === "CallExpression" && parent.arguments.includes(child))
    return takes(parent, parent.arguments.indexOf(child), inArray, element);
  if (inArray) return false;
  switch (parent.type) {
    case "AwaitExpression":
    case "ReturnStatement":
    case "YieldExpression":
      return true;
    case "ArrowFunctionExpression":
      return parent.body === child;
    case "MemberExpression":
      return (
        parent.object === child &&
        ["then", "catch", "finally"].includes(memberName(parent) ?? "")
      );
    case "Property":
      return parent.value === child && returnedObject(parent.parent);
    default:
      return false;
  }
}

/** 돌려준 객체에 넣은 Promise는 부른 쪽에 넘긴 것이고, 부른 쪽이 받은 이름을 다시 본다. */
function returnedObject(object) {
  let child = object;
  let parent = child.parent;
  while (
    passThrough.has(parent.type) ||
    (parent.type === "Property" && parent.value === child) ||
    (parent.type === "ObjectExpression" && child.type === "Property")
  ) {
    child = parent;
    parent = child.parent;
  }
  return (
    parent.type === "ReturnStatement" ||
    (parent.type === "ArrowFunctionExpression" && parent.body === child)
  );
}

/** 자기 생성자를 둔 하위 클래스는 실행기를 어떻게 부르는지 모르므로 넣지 않는다. */
function promiseConstructor(sourceCode, callee) {
  if (comesFrom(sourceCode, callee, "global:Promise")) return true;
  if (callee.type !== "Identifier") return false;
  const node = bindingOf(sourceCode, callee)?.defs[0]?.node;
  const declared =
    node?.type === "VariableDeclarator"
      ? (unwrapped(node.init) ?? node.init)
      : node;
  return (
    (declared?.type === "ClassDeclaration" ||
      declared?.type === "ClassExpression") &&
    declared.superClass !== null &&
    comesFrom(sourceCode, declared.superClass, "global:Promise") &&
    !declared.body.body.some(
      (member) =>
        member.type === "MethodDefinition" && member.kind === "constructor"
    )
  );
}

/** 실행기가 만드는 동안 동기로 던지는 거절은 판정하지 않는다. */
function neverRejects(init, sourceCode, settlesPlainly) {
  const value = unwrapped(init) ?? init;
  if (
    value?.type === "CallExpression" &&
    value.arguments.length === 0 &&
    comesFrom(sourceCode, value.callee, "global:Promise.resolve")
  )
    return true;
  if (
    value?.type !== "NewExpression" ||
    !promiseConstructor(sourceCode, value.callee)
  )
    return false;
  const [executor] = value.arguments;
  if (!isFunction(executor) || executor.params.length > 1) return false;
  // function 실행기는 arguments로 reject에 닿는다.
  if (
    executor.type !== "ArrowFunctionExpression" &&
    sourceCode.getScope(executor).set.get("arguments")?.references.length
  )
    return false;
  const [resolve] = executor.params;
  if (!resolve) return true;
  if (resolve.type !== "Identifier") return false;
  return sourceCode
    .getDeclaredVariables(executor)
    .find((variable) => variable.defs.some((def) => def.name === resolve))
    .references.every(
      (reference) => reference.isRead() && settlesPlainly(reference.identifier)
    );
}

/** 객체 속성에 담은 Promise는 따라가지 않는다. */
const noUnmarkedLaterAwait = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "require a promise made before another wait to be marked with awaitedLater",
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      unmarked:
        "`{{name}}`의 Promise를 만든 뒤 넘기기 전에 다른 것을 먼저 기다리거나, 나중에 도는 함수(정리 단계 등)만 그것을 기다립니다. 그 사이에 거절되면 처리되지 않은 거절로 엉뚱한 곳에서 실패하고, 앞의 기다림이 실패하면 이 Promise는 아무도 보지 않고 버려집니다. 바로 기다리거나 Promise.all로 함께 기다리고, 뒤에서 기다려야 하면 awaitedLater(@babojubot/process/test-cleanup)로 감싸 담으세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const services = sourceCode.parserServices;
    if (!services?.program)
      throw new NeedsTypeInformation("tests/no-unmarked-later-await");
    const promiseLike = (node) =>
      thenable(
        services.program.getTypeChecker(),
        services.getTypeAtLocation(node),
        services.esTreeNodeToTSNodeMap.get(node)
      );
    const marked = (init) =>
      init?.type === "CallExpression" &&
      awaitedLaterOrigin(context, init.callee);
    const checker = services.program.getTypeChecker();
    /** thenable이 아님이 증명되지 않으면(any·unknown·타입 매개변수, 무엇이든 담는 `object`·속성 없는 객체 타입 `{}`) thenable일 수 있다고 본다. */
    const mayBeThenable = (type, at) =>
      (type.isUnion() ? type.types : [type]).some(
        (each) =>
          (each.flags &
            (ts.TypeFlags.Any |
              ts.TypeFlags.Unknown |
              ts.TypeFlags.TypeParameter |
              ts.TypeFlags.NonPrimitive)) !==
            0 ||
          ((each.flags & ts.TypeFlags.Object) !== 0 &&
            checker.getPropertiesOfType(each).length === 0 &&
            each.getCallSignatures().length === 0 &&
            each.getConstructSignatures().length === 0)
      ) || thenable(checker, type, at);
    /** 무엇을 넘길지 모르는 자리와 나머지 인수는 thenable을 넘겨 거절될 수 있다. */
    const settlesPlainly = (read) => {
      const { parent } = read;
      if (parent.type === "CallExpression" && parent.callee === read) {
        const [value, ...more] = parent.arguments;
        return (
          value === undefined ||
          (more.length === 0 &&
            value.type !== "SpreadElement" &&
            !mayBeThenable(
              services.getTypeAtLocation(value),
              services.esTreeNodeToTSNodeMap.get(value)
            ))
        );
      }
      const at = services.esTreeNodeToTSNodeMap.get(read);
      const expected = checker.getContextualType(at);
      const signatures = expected
        ? checker.getNonNullableType(expected).getCallSignatures()
        : [];
      return (
        signatures.length > 0 &&
        signatures.every((signature) => {
          const [first] = signature.getParameters();
          if (!first) return true;
          const declaration = first.valueDeclaration;
          return (
            !(
              declaration &&
              ts.isParameter(declaration) &&
              declaration.dotDotDotToken
            ) &&
            !mayBeThenable(checker.getTypeOfSymbolAtLocation(first, at), at)
          );
        })
      );
    };
    const { takes } = waiting(sourceCode);
    /** `node`가 도는 함수. Promise의 실행기는 만드는 그 자리에서 돌므로 그 실행기를 품은 함수다. */
    const runsIn = (node) => {
      let fn = owningFunction(node);
      while (
        fn?.parent?.type === "NewExpression" &&
        fn.parent.arguments[0] === fn &&
        promiseConstructor(sourceCode, fn.parent.callee)
      )
        fn = owningFunction(fn);
      return fn;
    };
    /**
     * 담는 식 자체(`holder`)를 그 자리에서 넘기면(`await (starting = start())`) 다른 기다림보다 먼저 넘겨받은 것이다.
     * `readOf`는 변수를 읽은 자리에서 그 Promise를 읽은 식을 고르고(`withResolvers`의 결과는 `g.promise`), `known`이면 타입을 다시 보지 않는다.
     */
    const check = ({
      variable,
      made,
      at,
      name,
      holder = undefined,
      readOf = (reference) => reference.identifier,
      known = false,
    }) => {
      if (
        marked(made) ||
        neverRejects(made, sourceCode, settlesPlainly) ||
        (!known && !promiseLike(at)) ||
        (holder && handsOver(holder, takes))
      )
        return;
      const fn = runsIn(made);
      /**
       * 결과를 받는 호출에 그 자리에서 넘긴 콜백이 그 Promise를 넘기면(`expect(() => p).rejects`) 그 호출이 받은 것이다: 읽기를
       * 그 콜백으로 올린다.
       */
      const lifted = (read) => {
        const inner = runsIn(read);
        const call = inner?.parent;
        return inner !== fn &&
          isFunction(inner) &&
          call?.type === "CallExpression" &&
          call.arguments.includes(inner) &&
          runsIn(inner) === fn &&
          handsOver(read, takes) &&
          handsOver(inner, takes)
          ? inner
          : read;
      };
      const reads = variable.references
        .filter(
          (reference) =>
            reference.isRead() && reference.identifier.range[0] >= made.range[1]
        )
        .map(readOf)
        .filter(Boolean)
        .map(lifted);
      const handOvers = reads.filter(
        (read) => runsIn(read) === fn && handsOver(read, takes)
      );
      const waits = waitsIn(fn);
      /** `side` 안에서 `at`보다 먼저 다른 것을 기다리는가(`at`을 품은 기다림은 `at`을 넘기는 기다림이다). */
      const waitedBefore = (side, at) =>
        waits.some(
          (wait) =>
            contains(side, wait) &&
            wait.range[0] < at.range[0] &&
            !contains(wait, at)
        );
      /**
       * 넘기는 읽기 `read`가 `top` 안에서 만든 자리부터의 모든 길에 있으면 넘긴 것으로 볼 자리. 만든 자리를 품은 곳에서 멈춘다.
       * 같은 반복의 몸·같은 분기 안에서 만들고 넘기면 그 안에서는 한 길이다.
       * if·조건식의 한쪽이면 다른 쪽도 다른 기다림보다 먼저 넘겨야 하고, 그때 그 if가 넘긴 자리다.
       */
      const handOverAt = (read, top) => {
        let at = read;
        let child = read;
        for (
          let parent = child.parent;
          parent && child !== top && !contains(parent, made);
          parent = child.parent
        ) {
          if (
            (parent.type === "IfStatement" ||
              parent.type === "ConditionalExpression") &&
            parent.test !== child
          ) {
            const other =
              parent.consequent === child
                ? parent.alternate
                : parent.consequent;
            const there = other
              ? handOvers
                  .filter((each) => contains(other, each))
                  .map((each) => handOverAt(each, other))
                  .filter(Boolean)
                  .sort((a, b) => a.range[0] - b.range[0])[0]
              : undefined;
            // 조건 안의 기다림은 두 쪽보다 먼저 돈다.
            if (
              !there ||
              waits.some((wait) => contains(parent.test, wait)) ||
              waitedBefore(child, at) ||
              waitedBefore(other, there)
            )
              return undefined;
            at = parent;
          } else if (oneBranch(parent, child)) return undefined;
          child = parent;
        }
        return at;
      };
      const firstHandOver = handOvers
        .map((read) => handOverAt(read, fn))
        .filter(Boolean)
        .sort((a, b) => a.range[0] - b.range[0])[0];
      // 같은 함수에서 넘기지 않고 안에 정의한 함수(정리 단계, 내보낸 함수)만 읽으면 그 함수가 돌 때까지 처리기가 없다.
      const onlyLater =
        !firstHandOver &&
        reads.some((read) => runsIn(read) !== fn && contains(fn, read));
      const end = firstHandOver?.range[0] ?? fn.range[1];
      const between =
        onlyLater ||
        waits.some(
          (wait) =>
            wait.range[0] >= made.range[1] &&
            wait.range[0] < end &&
            !(firstHandOver && contains(wait, firstHandOver))
        );
      if (between)
        context.report({ node: at, messageId: "unmarked", data: { name } });
    };
    const resolvers = (init) =>
      init?.type === "CallExpression" &&
      comesFrom(sourceCode, init.callee, "global:Promise.withResolvers");
    const promiseOf = (reference) => {
      const { parent } = reference.identifier;
      return parent.type === "MemberExpression" &&
        parent.object === reference.identifier &&
        memberName(parent) === "promise"
        ? parent
        : undefined;
    };
    return {
      VariableDeclarator(node) {
        if (!node.init) return;
        const declared = sourceCode.getDeclaredVariables(node);
        // withResolvers: reject를 쓰지 않고 resolve가 거절을 만들 수 없으면(`settlesPlainly`) 거절할 수 없는 gate다. 아니면 그
        // promise를 변수처럼 따라간다.
        if (resolvers(node.init)) {
          if (node.id.type === "Identifier") {
            const [variable] = declared;
            const rejects = variable.references.some((reference) => {
              if (!reference.isRead() || promiseOf(reference)) return false;
              const { parent } = reference.identifier;
              return !(
                parent.type === "MemberExpression" &&
                parent.object === reference.identifier &&
                memberName(parent) === "resolve" &&
                settlesPlainly(parent)
              );
            });
            if (rejects)
              check({
                variable,
                made: node.init,
                at: node.id,
                name: `${node.id.name}.promise`,
                readOf: promiseOf,
                known: true,
              });
            return;
          }
          if (node.id.type !== "ObjectPattern") return;
          const rejects = node.id.properties.some(
            (property) =>
              property.type === "RestElement" ||
              keyName(property) === "reject" ||
              (keyName(property) === "resolve" &&
                (property.value.type !== "Identifier" ||
                  declared
                    .find((each) =>
                      each.defs.some((def) => def.name === property.value)
                    )
                    .references.some(
                      (reference) =>
                        !reference.init &&
                        !(
                          reference.isRead() &&
                          settlesPlainly(reference.identifier)
                        )
                    )))
          );
          const promise = node.id.properties.find(
            (property) =>
              property.type === "Property" &&
              keyName(property) === "promise" &&
              property.value.type === "Identifier"
          );
          if (rejects && promise) {
            const variable = declared.find((each) =>
              each.defs.some((def) => def.name === promise.value)
            );
            check({
              variable,
              made: node.init,
              at: promise.value,
              name: promise.value.name,
              known: true,
            });
          }
          return;
        }
        for (const variable of declared) {
          const at = variable.defs[0].name;
          check({ variable, made: node.init, at, name: at.name });
        }
      },
      AssignmentExpression(node) {
        if (node.operator !== "=" || node.left.type !== "Identifier") return;
        const variable = bindingOf(sourceCode, node.left);
        if (variable)
          check({
            variable,
            made: node.right,
            at: node.left,
            name: node.left.name,
            holder: node,
          });
      },
      FunctionDeclaration: parameters,
      FunctionExpression: parameters,
      ArrowFunctionExpression: parameters,
    };
    /** 받은 Promise(매개변수)는 함수가 시작하는 자리에서 만든 것과 같은 검사를 받는다. */
    function parameters(fn) {
      for (const variable of sourceCode.getDeclaredVariables(fn)) {
        const param = variable.defs[0];
        if (param?.type !== "Parameter" || !fn.params.includes(param.name))
          continue;
        check({
          variable,
          made: param.name,
          at: param.name,
          name: param.name.name,
        });
      }
    }
  },
};

function oneBranch(parent, child) {
  return (
    (parent.type === "LogicalExpression" && parent.right === child) ||
    ([
      "WhileStatement",
      "DoWhileStatement",
      "ForStatement",
      "ForInStatement",
      "ForOfStatement",
    ].includes(parent.type) &&
      parent.body === child) ||
    (parent.type === "ForStatement" && parent.update === child) ||
    (parent.type === "SwitchCase" && parent.test !== child) ||
    parent.type === "CatchClause"
  );
}

/**
 * 속성은 루트 이름으로 맞추므로 같은 이름으로 넘겨받은 다른 객체(다른 함수의 매개변수 `child`)를 같은 경로로 보고,
 * 가져온 저장소 도움에 넘긴 값은 기다린 것으로 센다.
 */
const noUnawaitedLater = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "require a promise marked with awaitedLater to be stored and awaited later in the same file",
    },
    schema: [],
    messages: {
      notStored:
        "awaitedLater의 결과를 const 변수나 객체 속성에 바로 담지 않습니다. 이 함수는 빈 처리기를 붙여 거절을 감추므로, 담아 둔 Promise를 뒤에서 기다려야 그 실패가 시험에 닿습니다. 바로 기다릴 Promise면 awaitedLater 없이 await하세요.",
      notAwaited:
        "awaitedLater로 표시한 Promise를 이 파일에서 기다리지 않습니다. 빈 처리기가 그 거절을 감춰 실패해도 시험이 통과합니다. 뒤에서 await하거나(Promise.all·expect(…).rejects·받은 인자를 기다리는 함수 포함) 돌려주세요. 무관한 호출의 인자로 넣고 그 호출을 기다리는 것(await Boolean(x))은 기다림이 아닙니다. 기다릴 필요가 없으면 awaitedLater를 쓰지 말고 결과를 단언하세요.",
      awaitedInBranch:
        "awaitedLater로 표시한 Promise를 한 분기(if·조건식의 한쪽, &&·||의 오른쪽, 반복의 몸, catch, 한 분기에서만 부르는 함수 안, 시한으로 끝날 수 있는 조합을 기다린 try의 거절이 나지 않은 길)에서만 기다립니다. 다른 길로 가면 기다리지 않아 빈 처리기가 그 거절을 감춥니다. 분기 앞에서 기다리거나 모든 분기에서 기다리세요(try의 catch에서도).",
      notCalled:
        "awaitedLater를 부르지 않고 값으로 넘기거나 다시 내보냅니다. 표시한 Promise를 기다리는지 따라갈 수 없습니다. 그 자리에서 불러 결과를 담고 기다리세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    /** 도달할 수 없는 코드의 기다림 자리(await·return). 화살표 함수의 식 몸은 그 함수가 실행되는지로 본다. */
    const unreachable = new WeakSet();
    /** 지금 지나는 코드 경로들의 현재 조각(no-unreachable과 같은 방식). */
    const segmentStack = [];
    const reachableNow = () =>
      [...(segmentStack.at(-1) ?? [])].some((segment) => segment.reachable);
    const markIfUnreachable = (node) => {
      if (segmentStack.length > 0 && !reachableNow()) unreachable.add(node);
    };
    const { classify } = waiting(sourceCode, unreachable);
    /** 파일을 다 지난 뒤(뒤쪽 기다림과 도달성까지 모은 뒤) 판정할 일. */
    const pending = [];
    const fromCleanup = (source) =>
      targetOf(context.filename, source)?.file === cleanupFile;
    const isLaterOrigin = (node) => awaitedLaterOrigin(context, node);
    const isAwaitedLater = (identifier) => isLaterOrigin(identifier);
    const namespaceMember = (member) => isLaterOrigin(member);
    const reportWaiting = (call, reads) => {
      const found = classify(reads);
      if (found === "never")
        context.report({ node: call, messageId: "notAwaited" });
      else if (found === "branch")
        context.report({ node: call, messageId: "awaitedInBranch" });
    };
    const checkCall = (call) => {
      const parent = call.parent;
      if (
        parent.type === "VariableDeclarator" &&
        parent.init === call &&
        parent.id.type === "Identifier" &&
        parent.parent.kind === "const"
      ) {
        const [variable] = sourceCode.getDeclaredVariables(parent);
        return reportWaiting(
          call,
          variable.references
            .filter((reference) => reference.isRead())
            .map((reference) => reference.identifier)
        );
      }
      if (
        parent.type === "AssignmentExpression" &&
        parent.right === call &&
        parent.operator === "=" &&
        parent.left.type === "MemberExpression"
      ) {
        const path = objectPath(parent.left);
        const reads = [];
        if (path !== undefined)
          walkAll(sourceCode.ast, (node) => {
            if (
              node !== parent.left &&
              node.type === "MemberExpression" &&
              objectPath(node) === path
            )
              reads.push(node);
          });
        return reportWaiting(call, reads);
      }
      context.report({ node: call, messageId: "notStored" });
    };
    const visit = (reference) => {
      const parent = reference.parent;
      if (parent.type === "CallExpression" && parent.callee === reference) {
        pending.push(parent);
        return undefined;
      }
      if (
        parent.type === "VariableDeclarator" &&
        parent.init === reference &&
        parent.parent.kind === "const"
      )
        return;
      context.report({ node: reference, messageId: "notCalled" });
    };
    return {
      onCodePathStart() {
        segmentStack.push(new Set());
      },
      onCodePathEnd() {
        segmentStack.pop();
      },
      onCodePathSegmentStart(segment) {
        segmentStack.at(-1)?.add(segment);
      },
      onCodePathSegmentEnd(segment) {
        segmentStack.at(-1)?.delete(segment);
      },
      onUnreachableCodePathSegmentStart(segment) {
        segmentStack.at(-1)?.add(segment);
      },
      onUnreachableCodePathSegmentEnd(segment) {
        segmentStack.at(-1)?.delete(segment);
      },
      AwaitExpression: markIfUnreachable,
      ReturnStatement: markIfUnreachable,
      // 도달할 수 없는 호출은 그 함수 안의 기다림을 실행하지 않는다.
      CallExpression: markIfUnreachable,
      NewExpression: markIfUnreachable,
      "Program:exit"() {
        for (const call of pending) checkCall(call);
      },
      Identifier(node) {
        const parent = node.parent;
        if (
          (parent.type === "MemberExpression" &&
            parent.property === node &&
            !parent.computed) ||
          parent.type === "ImportSpecifier" ||
          parent.type === "ImportDefaultSpecifier" ||
          parent.type === "ImportNamespaceSpecifier" ||
          (parent.type === "VariableDeclarator" && parent.id === node) ||
          (parent.type === "Property" &&
            parent.key === node &&
            !parent.computed) ||
          bindingOf(sourceCode, node)?.defs.some((def) => def.name === node)
        )
          return;
        if (isAwaitedLater(node)) visit(node);
      },
      MemberExpression(node) {
        if (namespaceMember(node)) visit(node);
      },
      ExportNamedDeclaration(node) {
        if (!node.source || !fromCleanup(node.source.value)) return;
        for (const specifier of node.specifiers)
          if (
            (specifier.local.name ?? specifier.local.value) === "awaitedLater"
          )
            context.report({ node: specifier, messageId: "notCalled" });
      },
      ExportAllDeclaration(node) {
        if (fromCleanup(node.source.value))
          context.report({ node, messageId: "notCalled" });
      },
    };
  },
};

const isVi = (origin, name) =>
  origin?.module === "vitest" &&
  origin.path.length === 2 &&
  origin.path[0] === "vi" &&
  origin.path[1] === name;

function unwrapped(node) {
  let at = node;
  while (
    at &&
    (at.type === "TSAsExpression" ||
      at.type === "TSSatisfiesExpression" ||
      at.type === "TSNonNullExpression" ||
      at.type === "AwaitExpression")
  )
    at = at.type === "AwaitExpression" ? at.argument : at.expression;
  return at;
}

/** 바꿀 수 없는 원시 타입(그 리터럴과 enum 값 포함)의 플래그. */
const unchangeablePrimitives =
  ts.TypeFlags.StringLike |
  ts.TypeFlags.NumberLike |
  ts.TypeFlags.BigIntLike |
  ts.TypeFlags.BooleanLike |
  ts.TypeFlags.ESSymbolLike |
  ts.TypeFlags.Undefined |
  ts.TypeFlags.Null |
  ts.TypeFlags.Void |
  ts.TypeFlags.Never;

function insideConstAssertion(declaration) {
  for (let at = declaration.parent; at; at = at.parent) {
    if (
      (ts.isAsExpression(at) || ts.isTypeAssertionExpression(at)) &&
      ts.isConstTypeReference(at.type)
    )
      return true;
    if (
      !ts.isObjectLiteralExpression(at) &&
      !ts.isArrayLiteralExpression(at) &&
      !ts.isPropertyAssignment(at) &&
      !ts.isParenthesizedExpression(at) &&
      !ts.isSatisfiesExpression(at)
    )
      return false;
  }
  return false;
}

function readonlyProperty(property) {
  const declarations = property.getDeclarations() ?? [];
  if (declarations.length === 0) return false;
  const setter = declarations.some(ts.isSetAccessorDeclaration);
  return declarations.every(
    (declaration) =>
      (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Readonly) !==
        0 ||
      (ts.isGetAccessorDeclaration(declaration) && !setter) ||
      insideConstAssertion(declaration)
  );
}

/**
 * 쓸 수 있는 원본을 읽기 전용 타입으로 담은 별칭, 쓸 수 있는 상태를 읽는 getter, 부를 때 바뀌는 상태를 읽는 함수도
 * 바뀔 수 없다고 판정한다.
 */
function unchangeableType(program, type, visiting = new Set()) {
  const checker = program.getTypeChecker();
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
  if (type.flags & unchangeablePrimitives) return true;
  if (type.isUnion() || type.isIntersection())
    return type.types.every((part) =>
      unchangeableType(program, part, visiting)
    );
  if (visiting.has(type)) return true;
  visiting.add(type);
  const elements = (reference) =>
    checker
      .getTypeArguments(reference)
      .every((element) => unchangeableType(program, element, visiting));
  if (checker.isTupleType(type))
    return (
      /** @type {ts.TupleType} */ (
        /** @type {ts.TypeReference} */ (type).target
      ).readonly && elements(/** @type {ts.TypeReference} */ (type))
    );
  // 배열은 기본 라이브러리의 ReadonlyArray일 때만 읽기 전용이다. 같은 이름을 저장소가 선언하거나 넓힌 것은(선언이 기본 라이브러리
  // 밖에도 있음) 바꿀 수 있는 멤버를 가질 수 있어 증명이 아니다.
  if (checker.isArrayType(type)) {
    const symbol = type.getSymbol();
    const declarations = symbol?.getDeclarations() ?? [];
    return (
      symbol?.getName() === "ReadonlyArray" &&
      declarations.length > 0 &&
      declarations.every((declaration) =>
        program.isSourceFileDefaultLibrary(declaration.getSourceFile())
      ) &&
      elements(/** @type {ts.TypeReference} */ (type))
    );
  }
  const properties = checker.getPropertiesOfType(type);
  const indexes = checker.getIndexInfosOfType(type);
  // 속성·색인·서명이 하나도 없는 객체 타입(`object`·`{}`)은 넓은 타입이 속성을 가린 것이라 증명이 아니다.
  if (
    properties.length === 0 &&
    indexes.length === 0 &&
    type.getCallSignatures().length === 0 &&
    type.getConstructSignatures().length === 0
  )
    return false;
  return (
    indexes.every(
      (info) =>
        info.isReadonly && unchangeableType(program, info.type, visiting)
    ) &&
    properties.every(
      (property) =>
        readonlyProperty(property) &&
        unchangeableType(program, checker.getTypeOfSymbol(property), visiting)
    )
  );
}

/** 정규식은 쓸 수 있는 `lastIndex`를 가진 객체라 원시 값이 아니다. */
function primitive(node) {
  if (node?.type === "Literal") return !("regex" in node);
  if (node?.type === "TemplateLiteral") return node.expressions.length === 0;
  return node?.type === "UnaryExpression" && node.argument.type === "Literal";
}

function passesValue(outer, inner) {
  return (
    ((outer.type === "TSAsExpression" ||
      outer.type === "TSSatisfiesExpression" ||
      outer.type === "TSNonNullExpression") &&
      outer.expression === inner) ||
    outer.type === "LogicalExpression" ||
    (outer.type === "ConditionalExpression" && outer.test !== inner)
  );
}

function unasserted(node) {
  let at = node;
  while (
    at?.type === "TSAsExpression" ||
    at?.type === "TSSatisfiesExpression" ||
    at?.type === "TSNonNullExpression"
  )
    at = at.expression;
  return at;
}

/**
 * 칸의 초기값에 담긴 함수는 대역이 부르는 도움이라 그 안의 칸 읽기는 어디서 불러도 짚는다(꺼내 두었다가 await 뒤에 불러도 칸을 그때 읽는다).
 * `vi.hoisted`의 콜백 자신은 처음 한 번 도는 몸이라 뺀다.
 */
function keptFunctions(source, init) {
  const found = [];
  const value = unwrapped(init);
  const hoisted =
    value?.type === "CallExpression" &&
    isFunction(value.arguments[0]) &&
    isVi(originOf(source.getScope(value.callee), value.callee), "hoisted")
      ? value.arguments[0]
      : undefined;
  walkAll(hoisted ? hoisted.body : value, (node) => {
    if (isFunction(node) || node.type === "FunctionDeclaration")
      found.push(node);
  });
  return found;
}

/**
 * 판정은 그 파일 안에서만 한다: 다른 파일의 값은 그 파일이 자기 lint 차례에 같은 규칙으로 판정받는다.
 * `factoriesFrom`은 그 파일에서 대역을 만드는 들머리(vi.mock의 인라인 factory, 그 파일이 내보낸 함수)다.
 */
function doubleFindings(source, program, factoriesFrom, exported) {
  /** @type {{ node: import("eslint").Rule.Node, messageId: string }[]} */
  const findings = [];
  const factories = new Set(factoriesFrom);
  /** 칸에 담긴 함수(도움). 대역이 아니고, 안의 칸 읽기는 모두 짚는다. */
  const called = new Set();
  /** 같은 파일의 들머리가 제품에 건네는 내보낸 함수(대역). 들머리가 아니다. */
  const handedExports = new Set();
  const originAt = (node) => originOf(source.getScope(node), node);
  const enclosingFunctions = (node) => {
    const found = [];
    for (let at = node.parent; at; at = at.parent)
      if (functionTypes.has(at.type)) found.push(at);
    return found;
  };
  const moduleScope = source.scopeManager.scopes.find(
    (scope) => scope.type === "module"
  );
  const atModule = (node) => source.getScope(node) === moduleScope;
  const inTypePosition = (node) => {
    for (let at = node.parent; at; at = at.parent)
      if (at.type === "TSTypeQuery") return true;
    return false;
  };
  // 칸은 모듈 범위 선언과 대역 쪽 자리가 쓰는 hoisted 콜백의 지역 선언이고, 바뀔 수 없음이 증명되는 값만 칸이 아니다.
  // 타입 정보가 없으면 선언만으로 증명되는 함수 리터럴·원시 값 리터럴만 칸이 아니다.
  const typed = source.parserServices;
  const provenUnchangeable = (identifier, init) =>
    typed?.program
      ? unchangeableType(typed.program, typed.getTypeAtLocation(identifier))
      : isFunction(unwrapped(init)) || primitive(unwrapped(init));
  const containers = [];
  const bindings = [];
  const changeableBindings = [];
  const classify = (declarator) => {
    const origin = declarator.init && originAt(declarator.init);
    const testDouble =
      origin?.module === "vitest" &&
      origin.path[0] === "vi" &&
      (origin.path[1] === "hoisted()" || origin.path[1] === "fn()");
    const unchangeable = source
      .getDeclaredVariables(declarator)
      .every((variable) =>
        provenUnchangeable(variable.identifiers[0], declarator.init)
      );
    // const의 바뀔 수 있는 값은 그릇(별칭까지 따라감)이다. let·var는 다시 대입하는 칸이라 그 이름을 불린 순간 읽으면 되고, 값이 바뀔 수
    // 있으면 그 값을 담은 별칭은 그릇으로 따라간다(제자리에서 바뀌면 별칭의 늦은 읽기가 다음 시험 값을 본다).
    if (testDouble || (!unchangeable && declarator.parent.kind === "const"))
      containers.push(declarator);
    else if (declarator.parent.kind !== "const") {
      bindings.push(declarator);
      if (!unchangeable) changeableBindings.push(declarator);
    }
  };
  const hoistedCallbacks = [];
  walkAll(program, (node) => {
    if (node.type === "VariableDeclarator" && atModule(node)) classify(node);
    if (
      node.type === "CallExpression" &&
      isVi(originAt(node.callee), "hoisted")
    ) {
      const [callback] = node.arguments;
      if (isFunction(callback)) hoistedCallbacks.push(callback);
    }
  });
  const contains = (outer, inner) =>
    outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1];
  const roots = new Set([...factories, ...called]);
  const inRegion = (node) => [...roots].some((root) => contains(root, node));
  // 대역 쪽 자리에서 쓰는 hoisted 콜백의 지역 칸.
  const hoistedLocals = new Set();
  const beforeFirstAwait = (fn, node) => {
    if (fn.body.type !== "BlockStatement")
      return awaitsIn(fn, { forAwait: true }).length === 0;
    for (const statement of fn.body.body) {
      let waits = false;
      walkBody(statement, (inner) => {
        if (
          inner.type === "AwaitExpression" ||
          (inner.type === "ForOfStatement" && inner.await)
        )
          waits = true;
      });
      if (contains(statement, node)) return !waits;
      if (waits) return false;
    }
    return false;
  };
  /** 판정 중인 것은 거짓으로 두어 순환을 끊는다. 만드는 함수가 늘면 비운다. */
  const memo = new Map();
  const remembered = (key, judge) => {
    if (memo.has(key)) return memo.get(key);
    memo.set(key, false);
    const result = judge();
    memo.set(key, result);
    return result;
  };
  const usedOnlyAsValue = (variable) =>
    Boolean(variable) && remembered(variable, () => valueOnlyUses(variable));
  const valueOnlyUses = (variable) => {
    return variable.references.every(({ identifier, init }) => {
      if (init || !inRegion(identifier)) return true;
      // 그 객체의 속성에 대역을 담는 자리(`watched[name] = …`)는 담는 쪽이 따로 판정받는다.
      const member = identifier.parent;
      if (
        member.type === "MemberExpression" &&
        member.object === identifier &&
        member.parent.type === "AssignmentExpression" &&
        member.parent.left === member
      )
        return true;
      return handedOver(identifier);
    });
  };
  const madeUses = (variable) =>
    variable.references.every(({ identifier, init }) => {
      if (init || !inRegion(identifier)) return true;
      const member = identifier.parent;
      if (
        member.type === "MemberExpression" &&
        member.object === identifier &&
        propertyName(member) !== undefined
      )
        return (
          (member.parent.type === "CallExpression" &&
            member.parent.callee === member &&
            readAllowed(identifier)) ||
          handedOver(member)
        );
      return handedOver(identifier);
    });
  const returnsToProduct = (fn) =>
    factories.has(fn) ||
    remembered(fn, () =>
      fn.type === "FunctionDeclaration"
        ? usedOnlyAsValue(functionVariable(source, fn))
        : handedOver(fn)
    );
  const handedOver = (node) => {
    let child = node;
    for (let at = node.parent; at; at = at.parent) {
      if (
        (at.type === "Property" && at.value === child) ||
        at.type === "ObjectExpression" ||
        at.type === "ArrayExpression" ||
        at.type === "SpreadElement" ||
        (at.type === "NewExpression" && at.callee === child) ||
        unasserted(at) !== at
      ) {
        child = at;
        continue;
      }
      if (at.type === "ReturnStatement" && at.argument === child) {
        const [fn] = enclosingFunctions(at);
        return fn !== undefined && returnsToProduct(fn);
      }
      if (functionTypes.has(at.type) && at.body === child) {
        return returnsToProduct(at);
      }
      // 만드는 함수에 넘겨 그 결과를 건네는 값(`creating(Server)`)도 건네는 자리다. 만드는 함수 안의 쓰임은 그 함수가 판정받는다.
      if (at.type === "CallExpression" && at.arguments.includes(child)) {
        const maker = definitionOf(at.callee);
        return maker !== undefined && factories.has(maker) && handedOver(at);
      }
      if (
        at.type === "VariableDeclarator" &&
        at.init === child &&
        at.id.type === "Identifier"
      ) {
        const variable = source.getDeclaredVariables(at)[0];
        // 만드는 함수가 만든 대역 묶음(`const swapped = make(real)`)은 그 속성을 건네거나, 대역 몸의 첫 await 전에 그 메서드를 불러도
        // 건네는 자리다(그 메서드는 대역이 불린 때에 불린다).
        return child.type === "CallExpression"
          ? Boolean(variable) && remembered(at, () => madeUses(variable))
          : usedOnlyAsValue(variable);
      }
      if (
        at.type === "AssignmentExpression" &&
        at.right === child &&
        at.left.type === "MemberExpression" &&
        at.left.object.type === "Identifier"
      ) {
        const target = bindingOf(source, at.left.object);
        return (
          target?.defs[0]?.parent?.kind === "const" && usedOnlyAsValue(target)
        );
      }
      return false;
    }
    return false;
  };
  /** 함수 `fn`이 대역(제품에 건네는 값으로만 쓰임)인가. */
  const isDouble = (fn) => {
    if (fn.generator || called.has(fn)) return false;
    const method = fn.parent;
    if (method?.type === "MethodDefinition" && method.value === fn) {
      if (method.computed || method.key.type !== "Identifier") return false;
      const name = method.key.name;
      let selfCall = false;
      walkAll(method.parent, (node) => {
        if (
          node.type === "MemberExpression" &&
          node.object.type === "ThisExpression" &&
          !node.computed &&
          node.property.type === "Identifier" &&
          node.property.name === name
        )
          selfCall = true;
      });
      return !selfCall;
    }
    if (fn.type === "FunctionDeclaration")
      return usedOnlyAsValue(functionVariable(source, fn));
    return handedOver(fn);
  };
  const moduleFunction = (fn) => {
    if (fn.type === "FunctionDeclaration")
      return (
        fn.parent.type === "Program" ||
        (fn.parent.type === "ExportNamedDeclaration" &&
          fn.parent.parent.type === "Program")
      );
    for (let up = fn.parent; up; up = up.parent) {
      if (up.type === "VariableDeclarator")
        return unasserted(up.init) === fn && atModule(up);
      if (unasserted(up) === up) return false;
    }
    return false;
  };
  const definitionOf = (callee) => {
    if (callee.type !== "Identifier") return undefined;
    const variable = bindingOf(source, callee);
    const [def] = variable?.defs ?? [];
    if (def?.type === "FunctionName") return def.node;
    if (def?.type === "Variable" && isFunction(unwrapped(def.node.init)))
      return unwrapped(def.node.init);
    return undefined;
  };
  const readAllowed = (identifier) => {
    const around = enclosingFunctions(identifier);
    const entry = (fn) =>
      factories.has(fn) && !called.has(fn) && !handedExports.has(fn);
    if (around.length > 0 && entry(around[0])) return true;
    const [fn, outer] = around;
    return Boolean(
      fn &&
      ((outer && entry(outer)) ||
        (around.length === 1 && moduleFunction(fn))) &&
      isDouble(fn) &&
      beforeFirstAwait(fn, identifier)
    );
  };
  const isState = new Set();
  const containerVars = new Set();
  const aliasesOf = (variable) => {
    if (isState.has(variable)) return;
    isState.add(variable);
    containerVars.add(variable);
    aliasesFrom(variable);
  };
  const aliasesFrom = (variable) => {
    for (const { identifier } of variable.references) {
      let value = identifier;
      while (value.parent && passesValue(value.parent, value))
        value = value.parent;
      const parent = value.parent;
      if (
        parent.type === "VariableDeclarator" &&
        parent.init === value &&
        parent.id.type === "Identifier"
      )
        for (const alias of source.getDeclaredVariables(parent))
          aliasesOf(alias);
      if (
        parent.type === "AssignmentExpression" &&
        parent.right === value &&
        parent.left.type === "Identifier"
      ) {
        const alias = bindingOf(source, parent.left);
        if (alias) aliasesOf(alias);
      }
    }
  };
  for (const declarator of containers)
    for (const variable of source.getDeclaredVariables(declarator))
      aliasesOf(variable);
  for (const declarator of bindings)
    for (const variable of source.getDeclaredVariables(declarator))
      isState.add(variable);
  for (const declarator of changeableBindings)
    for (const variable of source.getDeclaredVariables(declarator))
      aliasesFrom(variable);
  // 대역 쪽 자리와 만드는 함수: factory에서 시작해 더 생기지 않을 때까지 넓힌다. 만드는 함수는 factory(또는 만드는 함수)의 몸에서 부르고
  // 그 결과를 건네는 같은 파일의 함수다.
  const judgedCalls = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    // 내보낸 함수를 대역 쪽 자리가 부르면 그 함수는 그 자리의 도움이다(부른 순간이 늦을 수 있어 들머리가 아니다). 들머리의 몸에서
    // 불러 결과를 건네는 것은 만드는 함수로 부르는 것이라 뺀다.
    for (const fn of exported) {
      if (called.has(fn)) continue;
      const variable = functionVariable(source, fn);
      // 같은 파일의 들머리가 제품에 건네면 그 함수는 대역이다(몸의 첫 await 앞에서만 칸을 읽는다).
      if (
        !handedExports.has(fn) &&
        variable?.references.some(
          ({ identifier }) =>
            inRegion(identifier) &&
            !contains(fn, identifier) &&
            handedOver(identifier)
        )
      ) {
        handedExports.add(fn);
        memo.clear();
        grew = true;
      }
      if (
        variable?.references.some(({ identifier }) => {
          const call = identifier.parent;
          if (
            !inRegion(identifier) ||
            contains(fn, identifier) ||
            call.type !== "CallExpression" ||
            call.callee !== identifier
          )
            return false;
          const [around] = enclosingFunctions(call);
          return !(around && factories.has(around) && handedOver(call));
        })
      ) {
        called.add(fn);
        memo.clear();
        grew = true;
      }
    }
    for (const variable of moduleScope?.variables ?? []) {
      if (isState.has(variable)) {
        // 대역 쪽 자리가 쓰는 칸의 초기값에 담긴 함수는 도움이다(꺼내 두었다가 await 뒤에 불러도 그 안에서 칸을 그때 읽는다).
        const [def] = variable.defs;
        if (
          !containerVars.has(variable) ||
          def?.type !== "Variable" ||
          !def.node.init ||
          !variable.references.some(
            ({ identifier, init }) => !init && inRegion(identifier)
          )
        )
          continue;
        for (const fn of keptFunctions(source, def.node.init))
          if (!roots.has(fn)) {
            roots.add(fn);
            called.add(fn);
            memo.clear();
            grew = true;
          }
        continue;
      }
      const [def] = variable.defs;
      const node =
        def?.type === "FunctionName" || def?.type === "ClassName"
          ? def.node
          : def?.type === "Variable"
            ? def.node.init
            : undefined;
      if (!node || roots.has(node)) continue;
      if (
        variable.references.some(
          ({ identifier, init }) => !init && inRegion(identifier)
        )
      ) {
        roots.add(node);
        grew = true;
      }
    }
    walkAll(program, (node) => {
      if (node.type !== "CallExpression" || judgedCalls.has(node)) return;
      const [around] = enclosingFunctions(node);
      if (!around || !factories.has(around) || !handedOver(node)) return;
      // factory의 인수(진짜 모듈을 주는 importOriginal)를 부른 것은 진짜 모듈이다.
      if (
        node.callee.type === "Identifier" &&
        around.params.some(
          (param) =>
            param.type === "Identifier" && param.name === node.callee.name
        )
      )
        return;
      judgedCalls.add(node);
      // 같은 파일의 함수면 만드는 함수다. 다른 파일의 함수는 그 파일이 자기 차례에 판정받는다.
      const local = definitionOf(node.callee);
      if (local && !factories.has(local)) {
        factories.add(local);
        memo.clear();
        roots.add(local);
        grew = true;
      }
    });
  }
  for (const callback of hoistedCallbacks) {
    const declarator = callback.parent.parent;
    const variables =
      declarator?.type === "VariableDeclarator"
        ? source.getDeclaredVariables(declarator)
        : [];
    if (
      !variables.some((variable) =>
        variable.references.some(({ identifier }) => inRegion(identifier))
      )
    )
      continue;
    const scope = source.scopeManager.acquire(callback);
    for (const variable of scope?.variables ?? []) {
      const [def] = variable.defs;
      if (def?.type !== "Variable") continue;
      const local = def.node;
      if (
        local.parent.kind !== "const" ||
        !provenUnchangeable(variable.identifiers[0], local.init)
      )
        hoistedLocals.add(variable);
    }
  }
  for (const variable of hoistedLocals)
    for (const { identifier, init } of variable.references) {
      if (init || inTypePosition(identifier)) continue;
      const [fn] = enclosingFunctions(identifier);
      // hoisted 콜백 몸(처음 한 번)만 받는다. 그 안의 함수는 대역이 부르는 도움이라 칸을 읽으면 짚는다.
      if (!hoistedCallbacks.includes(fn))
        findings.push({ node: identifier, messageId: "late" });
    }
  for (const variable of isState)
    for (const reference of variable.references) {
      const { identifier, init } = reference;
      if (init || !inRegion(identifier) || inTypePosition(identifier)) continue;
      const parent = identifier.parent;
      // 별칭을 만드는 자리와 그릇 별칭 변수에 대입하는 왼쪽은 칸을 읽는 자리가 아니다(별칭의 쓰임을 따로 본다).
      if (
        (parent.type === "VariableDeclarator" &&
          parent.init === identifier &&
          parent.id.type === "Identifier") ||
        (parent.type === "AssignmentExpression" &&
          parent.right === identifier &&
          parent.left.type === "Identifier") ||
        (containerVars.has(variable) &&
          reference.isWrite() &&
          !reference.isRead())
      )
        continue;
      const report = () =>
        findings.push({ node: identifier, messageId: "late" });
      if (
        containerVars.has(variable) &&
        !(
          (parent.type === "MemberExpression" &&
            parent.object === identifier) ||
          (parent.type === "CallExpression" && parent.callee === identifier) ||
          (parent.type === "VariableDeclarator" &&
            parent.init === identifier &&
            parent.id.type === "ObjectPattern")
        )
      ) {
        report();
        continue;
      }
      if (!readAllowed(identifier)) report();
    }
  return findings;
}

/** 대역 쪽 자리: 들머리·만드는 함수 안, 그 안에서 이름이 쓰인 모듈 범위 값의 정의 안(쓰인 값이 다시 쓰는 값까지), 대역 쪽 자리가 쓰는 칸의 초기값에 담긴 함수 안. */
const hoistedStateAtCall = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "allow a module double to read state the tests swap only in its own body before its first await, and report every other shape",
      // 값이 칸인지 타입으로 정한다. 타입 정보가 없는 파일은 함수 리터럴·원시 값 리터럴 밖에는 증명할 수 없어 칸으로 본다.
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      late: "대역이 시험이 바꿔 끼우는 모듈 칸을 대역 몸의 첫 await 앞이 아닌 자리(await 뒤, 콜백·도움·안쪽 함수, 칸 값을 넘긴 너머)에서 찾습니다. 그 사이 afterEach·본문이 칸을 바꾸면 앞 시험의 늦은 호출이 다음 시험의 설정·기록에 닿습니다. 대역 함수의 첫 await 전에 칸을 지역 값으로 잡고(`const { x } = state`) 그 뒤에는 잡은 것만 쓰세요.",
      factory:
        "vi.mock의 factory를 인라인 함수로 두지 않아 대역이 칸을 언제 찾는지 판정할 수 없습니다. factory를 vi.mock 호출 안에 함수로 쓰세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const factories = [];
    const exportedNames = [];
    const exportedEntries = [];
    return {
      // 그 파일이 내보낸 함수도 들머리다(공용 대역 파일의 만드는 함수·시험이 부르는 도움). 그 몸은 부른 순간 돌고, 건네는 함수는 대역이다.
      ExportNamedDeclaration(node) {
        const { declaration } = node;
        if (!node.source)
          for (const specifier of node.specifiers)
            if (specifier.local.type === "Identifier")
              exportedNames.push(specifier.local.name);
        if (declaration?.type === "FunctionDeclaration") {
          factories.push(declaration);
          exportedEntries.push(declaration);
        }
        if (declaration?.type === "VariableDeclaration")
          for (const declarator of declaration.declarations) {
            const init = unwrapped(declarator.init);
            if (isFunction(init)) {
              factories.push(init);
              exportedEntries.push(init);
            }
          }
      },
      ExportDefaultDeclaration(node) {
        const declaration = unwrapped(node.declaration);
        if (
          declaration?.type === "FunctionDeclaration" ||
          isFunction(declaration)
        ) {
          factories.push(declaration);
          exportedEntries.push(declaration);
        }
      },
      CallExpression(node) {
        const origin = originOf(sourceCode.getScope(node.callee), node.callee);
        if (!isVi(origin, "mock") && !isVi(origin, "doMock")) return;
        const factory = node.arguments[1];
        if (isFunction(factory)) factories.push(factory);
        else if (factory && factory.type !== "ObjectExpression")
          context.report({ node, messageId: "factory" });
      },
      "Program:exit"(program) {
        const moduleScope = sourceCode.scopeManager.scopes.find(
          (scope) => scope.type === "module"
        );
        for (const name of exportedNames) {
          const [def] = moduleScope?.set.get(name)?.defs ?? [];
          const fn =
            def?.type === "FunctionName"
              ? def.node
              : def?.type === "Variable" && isFunction(unwrapped(def.node.init))
                ? unwrapped(def.node.init)
                : undefined;
          if (fn && !factories.includes(fn)) {
            factories.push(fn);
            exportedEntries.push(fn);
          }
        }
        if (factories.length === 0) return;
        const findings = doubleFindings(
          sourceCode,
          program,
          factories,
          exportedEntries
        );
        for (const finding of findings) context.report(finding);
      },
    };
  },
};

/** 선언에 옛 입구 표시(`@untiered`)가 있는지. 객체 리터럴의 형은 그것을 담은 변수 선언의 표시를 본다. */
function untieredMarked(declaration) {
  if (!declaration) return false;
  const marked = (node) =>
    ts.getJSDocTags(node).some((tag) => tag.tagName.text === "untiered");
  if (marked(declaration)) return true;
  return (
    ts.isObjectLiteralExpression(declaration) &&
    ts.isVariableDeclaration(declaration.parent) &&
    marked(declaration.parent)
  );
}

/** 이름이 그 자리에서 만드는 것(변수·매개변수·구조 분해)인지. 그 값의 형이 옛 형이면 옛 입구를 쓴 것이다. */
function bindsValue(node) {
  const parent = node.parent;
  switch (parent?.type) {
    case "VariableDeclarator":
      return parent.id === node;
    case "Property":
      return parent.value === node && parent.parent.type === "ObjectPattern";
    case "ArrayPattern":
    case "RestElement":
      return true;
    case "AssignmentPattern":
      return parent.left === node;
    default:
      return (
        "params" in parent &&
        Array.isArray(parent.params) &&
        parent.params.includes(node)
      );
  }
}

/** 부른 자리의 이름은 부른 서명이 판정한다(overload는 고른 서명의 표시만 본다). */
const isCallee = (node) => {
  const target =
    node.parent?.type === "MemberExpression" && node.parent.property === node
      ? node.parent
      : node;
  return (
    (target.parent?.type === "CallExpression" ||
      target.parent?.type === "NewExpression") &&
    target.parent.callee === target
  );
};

const propertyDefiners = new Set([
  "global:Object.assign",
  "global:Object.defineProperties",
  "global:Object.defineProperty",
  "global:Object.setPrototypeOf",
  "global:Reflect.defineProperty",
  "global:Reflect.set",
  "global:Reflect.setPrototypeOf",
]);

const noMonkeyPatch = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow a test that changes a shared object's property or a real object's method instead of handing a double in",
      // 대입한 멤버가 메서드인지는 타입으로 본다.
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      shared:
        "전역이나 가져온 값(모듈, 그 클래스·프로토타입, 그 멤버)의 속성을 바꿉니다. 같은 객체를 다른 시험과 제품 코드가 함께 보아, 복구가 빠지거나 늦으면 시험끼리 결과가 바뀝니다. 제품이 그 값을 읽는 곳에 인자나 선택 값으로 이음매를 두고 시험은 그 이음매로 값을 주세요. 모듈 경계의 대역은 `vi.mock`과 `callArming`으로 그 호출에만 겁니다.",
      method:
        "실제 객체의 메서드를 대입이나 속성 정의로 바꿉니다. 그 객체를 받은 제품 코드가 바뀐 메서드를 부르는지 시험이 보장하지 못하고, 객체의 다른 메서드가 원래 메서드에 기대면 결과가 어긋납니다. 바뀐 동작이 필요한 면만 가진 대역 객체를 호출 경계에 넘기거나, 하위 클래스로 그 메서드를 다시 정의하세요.",
      nodeMock:
        "node:test의 mock(`mock`·`t.mock`)으로 받은 객체의 메서드·속성, 모듈이나 시계를 그 자리에서 바꿉니다. 같은 객체를 다른 시험과 제품이 함께 봅니다. 새 함수는 `mock.fn()`으로 만들어 호출 경계에 넘기고, 실패는 결과·장부 같은 구조 출력으로 보며, 시계는 주입 시계(`manualClock`)로 주세요.",
      spy: "모듈 객체나 이 파일의 객체 리터럴이 아닌 값에 spy를 겁니다. 전역·가져온 클래스·받은 객체의 메서드를 그 자리에서 바꾸는 것이라 다른 시험과 제품이 같은 객체를 봅니다. 모듈 경계에서 보거나 바꾸려면 그 모듈 객체에 걸고, 그 밖의 값은 대역을 호출 경계에 넘기세요.",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program)
      throw new NeedsTypeInformation("tests/no-monkey-patch");
    const checker = services.program.getTypeChecker();
    const { sourceCode } = context;
    const originAt = (node) => originOf(sourceCode.getScope(node), node);
    // 호출 결과가 아닌 전역·가져온 값은 다른 시험과 제품이 함께 보는 객체다.
    const shared = (node) => {
      const origin = originAt(node);
      return (
        origin !== undefined && !origin.path.some((name) => name.endsWith("()"))
      );
    };
    const isMethod = (member) => {
      const symbol = checker.getSymbolAtLocation(
        services.esTreeNodeToTSNodeMap.get(member.property)
      );
      return (
        symbol !== undefined && (symbol.flags & ts.SymbolFlags.Method) !== 0
      );
    };
    const moduleObject = (node) => {
      const origin = originAt(node);
      return origin?.module !== undefined && origin.path.length === 0;
    };
    const localLiteral = (node) => {
      if (node.type !== "Identifier") return false;
      const defs = variableIn(sourceCode.getScope(node), node.name)?.defs ?? [];
      return (
        defs.length === 1 &&
        defs[0].type === "Variable" &&
        defs[0].parent.kind === "const" &&
        defs[0].node.init?.type === "ObjectExpression"
      );
    };
    const hasMethod = (target, name) => {
      const type = checker.getTypeAtLocation(
        services.esTreeNodeToTSNodeMap.get(target)
      );
      const property = type.getProperty(name);
      return (
        property !== undefined && (property.flags & ts.SymbolFlags.Method) !== 0
      );
    };
    const literalKeys = (object) =>
      object?.type === "ObjectExpression"
        ? object.properties.flatMap((property) => {
            if (property.type !== "Property") return [];
            const name = keyName(property);
            return name === undefined ? [] : [name];
          })
        : [];
    // 정의하는 함수가 이름을 글자로 받은 속성: 그 이름이 대상 형의 메서드면 실제 객체의 메서드를 바꾸는 것이다.
    const definedNames = (callee, [, ...rest]) => {
      if (callee.endsWith(".defineProperty"))
        return rest[0]?.type === "Literal" && typeof rest[0].value === "string"
          ? [rest[0].value]
          : [];
      if (callee.endsWith(".defineProperties")) return literalKeys(rest[0]);
      if (callee === "global:Object.assign") return rest.flatMap(literalKeys);
      return [];
    };
    // node:test의 mock 형은 그 모듈 선언 안의 것만 본다: 이름이 같은 다른 형은 node:test의 mock이 아니다.
    const inNodeTest = (declaration) => {
      for (let at = declaration.parent; at; at = at.parent)
        if (ts.isModuleDeclaration(at) && at.name.text === "node:test")
          return true;
      return false;
    };
    const nodeMock = (node) => {
      const symbol = checker
        .getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node))
        .getSymbol();
      return (
        symbol?.getName() === "MockTracker" &&
        (symbol.declarations ?? []).some(inNodeTest)
      );
    };
    // 아는 꼴은 새 함수 만들기(`fn`) 하나다. 글자가 아닌 열쇠로 꺼낸 입구는 무엇인지 몰라 보고한다.
    const newFunction = (key) =>
      key !== undefined &&
      ((key.type === "Identifier" && key.name === "fn") ||
        (key.type === "Literal" && key.value === "fn"));
    const takenEntries = (pattern, from) => {
      if (pattern.type !== "ObjectPattern" || !from || !nodeMock(from)) return;
      for (const property of pattern.properties)
        if (
          property.type !== "Property" ||
          property.computed ||
          !newFunction(property.key)
        )
          context.report({ node: property, messageId: "nodeMock" });
    };
    return {
      MemberExpression(node) {
        if (!nodeMock(node.object)) return;
        const key =
          node.computed && node.property.type !== "Literal"
            ? undefined
            : node.property;
        if (!newFunction(key)) context.report({ node, messageId: "nodeMock" });
      },
      VariableDeclarator(node) {
        takenEntries(node.id, node.init);
      },
      AssignmentExpression(node) {
        takenEntries(node.left, node.right);
        const { left } = node;
        if (left.type !== "MemberExpression") return;
        if (shared(left.object)) context.report({ node, messageId: "shared" });
        else if (isMethod(left)) context.report({ node, messageId: "method" });
      },
      UnaryExpression(node) {
        if (
          node.operator === "delete" &&
          node.argument.type === "MemberExpression" &&
          shared(node.argument.object)
        )
          context.report({ node, messageId: "shared" });
      },
      CallExpression(node) {
        const callee = originName(sourceCode, node.callee);
        if (callee === undefined) return;
        const [target] = node.arguments;
        if (callee === "module:vitest:vi.stubGlobal")
          context.report({ node, messageId: "shared" });
        if (propertyDefiners.has(callee) && target && shared(target))
          context.report({ node, messageId: "shared" });
        else if (
          propertyDefiners.has(callee) &&
          target &&
          definedNames(callee, node.arguments).some((name) =>
            hasMethod(target, name)
          )
        )
          context.report({ node, messageId: "method" });
        if (
          callee === "module:vitest:vi.spyOn" &&
          !(target && (moduleObject(target) || localLiteral(target)))
        )
          context.report({ node, messageId: "spy" });
      },
    };
  },
};

/** 아는 모양만 통과: 비동기 띄우기는 ownChild 첫 인자 화살표가 곧바로 돌려주는 호출, 모듈 객체는 이 파일 안에서 이름 해석이 이어지는 자리. */
const launchThroughOwnChild = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "launch asynchronous children in tests only through the owner's ownChild, which ends them and confirms the end at release",
    },
    schema: [],
    messages: {
      unowned:
        "{{name}}: 시험이 비동기로 띄우는 자식은 owner.ownChild(() => {{name}}(…))처럼 ownChild에 넘긴 화살표가 곧바로 돌려주는 호출로만 띄웁니다. 그래야 소유자가 놓을 때 SIGKILL을 보내고 close까지 끝을 확인합니다. 다른 자리에서 부르거나 값으로 넘기면(promisify, 별칭, 내보내기) 취소가 신호만 보내고 끝을 확인하지 않습니다.",
      untracked:
        "child_process 모듈을 lint가 이름을 따라갈 수 없는 모양(값으로 넘김, 나머지 구조 분해, 계산한 이름, 곧바로 await하지 않은 약속 불러오기, vi.mock factory, 내보내기)으로 씁니다. 이름으로 가져오거나 모듈 객체에서 정해진 이름으로 읽고, 비동기 띄우기는 owner.ownChild(() => spawn(…)) 안에서만 쓰세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const origin = (node) => originOf(sourceCode.getScope(node), node);
    const ownChildLaunch = (node) => {
      const call = node.parent;
      const arrow = call?.parent;
      const owning = arrow?.parent;
      return (
        call?.type === "CallExpression" &&
        call.callee === node &&
        !call.optional &&
        arrow.type === "ArrowFunctionExpression" &&
        arrow.body === call &&
        !arrow.async &&
        owning.type === "CallExpression" &&
        owning.arguments[0] === arrow &&
        owning.callee.type === "MemberExpression" &&
        !owning.callee.computed &&
        owning.callee.property.type === "Identifier" &&
        owning.callee.property.name === "ownChild"
      );
    };
    const tracked = (value) => {
      const parent = value.parent;
      if (parent?.type === "MemberExpression" && parent.object === value)
        return origin(parent) !== undefined;
      // 선언과 함께 내보낸 이름은 이 파일 밖에서 읽혀 따라갈 수 없다.
      if (
        parent?.type === "VariableDeclarator" &&
        parent.init === value &&
        parent.parent.parent?.type !== "ExportNamedDeclaration"
      )
        return sourceCode
          .getDeclaredVariables(parent)
          .every((variable) => origin(variable.identifiers[0]) !== undefined);
      return false;
    };
    const judge = (node) => {
      const found = origin(node);
      if (found?.module !== "child_process") return;
      const [name] = found.path;
      if (found.path.length === 1 && asyncLaunchers.has(name)) {
        if (!ownChildLaunch(node))
          context.report({ node, messageId: "unowned", data: { name } });
        return;
      }
      if (found.path.length !== 0) return;
      const value = !loadsPromise(sourceCode.getScope(node), node)
        ? node
        : node.parent?.type === "AwaitExpression" &&
            node.parent.argument === node
          ? node.parent
          : undefined;
      if (!value || !tracked(value))
        context.report({ node, messageId: "untracked" });
    };
    const sites = importSites(context, (site) => {
      // vi.mock factory는 원래 모듈을 매개변수(importOriginal)로 받아 이름을 따라갈 수 없다.
      const untrackable =
        site.kind === "export" ||
        site.node.parent?.type === "ExportNamedDeclaration" ||
        (mockLoaders.has(site.loader) && site.node.arguments.length > 1);
      if (
        untrackable &&
        !site.typeOnly &&
        moduleName(site.source) === "child_process"
      )
        context.report({ node: site.node, messageId: "untracked" });
    });
    return combineVisitors(sites, {
      MemberExpression: judge,
      CallExpression: judge,
      ImportExpression: judge,
      "Program:exit"() {
        for (const scope of sourceCode.scopeManager.scopes)
          for (const reference of scope.references)
            if (reference.isRead()) judge(reference.identifier);
      },
    });
  },
};

/**
 * 티어 소유자로 옮긴 뒤 지울 옛 입구는 선언에 `@untiered`를 단다. 이름 목록 없이 그 표시로 부른 서명, 기호를 가리키는 모든 길(가져오기·별칭·다시
 * 내보내기·namespace·대괄호), 옛 형으로 풀리는 값과 매개변수를 보고한다. 범위는 이행을 마친 패키지의 시험 파일이다.
 */
const noUntieredEntry = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow the untiered test entries in a package that moved to the tiered owner",
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      call: "옛 입구를 부릅니다. 옮긴 패키지의 시험은 티어 입구(`testFolders({ tier })`, `owner.step`·`wait`·`within`, 도움의 티어 겹)를 씁니다. 옛 얼굴 자기 시험은 `*.untiered.*` 파일에 둡니다.",
      reference:
        "옛 입구 `{{name}}`를 가리킵니다. 옮긴 패키지의 시험은 티어 입구(`testFolders({ tier })`, `owner.step`·`wait`·`within`, 도움의 티어 겹)와 단계 tier 이름을 씁니다.",
      typed:
        "`{{name}}`의 형이 옛 입구(`ResourceOwner`·`Deadline` 같은 옛 형이나 옛 함수)로 풀립니다. 티어 소유자(`TieredOwner`)와 단계 기한(`StageDeadline`)을 씁니다.",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program)
      throw new NeedsTypeInformation("tests/no-untiered-entry");
    const checker = services.program.getTypeChecker();
    const tsNode = (node) => services.esTreeNodeToTSNodeMap.get(node);
    const target = (symbol) =>
      symbol && symbol.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(symbol)
        : symbol;
    const allMarked = (symbol) => {
      const declarations = symbol?.declarations ?? [];
      return declarations.length > 0 && declarations.every(untieredMarked);
    };
    const markedType = (type) =>
      allMarked(type.aliasSymbol) || allMarked(type.getSymbol());
    const named = (node) =>
      node.type === "Identifier" ? node.name : String(node.value);
    const judgeName = (node) => {
      // 가져오기·내보내기의 두 이름(바깥 이름과 이 파일의 이름)은 같은 기호라 이 파일의 이름에서 한 번만 본다.
      const { parent } = node;
      if (
        (parent?.type === "ImportSpecifier" ||
          parent?.type === "ExportSpecifier") &&
        parent.local !== node
      )
        return;
      if (isCallee(node)) return;
      const at = tsNode(node);
      if (allMarked(target(checker.getSymbolAtLocation(at)))) {
        context.report({
          node,
          messageId: "reference",
          data: { name: named(node) },
        });
        return;
      }
      if (bindsValue(node) && markedType(checker.getTypeAtLocation(at)))
        context.report({
          node,
          messageId: "typed",
          data: { name: named(node) },
        });
    };
    return {
      "CallExpression, NewExpression"(node) {
        const signature = checker.getResolvedSignature(tsNode(node));
        if (untieredMarked(signature?.getDeclaration()))
          context.report({ node, messageId: "call" });
      },
      Identifier: judgeName,
      "MemberExpression[computed=true] > Literal.property": judgeName,
      "VariableDeclarator > ObjectPattern.id"(node) {
        if (markedType(checker.getTypeAtLocation(tsNode(node))))
          context.report({ node, messageId: "typed", data: { name: "{…}" } });
      },
    };
  },
};

const callContextModules = new Set(["async_hooks", "node:async_hooks"]);

/** 문맥을 따로 만들면 무장을 잡는 때(불린 순간)와 문맥이 없거나 끝났을 때의 답(결함 없음)이 파일마다 달라진다. */
const callContextThroughArming = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "test code takes a call's context only through the shared call-arming helper (callArming, callAttribution)",
    },
    schema: [],
    messages: {
      own: "{{source}}: 시험 코드는 호출 문맥을 callArming(@babojubot/process/call-arming)으로만 씁니다. 시험이 제품 호출을 `run(무장, () => 제품 호출, 그 시험의 testFolders)`로 감싸고, 대역은 불린 순간 `current()`로 무장을 잡으며 무장이 없거나 끝났으면 실패시키지 않습니다. 실행 시도 귀속은 callAttribution으로 씁니다.",
    },
  },
  create(context) {
    return importSites(context, (site) => {
      if (site.typeOnly || !callContextModules.has(site.source)) return;
      context.report({
        node: site.node,
        messageId: "own",
        data: { source: site.source },
      });
    });
  },
};

const playwrightFile =
  /[\\/]node_modules[\\/](?:@playwright[\\/]test|playwright|playwright-core)[\\/]/;
const processFile = /[\\/]packages[\\/]process[\\/]src[\\/]/;
const declaredIn = (declaration, file) =>
  declaration !== undefined && file.test(declaration.getSourceFile().fileName);

/** 형 정보에서 Playwright에 닿는 것을 읽는다. 이름이 아니라 선언이 Playwright 패키지에 있는지로 가린다. */
function playwrightTypes(sourceCode, rule) {
  const services = sourceCode.parserServices;
  if (!services?.program) throw new NeedsTypeInformation(rule);
  const checker = services.program.getTypeChecker();
  const tsNode = (node) => services.esTreeNodeToTSNodeMap.get(node);
  const timeName = /^timeout$|Timeout$/;
  /** 같은 형은 한 번만 읽는다. */
  const held = new Map();
  /** 형이 가진 시한 속성의 이름. `ours`면 Playwright가 선언한 것, 아니면 다른 곳이 선언한 것만. */
  const timesOf = (type, ours) => {
    if (type === undefined) return [];
    const whole = checker.getNonNullableType(type);
    return (whole.isUnion() ? whole.types : [whole]).flatMap((each) =>
      checker
        .getPropertiesOfType(each)
        .filter(
          (property) =>
            timeName.test(property.name) &&
            (property.declarations ?? []).some((declaration) =>
              declaredIn(declaration, playwrightFile)
            ) === ours
        )
        .map((property) => property.name)
    );
  };
  return {
    declarationOf: (call) =>
      checker.getResolvedSignature(tsNode(call))?.getDeclaration(),
    /** 그 자리가 받는 Playwright 선택값의 시한 이름. */
    takenAt: (node) =>
      new Set(timesOf(checker.getContextualType(tsNode(node)), true)),
    /** 값이 가진, Playwright 형을 거치지 않은 시한 이름. Playwright 형으로 받은 값은 그 형을 준 자리에서 이미 판정했다. */
    heldBy(node) {
      const type = checker.getTypeAtLocation(tsNode(node));
      const known = held.get(type) ?? timesOf(type, false);
      held.set(type, known);
      return known;
    },
    isNumber: (node) =>
      (checker.getTypeAtLocation(tsNode(node)).flags &
        ts.TypeFlags.NumberLike) !==
      0,
    /** 값의 형에서 Playwright가 선언한 시한 이름. */
    declaredOn: (node) =>
      new Set(timesOf(checker.getTypeAtLocation(tsNode(node)), true)),
    /** `Pick`으로 좁힌 형도 속성의 선언은 `APIRequestContext`에 있다. */
    isRequestContext: (node) =>
      checker
        .getPropertiesOfType(checker.getTypeAtLocation(tsNode(node)))
        .some((property) =>
          (property.declarations ?? []).some(
            (declaration) =>
              declaredIn(declaration, playwrightFile) &&
              ts.isInterfaceDeclaration(declaration.parent) &&
              declaration.parent.name.text === "APIRequestContext"
          )
        ),
  };
}

const calleeName = (call) =>
  call.callee.type === "Identifier"
    ? call.callee.name
    : call.callee.type === "MemberExpression"
      ? propertyName(call.callee)
      : undefined;

const stretchingCalls = new Set([
  "setTimeout",
  "setDefaultTimeout",
  "setDefaultNavigationTimeout",
]);

/** 객체 글자는 속성으로, 고르거나 잇는 식은 저마다의 값으로 판정한다. */
const judgedByParts = new Set([
  "ObjectExpression",
  "ConditionalExpression",
  "LogicalExpression",
  "SequenceExpression",
]);
const isKey = (node) =>
  node.parent.type === "Property" && node.parent.key === node;

/** 러너의 시한은 티어가 정하고 조작·이동·단언의 상한은 설정이 정한다. 지원 모듈과 설정만 티어 모듈의 값을 넘긴다(`tierValues`). */
const noPlaywrightTimeoutOverride = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "leave every Playwright time limit to the tier: none in a test, only values of the tier module in support modules and configs",
      requiresTypeChecking: true,
    },
    schema: [
      {
        type: "object",
        properties: { tierValues: { type: "boolean" } },
        additionalProperties: false,
      },
    ],
    messages: {
      given:
        "시험이 Playwright에 시한(`{{name}}`)을 넘깁니다. 시험 칸은 티어의 소유자가, 조작·이동·단언의 상한은 설정이 정합니다. 시한을 빼세요. 서버의 상태를 기다리면 소유자의 단계 하나(`readUntil`)로 옮깁니다.",
      untiered:
        "Playwright에 넘기는 시한(`{{name}}`)이 티어 모듈에서 온 값인지 읽을 수 없습니다. `stageTierMs`·`reportAfter`·단계 기한의 `remainingMs()`처럼 @babojubot/process가 준 값이나 그것을 나눈 값을 그 자리에서 읽히게 넘기세요.",
      stretched:
        "시험의 시한을 `{{name}}`으로 바꿉니다. 시험 칸은 티어의 소유자가 정하고, 바꾸면 그 시험은 정리에서 거절됩니다. 오래 걸리는 시험은 티어를 올리거나 나누세요.",
      endless:
        "`toPass`는 설정의 단언 상한을 따르지 않아, 이루어지지 않으면 시험 칸이 끝날 때까지 돕니다. 화면은 web-first 단언이나 `expect.poll`로, 서버의 상태는 `readUntil`로 기다리세요.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const types = playwrightTypes(
      sourceCode,
      "tests/no-playwright-timeout-override"
    );
    const tierValues = context.options[0]?.tierValues === true;

    /** 티어 모듈이 준 값, 그것을 나눈 값이나 그것을 담은 상수. 매개변수처럼 출처를 읽을 수 없으면 아니다. */
    function fromTier(given) {
      const node = unwrapped(given);
      if (node.type === "MemberExpression") return fromTier(node.object);
      if (node.type === "BinaryExpression")
        return node.operator === "/" && fromTier(node.left);
      if (node.type === "CallExpression")
        return (
          declaredIn(types.declarationOf(node), processFile) &&
          node.arguments.every(
            (each) => !types.isNumber(each) || fromTier(each)
          )
        );
      if (node.type !== "Identifier") return false;
      const [def, ...more] = bindingOf(sourceCode, node)?.defs ?? [];
      if (def === undefined || more.length > 0) return false;
      if (def.type === "ImportBinding")
        return /^@babojubot\/process(\/|$)/.test(def.parent.source.value);
      return (
        def.type === "Variable" &&
        def.parent.kind === "const" &&
        def.node.id.type === "Identifier" &&
        def.node.init != null &&
        fromTier(def.node.init)
      );
    }

    const judge = (node, name, value) => {
      if (!tierValues)
        context.report({ node, messageId: "given", data: { name } });
      else if (value === undefined || !fromTier(value))
        context.report({ node, messageId: "untiered", data: { name } });
    };
    /** 이미 알린 값. `as`·`satisfies`를 벗긴 식으로 센다. */
    const judged = new Set();
    /** 객체를 그 자리에 적지 않고 넘긴 값. 어떤 시한인지 그 자리에서 읽을 수 없다. */
    const judgePassed = (node, taker = node) => {
      const held = types.heldBy(node);
      if (held.length === 0) return;
      const taken = types.takenAt(taker);
      const name = held.find((each) => taken.has(each));
      const value = unwrapped(node);
      if (name === undefined || judged.has(value)) return;
      // 형만 덧붙인 객체 글자가 Playwright 형을 그대로 받으면 그 객체에서 판정한다.
      if (value.type === "ObjectExpression" && types.takenAt(value).has(name))
        return;
      judged.add(value);
      judge(node, name, undefined);
    };
    return {
      ObjectExpression(node) {
        const times = node.properties.filter(
          (each) =>
            each.type === "Property" &&
            /^timeout$|Timeout$/.test(keyName(each) ?? "")
        );
        const spreads = node.properties.filter(
          (each) => each.type === "SpreadElement"
        );
        if (times.length > 0) {
          const taken = types.takenAt(node);
          for (const each of times) {
            const name = keyName(each);
            if (taken.has(name)) judge(each, name, each.value);
          }
        }
        for (const { argument } of spreads) judgePassed(argument, node);
      },
      AssignmentExpression({ left, operator, right }) {
        if (left.type !== "MemberExpression") return;
        const name = propertyName(left);
        if (name !== undefined && types.declaredOn(left.object).has(name))
          judge(left, name, operator === "=" ? right : undefined);
      },
      /** 인자·초기값·대입·반환처럼 값이 놓이는 자리를 가리지 않고, 그 자리가 받는 형으로 판정한다. */
      ":expression"(node) {
        if (!judgedByParts.has(node.type) && !isFunction(node) && !isKey(node))
          judgePassed(node);
      },
      CallExpression(node) {
        const name = calleeName(node);
        if (name !== "slow" && name !== "toPass" && !stretchingCalls.has(name))
          return;
        if (!declaredIn(types.declarationOf(node), playwrightFile)) return;
        if (name === "toPass")
          return context.report({ node, messageId: "endless" });
        if (tierValues && stretchingCalls.has(name))
          return judge(node, name, node.arguments[0]);
        context.report({ node, messageId: "stretched", data: { name } });
      },
    };
  },
};

/** `expect.poll`은 답하지 않는 요청을 끊지 못하고 실패한 답을 아직 아닌 상태로 읽기 쉽다. */
const noRequestInUiPoll = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "read the server inside one owner stage instead of a Playwright expect.poll callback",
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      request:
        "`expect.poll`의 콜백이 서버에 요청합니다. 단계 이름 없이 되풀이해 읽어, 멈추면 무엇을 기다렸는지 남지 않고 200이 아닌 답이 아직 아닌 상태로 읽힙니다. 서버의 상태는 소유자의 단계 하나로 다시 읽으세요(`readUntil`과 `readState`). `expect.poll`은 화면을 잰 값에만 씁니다.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const types = playwrightTypes(sourceCode, "tests/no-request-in-ui-poll");
    /** 같은 파일의 이름 있는 함수도 그 콜백이다. */
    const callbackOf = (node) => {
      if (node === undefined || isFunction(node)) return node;
      if (node.type !== "Identifier") return undefined;
      const def = bindingOf(sourceCode, node)?.defs[0];
      if (def?.type === "FunctionName") return def.node;
      return def?.type === "Variable" && isFunction(def.node.init ?? {})
        ? def.node.init
        : undefined;
    };
    return {
      CallExpression(node) {
        if (
          calleeName(node) !== "poll" ||
          !declaredIn(types.declarationOf(node), playwrightFile)
        )
          return;
        const callback = callbackOf(node.arguments[0]);
        if (callback === undefined) return;
        walkAll(callback, (inner) => {
          const requests =
            inner.type === "CallExpression"
              ? comesFrom(
                  sourceCode,
                  inner.callee,
                  "global:fetch",
                  "global:globalThis.fetch"
                )
              : (inner.type === "Identifier" ||
                  inner.type === "MemberExpression") &&
                !(
                  inner.parent.type === "MemberExpression" &&
                  inner.parent.property === inner
                ) &&
                types.isRequestContext(inner);
          if (requests) context.report({ node: inner, messageId: "request" });
        });
      },
    };
  },
};

export default {
  meta: { name: "babojubot-tests" },
  rules: {
    "no-cleanup-in-finally": noCleanupInFinally,
    "no-dropped-handler-errors": noDroppedHandlerErrors,
    "no-dropped-rejection": noDroppedRejection,
    "no-unawaited-later": noUnawaitedLater,
    "no-unmarked-later-await": noUnmarkedLaterAwait,
    "no-elapsed-time-assertion": noElapsedTimeAssertion,
    "no-monkey-patch": noMonkeyPatch,
    "no-expected-failure": noExpectedFailure,
    "no-history-title": noHistoryTitle,
    "no-fixed-time-wait": noFixedTimeWait,
    "hoisted-state-at-call": hoistedStateAtCall,
    "call-context-through-arming": callContextThroughArming,
    "no-ignored-close-error": noIgnoredCloseError,
    "no-ignored-kill-error": noIgnoredKillError,
    "no-one-shot-ui-read": noOneShotUiRead,
    "no-page-wide-locator": noPageWideLocator,
    "no-process-env-change": noProcessEnvChange,
    "no-skipped-cleanup": noSkippedCleanup,
    "no-state-between-tests": noStateBetweenTests,
    "no-static-import-in-setup": noStaticImportInSetup,
    "no-untiered-entry": noUntieredEntry,
    "launch-through-own-child": launchThroughOwnChild,
    "owned-test-shape": ownedTestShape,
    "no-tick-wait": noTickWait,
    "no-poll-wait": noPollWait,
    "no-playwright-timeout-override": noPlaywrightTimeoutOverride,
    "no-request-in-ui-poll": noRequestInUiPoll,
    "no-exists-sync": noExistsSync,
    "no-file-watch": noFileWatch,
    "no-margin-import": noMarginImport,
    "no-unsignalled-fetch": noUnsignalledFetch,
    "no-bare-schedule-wait": noBareScheduleWait,
  },
};
