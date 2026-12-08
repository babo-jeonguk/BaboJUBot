// 시험 코드 전용 lint 규칙. 선택자만으로는 판단할 수 없는 규칙(값이 어디로 가는지, 타이머가 무엇을 하는지)을 둔다.
// 설정은 eslint.config.js의 `testFiles` 범위에 걸고, 회귀 시험은 scripts/lint-rules.test.mjs가 맡는다.
import ts from "typescript";
import {
  importSites,
  keyName,
  originName,
  originOf,
  propertyName,
  targetOf,
} from "./eslint-imports.mjs";

/**
 * 식의 출처(공용 판정 `originName`의 `global:Promise.race`·`module:vitest:expect` 꼴)가 `names` 중 하나인가. JS 기본 전역과 시험
 * 도구도 글자 이름이 아니라 출처로 본다(#266 리뷰 SPEC-4): 별칭·다른 이름으로 가져와도 같고, 같은 이름의 지역 값은 아니다.
 */
const comesFrom = (sourceCode, node, ...names) =>
  names.includes(originName(sourceCode, node));
/** expect의 출처: Vitest 전역, vitest·Playwright에서 가져온 것. Playwright의 `test.expect`와 `expect.extend(…)`·`expect.configure(…)`가
 * 돌려준 값은 공용 판정이 `expect`로 맞춘다. */
const expectOrigins = [
  "global:expect",
  "module:vitest:expect",
  "module:@playwright/test:expect",
];
/** `node`가 expect인가(출처로 봄, 별칭·구조 분해 포함). */
const isExpect = (sourceCode, node) =>
  comesFrom(sourceCode, node, ...expectOrigins);
/** `node`가 expect의 `method`(`expect.poll`·`expect.soft`)인가. 별칭·구조 분해로 받아도 같다. */
const isExpectMethod = (sourceCode, node, method) =>
  comesFrom(
    sourceCode,
    node,
    ...expectOrigins.map((origin) => `${origin}.${method}`)
  );
/**
 * 단언 함수와 그 메서드: node:assert·node:assert/strict가 내보내는 것(기본·이름공간·`strict`·`ok` 같은 이름 있는 함수), vitest의
 * `assert`(= `chai.assert`·`expect.assert`, 공용 판정이 한 출처로 맞춤)와 `chai.expect`, Vitest 전역 `assert`(#266 리뷰 SPEC-5).
 * node:test의 `assert`는 단언 함수가 아니라 단언을 등록하는 객체(`assert.register`)이고, `console.assert`는 실패해도 던지지 않아 넣지 않는다.
 */
const isAssert = (sourceCode, node) =>
  /^(global:assert|module:assert(\/strict)?:.*|module:vitest:(assert|chai\.expect))(\..*)?$/.test(
    originName(sourceCode, node) ?? ""
  );

// 실제 시계를 읽는 `Date.now()`·`performance.now()`(node:perf_hooks의 performance는 공용 판정이 전역으로 맞춘다).
const clockReads = new Set(["global:Date.now", "global:performance.now"]);
const readsClock = (node, sourceCode) =>
  node?.type === "CallExpression" &&
  clockReads.has(originName(sourceCode, node.callee) ?? "");

/**
 * `expect(...)`·`expect(...).toBe(...)`·`assert(...)`·`assert.ok(...)`·`chai.assert.isBelow(...)`처럼 expect·단언 함수(출처로 봄)로
 * 시작하는 호출인가. 호출 사슬을 거슬러 올라가며 각 자리의 출처를 본다.
 */
function isAssertion(call, sourceCode) {
  for (let callee = call.callee; ;) {
    if (isExpect(sourceCode, callee) || isAssert(sourceCode, callee))
      return true;
    if (callee.type === "MemberExpression") callee = callee.object;
    else if (callee.type === "CallExpression") callee = callee.callee;
    else return false;
  }
}

/** 값이 계산을 거쳐도 경과 시간인 채로 남는 자리: 산술·비교(`ms / 1000`, `ms < 500`), 부정, 타입 단언, `Math.round(ms)` 같은 계산. */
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
      // 전역 Math의 계산(`Math.round`·별칭·구조 분해로 받은 `round`). 부르는 모양과 무관하게 출처로 본다.
      return (
        parent.arguments.includes(child) &&
        /^global:Math\./.test(originName(sourceCode, parent.callee) ?? "")
      );
    default:
      return false;
  }
}

/**
 * 시험이 실제 시계로 잰 경과 시간(`Date.now() - 시작`)을 단언하면 결과가 실행기 속도에 달린다(CODING_STANDARDS.md#time).
 * 경과 시간이 계산·비교를 거쳐 단언 호출의 인자가 되면 짚는다(`expect(Date.now() - t)`, `assert.ok(Date.now() - t < 5000)`).
 * 실제 시계로 초기화·대입한 변수에서 빼는 것도 경과 시간이다(`const finished = Date.now(); expect(finished - started)`).
 * 시각을 객체 속성이나 Promise에 담았다 빼는 것(`signal.at - term.at`)은 따라가지 않는다.
 * 변수에 담은 경과 시간은 그 변수를 읽는 곳까지 따라간다. 시작 시각이 상수인 것(`Date.now() - 60_000`, 지난 시각 만들기)과
 * 객체·`new Date(...)`·다른 함수에 넘긴 값, 로그·측정값으로 남기는 것, 남은 시간(`시한 - Date.now()`), 시한 비교(`Date.now() < deadline`)는 짚지 않는다.
 * 경과 시간으로 시험의 흐름을 가르는 것(`Date.now() - t < 900 ? a : b`)은 대기 상한과 모양으로 구분되지 않아 짚지 않는다.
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
        "시험이 실제로 잰 경과 시간을 단언합니다. 결과가 실행기 속도에 달려 느린 실행기에서 깨집니다. 시한·타이머 순서는 가짜 시계(@babojubot/process/test-support의 `manualClock`)를 주입해 시험이 정하고, 그 밖에는 걸린 시간 대신 순서·상태(처리 끝 신호, 시한을 적은 진단, 시험 시한)를 단언하세요. CODING_STANDARDS.md#time",
    },
  },
  create(context) {
    const { sourceCode } = context;

    /** `node`의 값이 단언에 닿는지 위로 따라간다. 변수에 담기면 그 변수를 읽는 곳마다 다시 따라간다. */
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

    /** 실제 시계를 읽은 값인가: `Date.now()`·`performance.now()` 호출, 또는 그 호출로 초기화·대입한 적이 있는 변수. */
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

const isFunction = (node) =>
  node?.type === "ArrowFunctionExpression" ||
  node?.type === "FunctionExpression";

/** `Promise.race([...])`·`Promise.any([...])`의 한쪽으로 바로 넣은 값인가. */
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

/** `node`를 품은 가장 가까운 `new Promise(executor)`의 executor. */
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

/** 타이머 콜백이 `resolve`를 인자 없이 부르기만 하는가(`resolve` 자체, `() => resolve()`, `() => { resolve(); }`). */
function onlyWakes(callback, resolve) {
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

/** 함수 몸이 식 하나뿐이면 그 식(`() => x`, `() => { x; }`). */
function onlyExpression(callback) {
  if (!isFunction(callback)) return undefined;
  const body = callback.body;
  if (body.type !== "BlockStatement") return body;
  return body.body.length === 1 && body.body[0].type === "ExpressionStatement"
    ? body.body[0].expression
    : undefined;
}

/** 타이머 콜백이 무언가의 `abort(…)`만 부르는가(`() => cancel.abort()`, `() => { stop.abort(reason); }`). */
const onlyAborts = (callback) => methodOf(onlyExpression(callback)) === "abort";

/** 반복의 몸이 문 하나뿐이면 그 문(`for (…) x;`, `for (…) { x; }`). */
function onlyStatement(body) {
  if (body.type !== "BlockStatement") return body;
  return body.body.length === 1 ? body.body[0] : undefined;
}

// 지연(ms)을 기다리는 timers/promises 함수(Node 문서: setTimeout·setInterval, setTimeout과 같은 scheduler.wait). node:timers의
// `promises`로 꺼낸 것도 공용 판정이 timers/promises로 맞춘다.
const delayWaits = new Set([
  "module:timers/promises:setTimeout",
  "module:timers/promises:setInterval",
  "module:timers/promises:scheduler.wait",
]);
// 차례 하나만 넘기는 timers/promises 함수(Node 문서: setImmediate, setImmediate()와 같은 scheduler.yield).
const promiseTurns = new Set([
  "module:timers/promises:setImmediate",
  "module:timers/promises:scheduler.yield",
]);
// 실제 타이머 `setTimeout`(node:timers에서 가져온 것도 공용 판정이 전역으로 맞춘다).
const timeouts = new Set(["global:setTimeout"]);
// 이벤트 루프 차례 하나를 넘기는 호출: 차례 예약(node:timers·node:process에서 가져온 것도 전역으로 맞춰진다).
const turnSchedulers = new Set([
  "global:setImmediate",
  "global:queueMicrotask",
  "global:process.nextTick",
]);
/** `call`이 executor의 `resolve`로 차례 하나를 넘기는가: `setTimeout(r)`·`setTimeout(r, 0)`·`setTimeout(() => r(), 0)`·`setImmediate(r)`·`process.nextTick(r)`. */
function schedulesTurn(call, resolve, sourceCode) {
  if (call?.type !== "CallExpression") return false;
  const name = originName(sourceCode, call.callee) ?? "";
  if (timeouts.has(name)) {
    const delay = call.arguments[1];
    if (delay && !(delay.type === "Literal" && delay.value === 0)) return false;
  } else if (!turnSchedulers.has(name)) return false;
  return onlyWakes(call.arguments[0], resolve);
}

/** 문이 이벤트 루프 차례 하나를 기다리기만 하는가: `await new Promise((r) => setTimeout(r, 0))`, `await Promise.resolve()`. */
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
 * 시험이 정해진 시간만큼 잠들어 기다리면 결과가 실행기 속도에 달린다(CODING_STANDARDS.md#time).
 * 타이머가 잠든 쪽을 깨우기만 하면 기다림으로 보고 짚는다.
 * - `new Promise((r) => setTimeout(r, N))`·`setTimeout(() => r(), N)`: await하든, `.then`으로 잇든, 함수가 돌려주든(잠듦 도움 함수) 같다.
 * - `node:timers/promises`에서 가져온 것(`setTimeout`·`scheduler.wait` 등)의 호출, `.waitForTimeout(…)`(Playwright).
 * 타이머가 무언가를 하면 기다림이 아니다: 실패를 알리는 상한(`reject`·중단·kill), 값을 넘기는 타이머(가짜의 늦은 응답, 상한의 표지),
 * 가짜가 응답을 보내는 타이머, 깨어나 같은 조건을 다시 확인하는 타이머(`setTimeout(poll, N)`), 시계 주입 타이머(`clock.setTimeout`).
 * `Promise.race`·`Promise.any`의 한쪽으로 바로 넣은 타이머는 다른 쪽을 기다리는 상한이다. 지연이 0이거나 없는 것은 시간을 기다리지 않는다.
 * 그래서 표지 값으로 "아무 일도 없었다"를 확인하는 경주(`resolve("open")`)는 짚지 않는다. 다시 확인하는 반복의 상한 유무도 보지 않는다.
 *
 * 시간·횟수를 순서 신호로 쓰는 두 모양도 짚는다(CODING_STANDARDS.md#ordering).
 * - 정해진 시간 뒤 중단: `setTimeout(() => x.abort(), N)`처럼 돌려받은 타이머를 버리고 콜백이 `abort`만 부르는 것. 상대가 그때쯤 어떤
 *   분기에 들어갔으리라 보고 중단하므로, 늦으면 그 분기를 거치지 않고 통과한다. 타이머를 담아 두는 상한(`const t = setTimeout(…)`·
 *   `clearTimeout(t)`)과 kill·reject는 짚지 않는다.
 *   중단 시한(`AbortSignal.timeout(N)`)을 넘긴 호출이 그 시한의 이유(`TimeoutError`·`AbortError`)로 거절되기를 기대하는 것
 *   (`await expect(start(AbortSignal.timeout(200))).rejects.toMatchObject({ name: "TimeoutError" })`, `assert.rejects(…, 이유)`)도
 *   같다. 시한이 오기 전에 그 분기에 들어가리라 보고 중단 시점을 시간으로 맞춘다. 같은 파일에서 그 시한을 담은 `const`와 옵션
 *   객체의 속성(`{ signal: AbortSignal.timeout(N) }`)도 본다. 다른 이유의 거절이나 성공을 기다리는 상한은 짚지 않는다.
 * - 정해진 횟수만큼 차례 넘기기: `for (…) await new Promise((r) => setTimeout(r, 0))`처럼 반복의 몸이 이벤트 루프 차례를 기다리기만
 *   하는 것(`setTimeout(r)`·`setImmediate(r)`·`queueMicrotask(r)`·`process.nextTick(r)`·`Promise.resolve()`), 그런 기다림을
 *   두 번 이상 잇달아 쓰는 것. 수를 세어 끝나는 `while`·`do…while`(조건이 숫자 리터럴과 견주는 변수를 반복이 늘리거나 줄이고, 몸은
 *   차례 기다림과 그 변수 세기뿐)도 같다. 끝없는 반복(`while (true)`·`for (;;)`)이 그런 조건으로 빠져나가는 것(`if (++i > 3) break;`)도
 *   같다. 처리에 차례가 더 걸리면 끝나기 전에 본다. 조건을 다시 확인하는 `while`·`do…while`과
 *   도움 함수를 부르는 반복은 짚지 않는다.
 */
// 중단 시한이 낸 거절의 이름.
const abortNames = /TimeoutError|AbortError/;
/** 기대하는 거절이 중단 시한의 이유인가: 그 이름을 담은 글자·정규식, 그런 값을 속성으로 둔 객체(`{ name: "TimeoutError" }`). */
function namesAbort(node) {
  if (node.type === "Literal")
    return abortNames.test(String(node.regex?.pattern ?? node.value));
  return (
    node.type === "ObjectExpression" &&
    node.properties.some((p) => p.type === "Property" && namesAbort(p.value))
  );
}

const relations = new Set(["<", "<=", ">", ">=", "!==", "!="]);
/** `node`가 `name` 변수를 늘리거나 줄이는가: `i++`·`--i`·`i += 1`·`i -= 1`. */
const steps = (node, name) =>
  (node?.type === "UpdateExpression" &&
    node.argument.type === "Identifier" &&
    node.argument.name === name) ||
  (node?.type === "AssignmentExpression" &&
    (node.operator === "+=" || node.operator === "-=") &&
    node.left.type === "Identifier" &&
    node.left.name === name);
/**
 * 반복 조건이 수를 세는 변수와 숫자 리터럴의 비교면 그 변수 이름과, 조건 안에서 그 변수를 늘리거나 줄이는지(`left-- > 0`).
 * 아니면 undefined.
 */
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

/** 인자가 옵션 객체면 그 객체: 그 자리에 쓴 객체, 그런 객체를 담은 `const`. */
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
        "정해진 시간 뒤에 중단합니다. 상대가 그때쯤 기다리는 분기에 들어갔으리라는 가정이라, 늦거나 빠르면 그 분기를 거치지 않고 통과하거나 맞는 제품에서 실패합니다. 상대가 그 분기에 들어갔다는 신호(실행 활동의 진행 문구, 가짜 프로그램이 받은 요청, 붙잡은 gate에 도착)를 받은 뒤 중단하세요. 상한으로 쓰는 타이머는 담아 두고 clearTimeout으로 풉니다. CODING_STANDARDS.md#ordering",
      turns:
        "이벤트 루프 차례를 정해진 횟수만큼 넘기고 처리가 끝났다고 봅니다. 처리에 차례가 더 걸리면 끝나기 전에 보고, '아무 일도 없었다'는 확인이 거짓으로 통과합니다. 처리 끝 신호(요청 시작·완료, 응답, 진행 문구)를 기다리거나, 가짜 타이머를 남은 것이 없을 때까지 돌리세요(vi.runAllTimersAsync). CODING_STANDARDS.md#ordering",
      fixed:
        "시험이 정해진 시간만큼 잠들어 기다립니다. 잠든 시간은 신호가 아니어서 느린 실행기에서는 기다리던 일이 아직 끝나지 않습니다. 상태·준비 줄·처리 끝 신호를 vi.waitFor·expect.poll·공용 상한(eventually·leadRun·pageLoad)으로 기다리고, 타이머 순서는 시계를 주입해(manualClock·가짜 타이머) 시험이 정하세요. CODING_STANDARDS.md#time",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const report = (node) => context.report({ node, messageId: "fixed" });
    const loop = (node) => {
      if (waitsOneTurn(onlyStatement(node.body), sourceCode))
        context.report({ node, messageId: "turns" });
    };
    /**
     * 수를 세어 끝나는 반복의 몸이 차례 기다림과 그 변수 세기뿐이면 짚는다. 세는 조건은 반복 조건(`while (turn < 3)`)이거나, 끝없는
     * 반복(`while (true)`·`for (;;)`)의 몸에서 수를 세는 조건으로 빠져나가기(`if (++turn > 3) break;`)다.
     */
    const countedLoop = (node) => {
      const body =
        node.body.type === "BlockStatement" ? node.body.body : [node.body];
      /** `if (세는 조건) break;`면 그 세는 조건. */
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
    /** 차례 넘기기를 잇달아 쓴 문 목록. 이어진 묶음마다 처음 문에서 한 번 알린다. */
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
    /** 전역 `AbortSignal.timeout(…)`이 돌려준 값인가(별칭으로 부른 것, 그 값을 담은 변수 포함). 호출 결과의 출처는 끝에 `()`가 붙는다. */
    const timedSignal = (node) =>
      comesFrom(sourceCode, node, "global:AbortSignal.timeout()");
    const optionsObject = (argument) => optionsObjectOf(sourceCode, argument);
    /** 호출이 중단 시한을 받는가: 인자 자체이거나 옵션 객체(그것을 담은 `const` 포함)의 속성 값. */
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
    /** 호출이 중단 시한의 이유(`TimeoutError`·`AbortError`)로 거절되기를 기대하는가: `expect(call).rejects.…(이유)`, `assert.rejects(call, 이유)`. */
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
      // node:assert의 rejects(별칭·구조 분해·이름 있는 가져오기 포함). 출처로 본다.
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
        // `page.waitForTimeout(…)`·`page["waitForTimeout"](…)`(Playwright).
        if (memberName(callee) === "waitForTimeout") return report(node);
        // 지연을 기다리는 timers/promises 함수(Node 문서: setTimeout·setInterval·scheduler.wait). 출처로 본다.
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

/** `node`가 `x.<이름>(…)` 호출이면 그 이름. */
const methodOf = (node) =>
  node?.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  !node.callee.computed &&
  node.callee.property.type === "Identifier"
    ? node.callee.property.name
    : undefined;
const positions = new Set(["first", "last", "nth"]);
const queries = /^(getBy[A-Z][A-Za-z]*|locator)$/;
// 접근성 이름이나 글자로 찾는 검색.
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
/** 이름·글자로 걸러 찾는 단계인가: `getByText(…)`·`getByRole(r, { name })`·`.filter({ hasText })` 등. */
function matchesByName(call) {
  const method = methodOf(call);
  return (
    nameQueries.has(method) ||
    (method === "getByRole" && hasOption(call.arguments[1], "name")) ||
    (method === "filter" && hasOption(call.arguments[0], "hasText"))
  );
}

/**
 * E2E가 대상을 화면 전체나 순서로 찾으면 같은 문구가 다른 영역에 생길 때 다른 요소를 잡거나 여럿이 잡힌다(CODING_STANDARDS.md#ui).
 * 세 모양을 짚는다. 페이지인지는 타입(Playwright `Page`)으로 가린다.
 * - 화면 전체에서 글자로 찾기: `page.getByText(…)`.
 * - 화면 전체에서 찾은 것 중 순서로 고르기: `page.getByRole(…)[.filter(…)·.and(…)].first()`·`.last()`·`.nth(…)`.
 * - 이름·글자로 찾은 것 중 순서로 고르기(영역 안이어도): `area.getByText(…).first()`, `getByRole(r, { name }).nth(i)`, `.filter({ hasText }).first()`.
 * 영역·대화상자·조작 요소를 페이지에서 찾는 것, 이름 없는 목록 항목을 순서로 고르는 것(순서 확인), `a.or(b).first()`(둘 중 먼저 뜨는 것)는 짚지 않는다.
 * 변수에 담은 locator는 따라가지 않는다. 화면에 하나뿐인지(오류·상태 안내, 이동 주소)는 판단이 필요해 CODING_STANDARDS.md에 둔다.
 */
const noPageWideLocator = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow finding an E2E target by text on the whole page or by position among page-wide or same-name matches",
      // 페이지·locator인지 타입으로 가린다. 타입 정보가 없으면 아무것도 짚지 않는다.
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      pageText:
        "화면 전체에서 글자로 대상을 찾습니다. 같은 글이 대화 목록·활동·알림 같은 다른 영역에 생기면 다른 요소를 잡거나 여럿이 잡혀 실패합니다. 그 조직·대화·영역 locator(영역 이름, 조직 ID로 고른 locator) 안에서 찾고, 기다릴 대상은 동작이 새로 만든 ID로 찾으세요. CODING_STANDARDS.md#ui",
      pagePosition:
        "화면 전체에서 찾은 여러 요소 중 순서(first·last·nth)로 하나를 고릅니다. 화면이 바뀌면 다른 요소를 고릅니다. 그 영역 locator 안에서 하나만 맞게 찾고, 동작이 새로 만든 것은 그 ID로 찾으세요. CODING_STANDARDS.md#ui",
      namePosition:
        "이름·글자로 찾은 요소가 여럿이라 순서(first·last·nth)로 고릅니다. 이번 동작의 것인지 가리지 못해, 앞서 있던 같은 이름을 잡고 기다리지 않고 통과할 수 있습니다. 동작이 새로 만든 ID(data 속성, 주소)로 하나만 고르거나 그 영역 안으로 좁히세요. 순서 자체를 확인할 때는 이름 없이 목록 항목을 순서로 고르세요. CODING_STANDARDS.md#ui",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program)
      throw new Error(
        "tests/no-page-wide-locator needs type information (parserOptions.projectService)"
      );
    /** Playwright `Page` 값인가. */
    const isPage = (node) =>
      services.getTypeAtLocation(node).getSymbol()?.getName() === "Page";
    return {
      CallExpression(node) {
        const method = methodOf(node);
        if (method === "getByText" && isPage(node.callee.object))
          return context.report({ node, messageId: "pageText" });
        if (!positions.has(method)) return;
        // 고르기 직전의 거르기(`filter`·`and`)를 건너 찾은 단계까지 내려간다.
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

// 화면 상태를 한 번 읽는 메서드와, 그 상태를 다시 시도하며 기다리는 web-first 단언.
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
// 읽은 값이 바뀌지 않고 단언까지 가는 형변환 함수(`Number(await count())`).
const conversions = ["global:Number", "global:String", "global:Boolean"];

/** 점·문자열 대괄호로 쓴 속성 이름(`x.a`·`x["a"]`). */
function memberName(member) {
  if (member.type !== "MemberExpression") return undefined;
  if (!member.computed) return member.property.name;
  return member.property.type === "Literal" &&
    typeof member.property.value === "string"
    ? member.property.value
    : undefined;
}

/** 읽은 값이 그대로(또는 꺼내·바꿔) 다음 식으로 가는 자리: 기다림, 부정·비교, 단언, `?? ""`, `.trim()`·`.length`, `Number(…)`. */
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

/** `return` 문·화살표 함수의 식 몸이 속한 함수. */
function returningFunction(node) {
  if (node.type === "ArrowFunctionExpression") return node;
  for (let parent = node.parent; parent; parent = parent.parent)
    if (isFunction(parent) || parent.type === "FunctionDeclaration")
      return parent;
  return undefined;
}

/** `value`가 다시 시도하는 자리에 넘겨지는가: `expect.poll(value)`·`expect(value).toPass()`. */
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

/**
 * `node`를 품은 가장 가까운 다시 시도하는 함수. 그 자리에 바로 넘긴 함수(`expect(async () => …).toPass()`)와, 이름을 붙여
 * 넘긴 같은 파일의 함수(`const check = async () => …; await expect(check).toPass()`)를 본다.
 */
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

/** `call`이 단언의 대상 자리 `expect(x)`·`expect.soft(x)`이고 `child`가 그 x인가. */
function assertionSubject(call, child, sourceCode) {
  if (call.type !== "CallExpression" || call.arguments[0] !== child)
    return false;
  const { callee } = call;
  return (
    isExpect(sourceCode, callee) || isExpectMethod(sourceCode, callee, "soft")
  );
}

/**
 * E2E가 화면 상태를 한 번 읽어(`await locator.isChecked()`·`getAttribute`·`count`·`textContent` 등) 그 값을 단언하면, 읽는
 * 순간 화면이 아직 바뀌지 않았을 때 실패하고 바뀌기 전의 값을 읽어 통과하기도 한다(CODING_STANDARDS.md#ui).
 * 읽은 값이 기다림·부정·비교·꺼내기(`.trim()`)·형변환을 거쳐 `expect(…)`의 대상이 되면 짚고, 변수에 담으면 그 변수를 읽는 곳까지,
 * 같은 파일의 이름 있는 함수가 돌려주면 그 함수를 부른 곳까지 따라간다. Playwright `Locator`·`Page`인지는 타입으로 가리므로 같은
 * 이름의 다른 메서드는 보지 않는다.
 * 읽은 값을 기대값 자리에 두는 것(`toBeChecked({ checked: !before })`, 동작 전에 읽은 ID)과 흐름을 가르는 것(`if`), 다시 시도하는
 * 함수(`expect.poll`·`expect(fn).toPass()`) 안에서 읽고 단언하는 것은 짚지 않는다. 객체·배열에 담았다 꺼내는 값, 다른 파일의 함수가 돌려준 값, `evaluate`로 읽은 값은 따라가지 않는다.
 */
const noOneShotUiRead = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow asserting a UI state read once from a Playwright locator instead of a retrying web-first assertion",
      // 페이지·locator인지 타입으로 가린다. 타입 정보가 없으면 아무것도 짚지 않는다.
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      once: "화면 상태를 {{method}}()로 한 번 읽어 단언합니다. 읽는 순간 화면이 아직 바뀌지 않았으면 실패하고, 바뀌기 전의 값을 읽어 통과하기도 합니다. 다시 시도하며 기다리는 web-first 단언(`await expect(locator).{{matcher}}(…)`)이나 `expect.poll`로 확인하세요. 동작 전후의 순간 값을 비교하는 것이 계약이면 읽은 값은 기대값 자리에 둡니다(`toBeChecked({ checked: !before })`). CODING_STANDARDS.md#ui",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const services = sourceCode.parserServices;
    if (!services?.program)
      throw new Error(
        "tests/no-one-shot-ui-read needs type information (parserOptions.projectService)"
      );
    const typeName = (node) =>
      services.getTypeAtLocation(node).getSymbol()?.getName();

    /**
     * `node`의 값이 단언 대상에 닿는지 위로 따라간다. 변수에 담기면 그 변수를 읽는 곳마다, 함수가 돌려주면 그 함수를 부른 곳마다
     * 다시 따라간다. `origin`은 값을 얻는 자리(읽기 또는 도움 함수 호출)다. 그 자리와 단언이 함께 다시 시도하는 함수
     * (`expect.poll`·`toPass`) 안에 있으면 다시 읽으므로 한 번 읽기가 아니다. `then`에 넘긴 처리기는 읽은 값을 첫 매개변수로 받는다.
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
        // 읽은 값을 돌려주는 같은 파일의 도움 함수(`const idOf = (l) => l.getAttribute("id")`)는 그 호출을 읽기로 본다.
        if (
          parent.type === "ReturnStatement" ||
          (parent.type === "ArrowFunctionExpression" && parent.body === child)
        )
          return callsReach(returningFunction(parent), seen);
        // `read().then((n) => expect(n)…)`: 읽은 값은 처리기의 첫 매개변수(구조 분해한 이름들 포함)로 간다.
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

    /** 함수를 부른 곳마다 그 결과가 단언 대상에 닿는지 본다. */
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

/** `identifier`가 가리키는 변수. 선언 없는 전역(설정한 전역 포함)이면 undefined. */
function bindingOf(sourceCode, identifier) {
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

/** `outer`가 `inner`를 품는가. */
const contains = (outer, inner) =>
  outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1];

/** 함수의 이름 변수(`function f`·`const f = …`). 이름 없이 넘긴 함수면 undefined. 이름 따라가기를 쓰는 규칙이 함께 쓴다. */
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

/** 함수 몸(안에 정의한 함수는 빼고)의 노드를 `found`에 넘긴다. */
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

/**
 * `call`이 Node의 `process.kill`인가. 이름이 아니라 출처로 본다(공용 판정 `originOf`): 전역 `process`, `node:process`에서 가져온
 * `process`·`kill`(다른 이름으로 가져와도), 그 별칭. 같은 이름의 지역 값(`const process = fake`)은 아니다.
 */
function processKill(call, sourceCode) {
  // node:process에서 가져온 것도 공용 판정이 전역 process로 맞춘다.
  return comesFrom(sourceCode, call.callee, "global:process.kill");
}

/** 동기로 던지는 정리: `process.kill`(대상이 이미 사라지면 ESRCH)과 이름이 `Sync`로 끝나는 호출(`fs.rmSync`·`chmodSync` 등). */
function throwsSync(call, sourceCode) {
  const { callee } = call;
  const name =
    callee.type === "Identifier"
      ? callee.name
      : callee.type === "MemberExpression" && !callee.computed
        ? callee.property.name
        : undefined;
  // process.kill은 출처로(별칭·구조 분해 포함), `…Sync`는 이름의 모양으로 본다.
  return (
    processKill(call, sourceCode) || (name !== undefined && /Sync$/.test(name))
  );
}

/**
 * 시험의 `finally`에서 정리가 실패하면 그 오류가 시험의 원래 실패를 가리고, 앞 정리가 실패하면 뒤 정리를 건너뛴다
 * (CODING_STANDARDS.md#cleanup). 두 모양을 짚는다.
 * - `finally` 안의 기다림(`await`·`for await`). 하나뿐이어도, 끝나기만 하는 기다림이어도 짚는다. 이 모양이 남으면 실패할 수
 *   있는 새 정리가 그것을 따라 한다. 정리는 자원을 잡기 전에 시험의 소유자(`testFolders`·`withOwner`)에 등록한다(`onTestFinished`도 같은 자리).
 * - `finally` 안에서 `try…catch` 밖에 둔 동기 `process.kill`과 `*Sync` 호출. 살아 있는지 먼저 확인해도 그 사이에 끝날 수 있다.
 * `finally` 안에 정의한 함수의 몸은 따로 돈다고 보고 보지 않는다. 기다리지 않는 다른 호출(`clearTimeout`·`mockRestore`·`child.kill`)은
 * 던지는지 모양으로 알 수 없어 짚지 않는다.
 */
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
        "finally에서 정리를 기다립니다. 정리가 실패하면 그 오류가 시험의 원래 실패를 가리고, 앞 정리가 실패하면 뒤 정리를 건너뛰어 프로그램·폴더가 남습니다. 자원을 잡은 직후 정리를 등록하세요: Vitest는 onTestFinished, node:test·Playwright·개발 도구는 withOwner(@babojubot/process/test-cleanup)의 소유자로 얻기. 등록한 정리는 역순으로 모두 돌고 그 실패는 원래 실패와 함께 보고됩니다. 앞 단계가 끝나야 하는 정리(프로그램을 끈 뒤 그 폴더 지우기)는 한 등록 안에 차례로 두고, 서로 무관한 단계는 attemptAll로 모두 시도하세요. CODING_STANDARDS.md#cleanup",
      thrown:
        "finally에서 던질 수 있는 동기 정리(process.kill·*Sync)를 부릅니다. 대상이 이미 끝났거나 지우기가 실패하면 그 오류가 시험의 원래 실패를 가리고 뒤 정리를 건너뜁니다. 이미 사라진 대상만 넘어가는 끄기 함수(killAndWait 등)를 쓰고, 정리는 자원을 잡은 직후 onTestFinished로 등록하거나 withOwner(@babojubot/process/test-cleanup)의 소유자로 얻으세요. CODING_STANDARDS.md#cleanup",
    },
  },
  create(context) {
    const reported = new Set();
    /**
     * `node`가 함수 경계를 넘지 않고 닿는 `finally` 블록. `guardable`이면 그 사이의 `try…catch` 본문 안은 지킨 것으로 보고 넘긴다.
     */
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

/**
 * 시험 함수의 출처. 공용 판정이 같은 값을 한 이름으로 맞춘다(#266 리뷰 SPEC-5): Playwright의 `test`(기본 내보내기 포함), vitest의
 * `test`(`it`은 같은 함수), node:test 모듈 자체(기본 내보내기·`test`·`it`이 모두 그 함수).
 */
const testFunctions = new Set([
  "module:@playwright/test:test",
  "module:vitest:test",
  "module:node:test:",
]);

/**
 * 출처가 시험 함수 값인가: 위 시험 함수, 저장소 지원 파일이 넓혀 내보낸 `test`·`…Test`(상대 경로나 패키지 이름으로 가져온 것),
 * 그것을 `extend(…)`한 값(출처 끝의 `extend()`). `global`이면 선언 없는 전역(Vitest globals와 다른 파일이 둔 `…Test`)도 받는다.
 * 판정은 출처의 이름(전역 이름·모듈의 속성)으로 한다. 별칭의 지금 이름은 보지 않는다(#266 리뷰 SPEC-7).
 */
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
/**
 * 출처가 `names` 중 하나의 hook이면 그 이름: 선언 없는 전역 hook(Vitest globals), vitest·node:test 모듈의 hook, 시험 함수 값의 hook
 * (`test.afterEach`). 모두 출처의 이름으로 본다(다른 이름으로 가져오기·별칭·구조 분해 포함, 같은 이름의 지역 함수는 아님).
 */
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

// 여러 자원을 함께 정리하는 hook: 시험마다(`afterEach`), 파일·describe마다(`afterAll`, node:test의 `after`). 자원 하나를 잡은
// 직후 등록하는 정리(`onTestFinished`·`t.after`·`defer`)는 그 자원의 단계를 차례로 잇는 자리라 보지 않는다.
const sharedHookNames = new Set(["afterEach", "afterAll", "after"]);

/** `call`이 공용 정리 hook을 부르는가(`hookOf`). */
const sharedHook = (call, sourceCode) =>
  hookOf(
    originOf(sourceCode.getScope(call.callee), call.callee),
    sharedHookNames
  ) !== undefined;

/** `identifier`가 같은 파일에 하나만 정의하고 다시 대입하지 않는 함수를 가리키면 `{ fn, variable }`. */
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

// 정리로 보는 호출 이름: 닫기·끄기·풀기·지우기.
const cleanupNames =
  /^(close|dispose|destroy|end|release|terminate|cleanUp|cleanup|stop[A-Z]?\w*|remove[A-Z]?\w*|kill[A-Z]?\w*)$/;
/**
 * 기다리는 값이 정리인가: 정리 호출(`server.close()`·`t?.close()`·`removeFolder(dir)`), 반복 변수의 호출(`cleanup()`),
 * 정리 호출 하나만 하는 Promise(`new Promise((r) => server.close(r))`).
 */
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
  // 출처가 확인된 정리 도구는 부르는 모양·이름과 무관하게 정리다(#266 리뷰 SPEC-9). 이름 휴리스틱은 그 밖의 정리를 넓게 잡는다.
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

/** removeFolder가 있는 파일(@babojubot/process/remove-folder). */
const removeFolderFile = "packages/process/src/remove-folder";
/**
 * 기다리는 값이 공용 폴더 지우기(`removeFolder(dir)`)인가. 이름이 아니라 출처로 본다(#266 리뷰 SPEC-7): 다른 이름으로 가져오기·
 * 별칭·모듈 객체의 속성이어도 같고, 같은 이름의 지역 함수는 아니다. 모듈은 대상 파일로 판정한다(`targetOf`).
 */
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
/**
 * `node`의 실패가 어디로 가는지 `fn`까지 올라가며 본다. `guard`: 실패를 받는 가장 가까운 try(본문에 둔 것, catch가 있는 것).
 * `inLoop`: 그 try 안쪽(try가 없으면 `fn` 안)의 반복문 안이다. 한 번 실패하면 남은 차례를 건너뛴다. `loopVariables`: 지나는 반복 변수.
 */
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
/** `parent`의 문 목록에서 `child` 뒤(`until` 앞까지)에 무조건 끝내는 문(return·throw)이 있는가. */
function endsAfter(parent, child, until) {
  const list = statementsOf(parent);
  if (!list) return false;
  const to = until === undefined ? list.length : list.indexOf(until);
  return list.slice(list.indexOf(child) + 1, to).some(ends);
}
/** `a`가 끝난 뒤 `b`가 돌 수 있는가. 같은 if·삼항의 다른 갈래거나, `a`에서 `b`로 가는 길에 return·throw가 먼저 있으면 아니다. */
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

/**
 * `awaits`(`fn` 안의 기다림, 순서대로) 중 실패하면 뒤 정리를 건너뛰는 첫 정리. 짚을 것이 없으면 undefined.
 * - try 밖: 정리를 기다린 뒤 다른 기다림이 이어지거나, 정리를 반복문 안에서 기다린다(`skipped`).
 * - try 안(catch가 있는 것): 같은 try 본문에 정리 기다림이 더 이어지거나, 그 try가 정리 반복문 전체를 감싼다(`caught`).
 * 끄기 뒤에 폴더 지우기만 이어지면 짚지 않는다. 그 폴더를 쓰는 프로그램을 끈 뒤에 지우는 순서로, 끄기가 실패하면 폴더를 남기는 것이 맞다.
 */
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

/** `fn` 몸 안의 await(안쪽 함수의 것은 뺌), 순서대로. `forAwait`면 `for await` 반복문도 넣는다(그 반복도 매번 기다린다). */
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

/**
 * `block`(함수·`finally`·`catch`의 몸) 안의 기다림 중 실패하면 뒤 정리를 건너뛰는 첫 정리(`{ node, messageId }`). 없으면 undefined.
 * 제품 코드·스크립트의 정리 연쇄 규칙(scripts/eslint-product-rules.mjs `no-cleanup-chain`)이 이 판정을 그대로 쓴다. `context`는 규칙의
 * context다(가져온 경로를 그 파일 기준으로 푼다).
 */
export const skippedCleanupIn = (block, context) =>
  firstSkipped(block, awaitsIn(block), context);

/**
 * `block` 안에서 던질 수 있는 동기 정리(`process.kill`·`*Sync`, `no-cleanup-in-finally`와 같은 판정)가 실패하면 건너뛰는 뒤 정리가
 * 있는 첫 정리(`{ node, messageId }`). 정리 중 하나 이상이 동기인 연쇄만 본다(기다린 정리끼리는 `skippedCleanupIn`이 본다).
 * - try 밖: 동기 정리 뒤에 다른 정리(동기 정리·기다린 정리 호출)가 이어지거나, 기다린 정리 뒤에 동기 정리가 이어지거나, 동기 정리를
 *   반복문 안에서 부른다(`skipped`).
 * - 블록 안 try(catch가 있는 것) 본문: 같은 본문에 그런 정리가 이어진다(`caught`).
 * 블록 안에 정의한 함수(`continueAfterFailure(() => rmSync(…))` 등)의 몸은 따로 돈다고 보고 보지 않는다. `context`는 규칙의
 * context다(가져온 경로를 그 파일 기준으로 푼다).
 */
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

/**
 * 공용 정리 hook이 정리를 차례로 기다리면 앞 정리가 실패한 순간 hook이 끝나 뒤 자원(listener·폴더·서버)이 남는다
 * (CODING_STANDARDS.md#cleanup). hook 함수 안(안에 정의한 함수는 빼고)의 모양을 짚는다.
 * - 정리 호출을 기다린 뒤에 다른 기다림이 있다(`await t.close(); await model.close();`).
 * - 반복문 안에서 정리 호출을 기다린다(`for (const cleanup of cleanups) await cleanup();`). 한 번 실패하면 남은 차례를 건너뛴다.
 * - 실패를 catch로 모아도, 한 try 본문에 정리 기다림이 둘 이상이거나(`try { await a.close(); await b.close(); } catch …`) try가
 *   정리 반복문 전체를 감싸면(`try { for (…) await close(); } catch …`) 앞 정리가 실패한 순간 catch로 넘어가 뒤 정리를 건너뛴다.
 * 정리마다 따로 catch하는 모양, 반복의 차례마다 catch하는 모양, 서로 다른 갈래(if·else)의 정리, return·throw 뒤의 문은 짚지 않는다.
 * 정리인지는 호출 이름(닫기·끄기·지우기), 반복 변수, 정리 하나만 하는 Promise로 본다.
 * 같은 규칙을 두 자리에 더 건다. 한 자리에서 하나만 알린다.
 * - hook이 부르는(또는 hook으로 넘긴) 같은 파일 함수 한 단계. 그 함수를 hook만 부르고 다시 대입하지 않을 때만 본다. 다른 곳에서도
 *   부르는 함수는 호출마다 자원·순서가 달라 그 함수만 보고 판단하지 않는다.
 * - `@playwright/test`의 `test.extend` fixture에서 `use`(두 번째 매개변수)를 기다린 뒤의 정리.
 * 훅과 `test`는 이름이 아니라 출처로 가린다(같은 이름의 지역 함수는 hook이 아니다). 그 밖에 앞 단계가 끝나야 안전한 단계인지는 모양으로
 * 알 수 없어 한 단계로 묶어 등록하게 한다.
 */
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
        "정리 hook·fixture가 정리를 차례로 기다립니다. 앞 정리가 실패하면 거기서 끝나 뒤 자원(서버·listener·폴더)이 남습니다. 자원을 잡은 직후 onTestFinished(Vitest)로 각각 등록하거나 withOwner의 소유자로 얻거나, 서로 무관한 단계는 attemptAll(@babojubot/contracts)로 모두 시도하세요. 앞 단계가 끝나야 안전한 단계(프로그램을 끈 뒤 그 폴더 지우기)는 folderCleanup(…).own(…)에 맡기거나 attemptAll의 한 단계 안에 차례로 둡니다. CODING_STANDARDS.md#cleanup",
      caught:
        "정리 hook·fixture가 정리 여러 개를 한 try…catch로 감쌉니다. 앞 정리가 실패하면 catch로 넘어가, 실패는 모아도 같은 try의 뒤 정리(반복이면 남은 차례)를 건너뛰어 뒤 자원이 남습니다. 서로 무관한 단계는 attemptAll(@babojubot/contracts)로 모두 시도하거나 자원을 잡은 직후 onTestFinished(Vitest)로 각각 등록하거나 withOwner의 소유자로 얻고, 직접 모으려면 정리마다(반복이면 차례마다) catch를 두세요. 앞 단계가 끝나야 안전한 단계(프로그램을 끈 뒤 그 폴더 지우기)는 folderCleanup(…).own(…)에 맡깁니다. CODING_STANDARDS.md#cleanup",
    },
  },
  create(context) {
    const { sourceCode } = context;
    /** 공용 정리 hook이 받은 함수와 hook 호출. */
    const hooks = [];
    /** fixture 함수와 그것이 `use`를 기다린 곳. */
    const fixtures = [];
    /** hook이 받은 함수: 그 자리의 함수, 또는 같은 파일 함수의 이름(`afterAll(finish)`). */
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
    /** hook이 부르는 같은 파일 함수 중 hook만 부르는 것. */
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
        // 시험 함수 값의 extend(…)가 fixture를 받는다. 출처로 본다(별칭·구조 분해로 받아도 같다).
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

/** catch 몸(안에 정의한 함수는 빼고)이 던질 수 있는가: throw 문이 있다. */
function rethrows(handler) {
  let found = false;
  walkBody(handler.body, (node) => {
    if (node.type === "ThrowStatement") found = true;
  });
  return found;
}

/**
 * try 블록(안에 정의한 함수는 빼고)에서 실패가 이 try의 catch로 오는 `process.kill` 호출들. 안쪽 try의 catch가 받는 것은 빼되,
 * 그 catch가 다시 던질 수 있으면(`if (code !== "ESRCH") throw error`) 넣는다. 안쪽 catch·finally에서 부르는 것은 넣는다.
 */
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

/** `call`이 `console`의 메서드 호출(`console.warn(…)`, node:console에서 가져온 `warn(…)`·모듈 객체도 전역 console로 맞춰짐)인가. */
const consoleCall = (call, sourceCode) =>
  call?.type === "CallExpression" &&
  /^global:console\.[^.]+$/.test(originName(sourceCode, call.callee) ?? "");

/** `node`가 같은 함수 안에서 console 호출의 인자 안(몇 겹이든)에 있는가(`` console.warn(`${codeOf(error)}`) ``). */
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

/**
 * catch가 받은 오류를 읽는 자리가 console에 남기거나 `void`로 버리기만 하는가(`console.warn(error)`·`` `${error.message}` ``·`void error`).
 * console에 남기는 글 안에서는 다른 호출로 읽어도(`codeOf(error)`) 로그로만 남긴 것이다.
 */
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

/** catch의 문이 로그 남기기·`void` 버리기·상수 반환·빈 문뿐인가. */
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

/**
 * `process.kill`의 실패를 오류 코드를 보지 않고 넘기면 권한·I/O 오류가 "이미 끝남"으로 숨는다(CODING_STANDARDS.md#cleanup).
 * 남은 프로그램의 폴더를 지우거나, 끄지 못한 프로그램을 끈 것으로 본다. `process.kill`을 부르는 try의 catch가 오류를 받지
 * 않거나 받은 오류를 읽지 않으면 짚고, 읽어도 console에 남기거나 `void`로 버리기만 하고 상수를 돌려주거나 그대로 끝나면 짚는다.
 * 안쪽 try의 catch가 받는 `kill`은 바깥 catch 탓으로 보지 않고, 안쪽 catch가 다시 던지면 바깥 catch도 본다.
 * `process.kill`은 이름이 아니라 출처로 본다(`node:process`에서 다른 이름으로 가져온 `kill`도, 같은 이름의 지역 `process`는 아니다).
 * 신호 0(살아 있는지 확인)과 다른 신호(끄기)를 나눠 알린다.
 */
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
        '신호 0의 실패를 오류 코드를 보지 않고 넘깁니다(로그만 남기고 넘겨도 같습니다). 권한 거부(EPERM)·I/O 오류까지 "프로세스가 끝났다"로 숨어, 남은 프로그램의 폴더를 지우거나 멈춤 확인이 일찍 통과합니다. processAlive(@babojubot/process/test-cleanup)를 쓰세요. "프로세스 없음"(ESRCH)만 끝난 것으로 보고 다른 실패는 pid·원인과 함께 던집니다. CODING_STANDARDS.md#cleanup',
      signal:
        '끄는 신호의 실패를 오류 코드를 보지 않고 넘깁니다(로그만 남기고 넘겨도 같습니다). 권한 거부(EPERM) 같은 실패까지 "이미 끝났다"로 숨어 프로그램이 남습니다. killUnlessGone(@babojubot/process/test-cleanup)을 쓰세요. 이미 끝난 대상(ESRCH)만 넘어가고 다른 실패는 pid·신호·원인과 함께 던집니다. CODING_STANDARDS.md#cleanup',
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

/**
 * Node 서버를 만드는 출처: net·http·https·tls의 `createServer`·`new Server`, http2의 `createServer`·`createSecureServer`. 모두
 * net.Server를 이어받아 `close(callback)`가 닫기 실패를 콜백의 첫 인수로 알린다(Node 문서 net·tls·http·https·http2).
 */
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

/**
 * 값이 Node 서버(net·http·https·tls·http2, `serverMakers`)인지 출처로 본다. 타입 정보 없이 같은 파일 안에서 확인할 수 있는 범위만 따라간다:
 * `createServer(…)`·`new Server(…)`(그 모듈에서 가져온 것), `net.Server` 같은 타입 표기, 그 값을 담은 변수·배열·객체 속성,
 * 배열을 도는 반복 변수와 `map` 같은 콜백의 매개변수, 그 값을 돌려주는 같은 파일 함수. 돌려받는 값은 `SERVER`, 배열은 `{ element }`,
 * 객체는 `{ property(name) }`.
 */
function serverShapes(sourceCode) {
  const visiting = new Set();
  /** 서버 모듈의 `Server` 타입 표기(`Server`·`net.Server`). 왼쪽 이름의 출처로 본다. */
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

/** `close`의 콜백이 오류를 버리고 Promise를 이행하는가: `resolve` 자체이거나, 오류를 받지 않거나 읽지 않고 `resolve`를 부른다. */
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

/**
 * Node 서버의 `close(callback)`는 닫기 실패(이미 닫힘·열린 적 없음)를 콜백의 첫 인수로 알린다. 전역 Promise의 `resolve`를 그대로
 * 넘기거나(`new Promise((r) => server.close(r))`) 오류를 읽지 않고 `resolve`를 부르면 Promise가 이행해, 정리 등록 도우미
 * (onTestFinished·attemptAll·withOwner)가 닫기 실패를 보고하지 못한다(CODING_STANDARDS.md#cleanup).
 * 오류 계약을 아는 Node 서버(net·http·https)만 본다: 같은 파일에서 출처를 확인할 수 있는 값(`serverShapes`). 성공만 알리는 다른
 * `close` 콜백(dgram 소켓 등)과 출처를 모르는 값은 짚지 않는다.
 */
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
        "서버 닫기의 실패를 버립니다. Node 서버의 close는 실패(이미 닫힘·열린 적 없음)를 콜백의 첫 인수로 알리는데, 그 콜백이 resolve이거나 오류를 읽지 않고 resolve를 부르면 Promise가 이행해 정리 실패가 보고되지 않습니다. close((error) => (error ? reject(error) : resolve()))로 거절하세요. 서버 여러 개를 닫으면 하나가 실패해도 나머지를 닫게 attemptAll(@babojubot/contracts)의 단계로 나누거나 서버마다 onTestFinished로 등록합니다. CODING_STANDARDS.md#cleanup",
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

/** 시험 함수 이름: `it`·`test`, `base.extend`로 만든 `settingsTest` 같은 이름. 출처의 이름(전역 이름·지원 파일이 내보낸 이름)에 쓴다. */
const testNames = /^(it|test)$|Test$/;
// 시험 하나를 등록하는 수식어(`test.only(…)`·`it.skip(…)`). `describe`·hook·`step`은 시험이 아니다.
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

/** `call`이 시험 하나를 등록하면 그 본문 함수: `test(이름, fn)`, `it.only(이름, fn)`, `test.each(표)(이름, fn)`, `test.for(표)(이름, fn)`. */
function testBody(call, sourceCode) {
  // 부른 것의 출처에서 `each(…)`·`for(…)`의 결과와 수식어를 떼면 시험 함수여야 한다(별칭·구조 분해로 받아도 같다).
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
/** 출처가 시험 함수 값(`isTestOrigin`)이거나 시험 묶음(vitest·node:test의 `describe`·`suite`, 시험 함수 값의 `test.describe`, 전역 `describe`)인가. */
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

/**
 * 시험이 실패할 것으로 표시하면(Playwright `test.fail`, Vitest `it.fails`) 어떤 이유로 실패해도 기대한 실패로 통과한다
 * (CODING_STANDARDS.md#assertions). 설정 변경이 앞서 실패하거나 정리가 실패해도 드러나지 않는다. 시험 함수 이름(`it`·`test`·`…Test`)에
 * 붙은 `fail`·`fails`를 모두 짚는다(`test.fail(…)`·`test.fail.only(…)`·본문 안의 `test.fail(조건, 이유)`). `assert.fail`처럼 다른 값의
 * `fail`은 짚지 않는다.
 * 미완성으로 표시한 시험도 짚는다: node:test의 todo(`{ todo: … }` 선택, `test.todo(…)`, 시험 본문이 받은 문맥의 `t.todo()`)는 실패해도
 * 실행이 통과하고, Vitest의 `it.todo`와 Playwright의 `test.fixme`는 시험을 돌리지 않고 지나간다. 시험·묶음 함수는 출처로 본다.
 */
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
        "시험을 미완성으로 표시합니다(node:test의 todo, Vitest의 todo, Playwright의 fixme). node:test의 todo 시험은 실패해도 실행이 통과하고, Vitest todo·Playwright fixme는 시험을 돌리지 않고 지나가 결함이 있어도 아무것도 드러나지 않습니다. 시험을 끝까지 써서 넣고, 아직 쓰지 않은 시험은 이슈에 남기세요. 운영체제 등 이유가 있는 건너뜀은 그 조건과 이유를 적은 skip으로 씁니다. CODING_STANDARDS.md#assertions",
      expected:
        "시험을 실패할 것으로 표시합니다(test.fail·it.fails). 어떤 이유로 실패해도 기대한 실패로 통과해, 준비가 앞서 실패하거나 정리가 실패해도 드러나지 않습니다. 의도된 실패는 그 실패를 내는 실행을 따로 돌려 종료 코드와 고유한 오류 문구만 실패로 인정하세요(Playwright는 apps/web/e2e/support/playwright-run.ts의 runPlaywright, 거절은 expect(…).rejects.toThrow(문구)). CODING_STANDARDS.md#assertions",
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      CallExpression(node) {
        // `it.fails.each(표)(…)`의 바깥 호출은 안쪽 호출(`it.fails.each(표)`)에서 본다.
        if (node.callee.type === "CallExpression") return;
        // 부른 것의 출처에 시험 함수 값의 `fail`·`fails`가 있으면 짚는다(별칭·구조 분해로 받아도 같다).
        const origin = originOf(sourceCode.getScope(node.callee), node.callee);
        const at =
          origin?.path.findIndex((name) => /^fails?(\(\))?$/.test(name)) ?? -1;
        if (
          at >= 0 &&
          isTestOrigin({ ...origin, path: origin.path.slice(0, at) }, true)
        )
          context.report({ node, messageId: "expected" });
        const report = () => context.report({ node, messageId: "unfinished" });
        // 시험·묶음 함수의 `todo`·`fixme`(`test.todo(…)`, `test.fixme(…)`, 본문 안의 `test.fixme(조건)`).
        const marked =
          origin?.path.findIndex((name) =>
            /^(todo|fixme)(\(\))?$/.test(name)
          ) ?? -1;
        if (
          marked >= 0 &&
          isTestOrGroup({ ...origin, path: origin.path.slice(0, marked) })
        )
          return report();
        /** `identifier`가 시험 본문이 받은 문맥(첫 매개변수, node:test의 `t`)인가. */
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
        // node:test의 todo 선택(`test(이름, { todo: true }, fn)`, 그 객체를 담은 const, 문맥의 하위 시험 `t.test(…)`). `todo: false`는
        // 표시가 아니다.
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
        // 시험 본문이 받은 문맥(첫 매개변수)의 `t.todo(…)`.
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

/**
 * 시험 준비 파일(Vitest `setupFiles`, eslint.config.js가 러너 설정에서 읽은 파일)은 시험 파일보다 먼저 돈다. 거기서 바로 불러온
 * 저장소 모듈(workspace 패키지·상대 경로, 그 모듈이 따라 불러오는 제품 모듈)은 시험 파일의 대역(`vi.mock`)이 등록되기 전에 읽혀 그
 * 대역을 받지 못하고, 대역을 쓴다고 믿는 시험이 진짜 코드로 통과한다(#274, CODING_STANDARDS.md#isolation). 저장소 모듈을 불러오는 자리는
 * 모두 짚는다(정적 가져오기·다시 내보내기·require·동적 가져오기, 공용 가져오기 판정 `importSites`). 타입만 가져오기는 실행되지
 * 않아 받는다. 준비·정리 hook(`beforeAll` 등, 출처로 봄)에 넘긴 함수 안의 동적 가져오기·require만 받는다.
 */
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
        "시험 준비 파일(setupFiles)이 저장소 모듈 `{{source}}`을(를) hook 밖에서 불러옵니다. 준비 파일은 시험 파일보다 먼저 돌아, 여기서 읽힌 모듈은 시험 파일의 대역(vi.mock)을 받지 못하고 대역을 쓴다고 믿는 시험이 진짜 코드로 통과합니다. beforeAll·afterAll 같은 hook 안에서 `await import(…)`로 불러오고, 타입은 `import type`으로 가져오세요(packages/process/src/launcher-setup-support.ts). CODING_STANDARDS.md#isolation",
    },
  },
  create(context) {
    const { sourceCode } = context;
    /** 불러오는 자리가 준비·정리 hook에 넘긴 함수 안인가. */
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
/** `call`이 시험마다 도는 hook(`beforeEach(fn)`·`test.afterEach(fn)`)이면 그 함수. */
function perTestHook(call, sourceCode) {
  // 이름이 아니라 출처로 본다(`hookOf`): Vitest 전역, vitest·node:test의 hook, 시험 함수 값의 `test.afterEach`(별칭·구조 분해 포함).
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

/** `node`를 품은 가장 가까운 시험 본문(또는 `bodies`에 든 함수). */
function enclosingTestBody(node, bodies) {
  for (let parent = node.parent; parent; parent = parent.parent)
    if (bodies.has(parent)) return parent;
  return undefined;
}

/** 형 표기만 덧붙인 식(`x as T`·`x!`·`x satisfies T`)의 안쪽. */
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

/** 그 파일이 새로 만든 그릇: 배열·객체 글자, `new`. */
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

/** 형 표기(`x!`·`x as T`·`x satisfies T`)로 감싼 식이면 그 표기의 바깥(`node`가 그 안쪽일 때). */
const typeNoteAround = (node) =>
  (node.parent?.type === "TSNonNullExpression" ||
    node.parent?.type === "TSAsExpression" ||
    node.parent?.type === "TSSatisfiesExpression") &&
  node.parent.expression === node
    ? node.parent
    : undefined;

/** `node`가 대입되는 자리인가: 대입·증감·지우기의 대상, 구조 분해(배열·객체 패턴, 나머지, 기본값)의 대상, `for … of`·`for … in`의 대상. */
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

/**
 * 그릇을 가리키는 `identifier`의 쓰임이 그 내용을 바꾸지 않는다고 아는 모양인가. 아는 모양은 속성 읽기(`x.length`·`x.a.b`),
 * 그릇 자체를 값으로 쓰기(반복·펼치기·단언·함수에 넘기기 — 넘겨받은 함수가 하는 일은 따라가지 않는다), 읽기 전용으로 만든
 * 그릇(`frozen`)의 메서드 부르기다. 그 밖의 쓰임, 곧 그릇과 그 속성의 메서드 부르기(`x.push(…)`·`x.a.add(…)`)와 속성을 대입하는
 * 모든 자리(대입·증감·지우기, 구조 분해·반복의 대상)는 내용을 바꾸는지 모양으로 알 수 없어(메서드 이름으로 가르지 않는다) 바꾼 것으로
 * 본다. 형 표기(`x!.push(…)`·`(x as T).push(…)`)는 건너뛰고 본다.
 */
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
 * 시험끼리 상태를 넘기면 앞 시험이 실패하거나 한 시험만 이름으로 돌릴 때 엉뚱한 곳에서 실패한다(CODING_STANDARDS.md#isolation).
 * 세 모양을 짚는다.
 * - 시험 밖(파일·describe)에 선언한 변수를 한 시험 본문이 대입하고, 다른 시험 본문이 읽는 것. 읽는 시험이 그 변수를 처음 만나는
 *   곳이 그 자리를 품은 함수의 맨 위 문인 그냥 대입(`x = …`)이면 자기 값을 쓰는 것이라 짚지 않는다. 없을 때만 넣기(`x ??= …`·`x ||= …`·`if (!x) x = …`)와
 *   대입하기 전에 읽기는 다른 시험이 남긴 값을 읽는다. 본문 안에 정의한 함수(route
 *   callback 등)도 그 시험으로 본다. hook의 대입·읽기는 준비·정리하는 모양이라 짚지 않고, `beforeEach`·`afterEach`가 대입하는
 *   변수(시험마다 만들거나 비우는 값)는 시험이 대입해도 다음 시험에 남지 않으므로 짚지 않는다. 시험 밖에 정의한 도움 함수가 대입하거나
 *   읽는 것은 따라가지 않는다.
 * - 시험 밖에 그 파일이 만든 그릇(배열·객체 글자, `new`)의 내용을 한 시험 본문(본문 안의 콜백 포함)이 바꾸고, 다른 시험 본문이 그
 *   그릇을 쓰는 것(`knownUnchanged`). 바꾸는 시험이 자기뿐이면 짚지 않고, 시험마다 도는 hook이 새 그릇을 대입하는 변수도 짚지 않는다.
 *   그릇을 함수에 넘기거나 다른 이름에 담은 뒤의 일과 함수가 돌려준 값(소유자·도움 객체)의 상태는 따라가지 않는다.
 * - 시험을 차례대로 묶는 것: `describe.configure({ mode: "serial" })`, `describe.serial(…)`.
 */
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
        "다른 시험이 대입하거나 바꾼 값을 이 시험이 읽습니다(`{{name}}`). 앞 시험이 실패하거나 이 시험만 이름으로 돌리면 값이 없어 엉뚱한 곳에서 실패합니다. 준비는 beforeEach·fixture가 시험마다 만들고, 한 동작과 그 뒤의 확인은 한 시험 안에 두세요. 시험이 끝난 뒤(fixture 정리 뒤)의 상태는 그 시험을 따로 실행해 확인합니다(apps/web/e2e/support/playwright-run.ts). CODING_STANDARDS.md#isolation",
      serial:
        "시험을 차례대로 묶습니다. 앞 시험이 실패하면 뒤 시험이 돌지 않고, 뒤 시험이 앞 시험이 남긴 상태에 기대게 됩니다. 시험마다 혼자 돌아도 통과하게 준비를 각 시험·beforeEach·fixture에 두세요. CODING_STANDARDS.md#isolation",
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
        // 시험 함수 값의 `describe.serial`·`describe.configure`. 출처로 본다(별칭·구조 분해 포함).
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
            // 그 파일이 만든 그릇은 내용을 바꾼 시험(본문 안의 콜백 포함)과 다른 시험이 읽으면 넘겨받은 것이다. 바꾸는 시험이 자기
            // 혼자면 넘겨받지 않는다. 대입으로 넘기는 것은 아래에서 본다.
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
            // 자기 값을 쓰는 시험: 그 본문에서 이 변수를 처음 만나는 곳이 그 자리를 품은 함수(본문이나 본문 안의 콜백)의 맨 위 문인
            // 그냥 대입(`x = …`, 오른쪽에서 자기를 읽지 않음)이다. 없을 때만 넣기(`x ??= …`·`x = x ?? …`·`if (!x) x = …`)나 대입 전에
            // 읽기는 다른 시험이 남긴 값을 읽는다.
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
              // 자기 값을 쓰는 시험은 시험마다 대입하고 afterEach가 정리하는 모양이다. 읽는 값을 대입한 시험이 자기뿐이면 넘겨받지 않는다.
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

/**
 * `node`가 `process.env` 객체인가: `process`의 `env`, `node:process`에서 가져온 `env`(다른 이름으로 가져와도), 그것을 한 번 받은
 * 변수·구조 분해(`const env = process.env`, `const { env } = process`). 출처로 본다. 새로 만든 객체(`{ ...process.env }`)·매개변수·
 * 같은 이름의 지역 값은 아니다.
 */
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

// process 자신의 속성을 이름으로 바꾸는 호출: (대상, 이름, …).
const propertyChangingCalls = [
  "global:Reflect.set",
  "global:Reflect.deleteProperty",
  "global:Reflect.defineProperty",
  "global:Object.defineProperty",
];
// process 자신의 속성을 객체로 바꾸는 호출: (대상, { 이름: … }).
const objectChangingCalls = [
  "global:Object.assign",
  "global:Object.defineProperties",
];

/** 대입 자리(`=`의 왼쪽, 반복의 대상)가 구조 분해면 그 안의 대입 대상들, 아니면 그 자리 자신. */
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

/**
 * 시험이 프로세스 환경을 직접 바꾸면 원래 값을 잃고, 복원을 빠뜨리거나 다른 정리 뒤에 두면 뒤 시험·같은 프로세스의 다른 파일이
 * 그 값을 물려받는다(CODING_STANDARDS.md#isolation). `process.env`의 항목 대입·복합 대입·증감·`delete`, `process.env` 자체의 대입,
 * `Object.assign`·`Reflect.set` 같은 호출로 바꾸기를 짚는다. 대입 자리는 반복의 대상(`for (process.env.A of …)`)과 구조 분해
 * 대입 안(`[process.env.A] = …`)도 같다. process 자신의 `env`를 바꾸는 호출(`Reflect.set(process, "env", …)`,
 * `Object.defineProperties(process, { env: … })`)과, 어떤 속성을 넣을지 모르는 `Object.assign(process, 값)`도 짚는다.
 * `process`·`process.env`는 이름이 아니라 출처로 본다(`isProcessEnv`).
 */
const noProcessEnvChange = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: { description: "disallow changing process.env in tests" },
    schema: [],
    messages: {
      change:
        "시험이 process.env를 직접 바꾸면 원래 값을 잃고(대입·delete), 복원을 빠뜨리거나 다른 정리 뒤에 두면 뒤 시험·같은 프로세스의 다른 파일이 그 값을 물려받습니다. `vi.stubEnv(name, value)`로 바꾸고 바로 `onTestFinished(() => { vi.unstubAllEnvs(); })`(또는 그 일만 하는 `afterEach`)로 시작 전 값으로 돌려놓으세요. 자식 프로세스에 줄 환경은 `{ ...process.env, NAME: value }`처럼 새 객체로 만들어 넘기고, Vitest globalSetup이 시험에 넘길 값은 `provide`·`inject`로, Playwright globalSetup은 파일로 넘깁니다. CODING_STANDARDS.md#isolation",
    },
  },
  create(context) {
    const { sourceCode } = context;
    /** 바꾸는 대상(`target`)이 `process.env`의 항목이거나 `process.env` 자체인가. */
    const changesEnv = (target) =>
      target.type === "MemberExpression" &&
      (isProcessEnv(target.object, sourceCode) ||
        isProcessEnv(target, sourceCode));
    const report = (node) => context.report({ node, messageId: "change" });
    const isProcess = (node) => comesFrom(sourceCode, node, "global:process");
    /** 대입 자리 안에 `process.env`(의 항목)가 있으면 짚는다. */
    const assigns = (node, target) => {
      if (assignedTargets(target).some(changesEnv)) report(node);
    };
    /** 객체 인자가 `env` 속성을 넣을 수 있는가: 그 이름의 속성, 계산한 이름, 펼친 값, 객체 리터럴이 아닌 값. */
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

/** 처리기(`catch` 절, `.catch`·`then`의 거절 처리기 함수)가 받은 오류의 변수. 받지 않거나 구조 분해로 받으면 undefined. */
function errorVariable(handler, sourceCode) {
  const param =
    handler.type === "CatchClause" ? handler.param : handler.params[0];
  if (param?.type !== "Identifier") return undefined;
  return sourceCode
    .getDeclaredVariables(handler)
    .find((variable) => variable.defs.some((def) => def.name === param));
}

/**
 * 처리기가 받은 오류를 보지 않는가: 오류를 받지 않거나(통째로 받지 않고 구조 분해로 받기 포함: 받은 오류를 다시 던지지 못한다),
 * 받은 오류를 읽지 않거나, 읽어도 console에 남기거나 `void`로 버리기만 하고
 * 상수를 돌려주거나 그대로 끝난다. 그 밖의 처리(종류 확인, 모으기, 다른 함수에 넘기기, 값으로 돌려주기)가 있으면 본 것이다. 모아 둔
 * 로그로 나중에 실패시키는 도움 함수가 있을 수 있어, 로그는 전역 console만 본다. 거절 처리기(`tests/no-dropped-rejection`)와
 * `process.kill`의 catch(`tests/no-ignored-kill-error`)가 같은 기준을 쓴다.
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

/** 블록 안(안쪽 함수 밖)에서 그 자리를 빠져나가는 문: return·break·continue. */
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

/**
 * 다시 던지는 처리기가 아는 모양인가. 던지지 않는 길이 모두 받은 오류를 그 자리에서 종류로 확인한 길이어야 한다. 아는 모양은 둘이다.
 * (가) 마지막 문이 throw이고, 빠져나가는 문(return·break·continue)은 모두 맨 위 if(else 없음)의 몸 하나이며 그 if의 조건이 참이면
 *     오류가 확인한 종류다(`if (hasErrorCode("ENOENT")(error)) return; throw error;`). 빠져나가는 문이 없으면 모든 길에서 던진다.
 * (나) 첫 문이 다시 던지는 if(else 없음)이고 그 조건이 거짓이면 오류가 확인한 종류다(`if (!(error instanceof TypeError)) throw error;`).
 *     그 뒤는 확인한 종류의 처리다.
 * 종류 확인은 받은 오류를 그 자리에서 읽는 것만이다: `instanceof`, 그 오류(또는 감싼 오류 `error.cause`)를 인자로 받는 판정 호출(이
 * 파일에 정의·선언·import한 함수, `judgeCallee`), 그 오류와의 `===`·알려진 오류 목록의 `includes`, 그 오류의 `code`·`name`이나 판정
 * 호출의 값과 비어 있지 않은 글자의 `===`·글자 목록의 `includes`. `&&`·`||`·`!`는 참·거짓이 확인을 뜻하는지로 따진다(`확인 || stopping`은 참이어도 확인이 아니다).
 * 그 밖(const에 담은 확인, 겹친 if 안의 return, 오류 문구 확인)은 판정할 수 없다.
 */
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
  /** 받은 오류나 그것이 감싼 오류(`error.cause`). */
  const fromError = (node) => {
    const value = bare(node);
    return (
      isError(value) ||
      (value.type === "MemberExpression" &&
        isError(value.object) &&
        propertyName(value) === "cause")
    );
  };
  /** 이 파일에 정의·선언·import한 함수(또는 그것이 돌려준 함수, `hasErrorCode("ENOENT")`)인가. 전역 변환(`String`)·메서드는 아니다. */
  const judgeCallee = (callee) => {
    const value = bare(callee);
    return value.type === "Identifier"
      ? bindingOf(sourceCode, value) !== undefined
      : value.type === "CallExpression" && judgeCallee(value.callee);
  };
  /** 오류를 받는 판정 호출(`hasErrorCode("ENOENT")(error)`, `codeOf(error.cause)`). */
  const judges = (node) => {
    const call = bare(node);
    return (
      call.type === "CallExpression" &&
      judgeCallee(call.callee) &&
      call.arguments.some(fromError)
    );
  };
  /** 오류의 종류: 종류 칸(`error.code`), 오류를 받는 판정 호출의 값(`codeOf(error)`). */
  const kindOf = (node) => {
    const value = bare(node);
    return (
      (value.type === "MemberExpression" &&
        fromError(value.object) &&
        errorKindFields.has(propertyName(value) ?? "")) ||
      judges(value)
    );
  };
  /** 비어 있지 않은 글자(`null`·빈 글자는 종류가 아니다). */
  const kindText = (node) => {
    const value = bare(node);
    return (
      value.type === "Literal" &&
      typeof value.value === "string" &&
      value.value !== ""
    );
  };
  /** 받은 오류 자신을 다른 값과, 또는 그 종류를 글자와 `operators`로 견주는가(자기 자신과 견주기는 언제나 참이다). */
  const compares = (binary, operators) =>
    operators.includes(binary.operator) &&
    [
      [binary.left, binary.right],
      [binary.right, binary.left],
    ].some(
      ([side, other]) =>
        (isError(side) && !isError(other)) || (kindOf(side) && kindText(other))
    );
  /**
   * 목록의 includes로 확인하는가: 알려진 오류들에 그 오류 자신이 있는가(그 오류와의 `===`와 같다, `injected.includes(error)`), 글자
   * 목록에 그 종류가 있는가(`["ENOENT", "EPERM"].includes(codeOf(error))`).
   */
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
  /** if의 몸이 문 하나면 그 문. */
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

/**
 * 받은 오류를 읽는 자리가 판정 자리(if·반복·조건식의 조건)에만 닿는가: 그 오류나 그 칸, 그것을 받는 호출의 값이 비교·부정·
 * `&&`/`||`를 거쳐 조건이 된다(`if (missing(error)) return;`, `missing(error) ? "missing" : "other"`). 던지지 않는 처리기에서 그렇게만
 * 읽으면 어느 길이든 정상으로 끝나, 물은 종류 밖의 거절도 이행이 된다.
 */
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
 * 처리기가 거절을 이행으로 바꾸는 모양: `"ignored"`(받은 오류를 보지 않고 정상으로 끝날 수 있다. 던지지 않으면서 오류를 조건으로만
 * 묻는 처리기도 같다, `judgedOnly`), `"unknown"`(다시 던지는 처리기가 아는 모양이 아니다), 아니면 undefined. 모든 길에서 던지면 오류를
 * 읽지 않아도 거절을 이행으로 바꾸지 않는다.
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

/** 처리기 자리의 값이 함수면 그 함수. 같은 파일의 함수 이름(`const ignore = () => {}`, `function ignore() {}`)이면 그 정의. */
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

/**
 * `identifier`의 변수(매개변수·지역 변수)를 그 변수를 만든 함수가 그대로 돌려주는가: 반환값(`function f(p) { …; return p; }`)이나 그
 * 함수가 돌려주는 객체의 속성(`return { p, settled }`, `returnedObject`).
 */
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

/**
 * Playwright가 선언한 메서드(`unrouteAll`·`removeAllListeners`)의 `behavior` 옵션이 떼어 낸 처리기의 오류를 버리게 할 수 있는가
 * (`"ignoreErrors"`). Playwright 메서드인지는 부른 서명의 선언 파일로, 옵션 자리는 그 인자 타입에 `behavior`가 있는지로 본다. 그 자리는
 * `behavior`를 글자 그대로 "wait"·"default"로 적거나 적지 않은 객체만 받는다. 그 밖(변수, 펼친 객체, 계산한 이름)은 판정할 수 없다.
 * 타입 정보가 없으면(디스크에 없는 lint 시험 자리) 보지 않는다.
 */
function dropsHandlerErrors(call, services) {
  if (!services?.program) return false;
  const checker = services.program.getTypeChecker();
  const node = services.esTreeNodeToTSNodeMap.get(call);
  const signature = checker.getResolvedSignature(node);
  const declared = signature?.getDeclaration()?.getSourceFile().fileName;
  if (!/[\\/]node_modules[\\/]playwright(-core)?[\\/]/.test(declared ?? ""))
    return false;
  /** 아는 칸: 정적 이름의 다른 칸, 글자 그대로 "wait"·"default"인 `behavior`. */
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

/**
 * 거절 처리기(`.catch(처리기)`·`then`의 거절 처리기, 시험 코드의 `catch` 절)가 받은 오류를 보지 않고 정상으로 끝나면, 그 작업의 어떤
 * 실패도 통과나 그 값으로 바뀌어 시험이 실패를 보지 못하고 원인도 남지 않는다(CODING_STANDARDS.md#assertions). 빈 처리기, 오류를 받지 않고
 * 호출 하나를 하는 처리기, 모든 거절을 값으로 바꾸는 처리기(`.catch(() => "aborted")`)가 같은 종류다. 타입 정보 규칙
 * (`no-floating-promises`)은 `.catch(…)`가 붙은 Promise를 처리한 것으로 보므로 이 모양이 그 검사를 비켜 간다. 자리(문으로 버림·값으로
 * 씀)와 상관없이 짚는다. 보지 않는다는 것은 오류를 받지 않거나, 읽지 않거나, console·`void`로만 남기는 것이다(`ignoresError`). 다시
 * 던지는 처리기는 아는 모양(`knownRethrow`)만 받는다. 같은 Promise를 그대로 돌려주는 함수(`awaitedLater`처럼 나중에 기다릴 Promise를
 * 표시만 하는 함수)의 처리기는 부른 쪽이 그 거절을 받으므로 짚지 않는다. 오류 버리기를 라이브러리 옵션에 맡기는 것(Playwright가
 * 떼어 낸 route 처리기의 오류를 버리게 하는 `behavior: "ignoreErrors"`, `dropsHandlerErrors`)도 같은 종류로 짚는다.
 */
const noDroppedRejection = {
  meta: {
    /** @type {"problem"} */
    type: "problem",
    docs: {
      description:
        "disallow a rejection handler in tests that ends normally without looking at the error it got",
      // Playwright 메서드인지는 타입으로 본다. 타입 정보가 없으면 그 판정만 하지 않는다.
      requiresTypeChecking: true,
    },
    schema: [],
    messages: {
      handlerErrorsDropped:
        'Playwright가 떼어 낸 처리기의 오류를 버리게 합니다(`behavior: "ignoreErrors"`이거나 판정할 수 없는 옵션 값). 처리기가 실패해도 시험이 보지 못하고, 진행 중인 처리기의 끝도 확인하지 않습니다. 처리기마다 그 일의 결과(Promise)를 시험의 소유자가 받아 두고, 붙잡은 응답을 푼 뒤 `unrouteAll({ behavior: "wait" })`로 처리기가 끝나기를 상한 안에서 기다려 그 결과를 확인하세요. 옵션 값은 글자 그대로 "wait"·"default"로 적습니다. CODING_STANDARDS.md#assertions',
      oneBranch:
        '다시 던지는 거절 처리기의 모양을 판정할 수 없습니다. 던지지 않는 길이 받은 오류의 종류를 확인한 길인지 알 수 없어, 그 밖의 거절을 조용히 이행으로 바꿀 수 있습니다. 아는 모양으로 쓰세요: 받은 오류를 그 자리에서 종류(instanceof·판정 호출·code·name)로 확인한 맨 위 if에서만 return하고 마지막 문에서 다시 던지거나(`if (hasErrorCode("ENOENT")(error)) return; throw error;`), 첫 문에서 그 확인의 부정으로 다시 던지세요(`if (!hasErrorCode("ENOENT")(error)) throw error;`). CODING_STANDARDS.md#assertions',
      dropped:
        '거절 처리기가 받은 오류를 보지 않고(받지 않거나, 읽지 않거나, 로그로만 남기거나, 다시 던지지 않으면서 조건으로만 묻고) 정상으로 끝납니다. 빈 처리기·호출 하나·값으로 바꾸기 모두 그 작업의 어떤 실패도 통과나 그 값으로 바뀌어 시험이 실패를 보지 못합니다. 결과를 기다려 단언하거나, 기대한 한 종류만 받은 오류에서 확인해 넘기고 나머지는 다시 던지세요(`if (hasErrorCode("ENOENT")(error)) return; throw error;`). 나중에 기다릴 Promise가 그 전에 거절될 수 있으면 awaitedLater(@babojubot/process/test-cleanup)로 감싸 두고 그 Promise를 기다립니다. CODING_STANDARDS.md#assertions',
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      CallExpression(node) {
        if (dropsHandlerErrors(node, sourceCode.parserServices))
          return context.report({ node, messageId: "handlerErrorsDropped" });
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

/** awaitedLater가 있는 파일. 경로 철자가 아니라 대상 파일로 본다(공용 판정의 targetOf, #266 리뷰 SPEC-5). */
const cleanupFile = "packages/process/src/test-cleanup";
/**
 * 속성의 경로: 루트 식별자(또는 `this`)의 이름과 속성 이름들(`child.exited`, `this.server.closed`). 루트가 식별자·`this`가
 * 아니거나(호출 결과 등) 계산된 이름이 끼면 따라갈 수 없어 undefined다. 같은 객체를 다른 이름으로 부르면 다른 경로다.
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

/** 함수 안까지 모든 노드를 `found`에 넘긴다. */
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

/**
 * 처리기(함수나 catch 절)가 모든 길에서 다시 던지는가: 몸의 마지막 문이 throw이고 안에 return이 없다(원인을 `cause`로 감싸 던지기
 * 포함). 받은 거절은 그대로 전파된다.
 */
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

/** 값이 그대로 지나가는 감싸기. */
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

/**
 * `node`에서 그 함수의 끝(함수 경계)까지 지나는 분기 자리: if·조건식의 한쪽, `&&`·`||`·`??`의 오른쪽, switch의 case,
 * 반복의 몸(한 번도 돌지 않을 수 있다), catch. try 블록·finally·do-while 몸은 분기가 아니다. 안에서 밖으로 `{ node, branch }`.
 * `caught`(try 문)가 주어지면 그 try 블록 안은 "거절이 나지 않은 길"이라는 갈래(`not-thrown`, catch 절과 짝)를 더한다.
 */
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

/**
 * 같은 파일에서 Promise를 기다리는지 판정한다(awaitedLater, CODING_STANDARDS.md#assertions).
 * `waitOf(node)`: `node`의 값이 기다려지는 길이면 `{ edges, conditional }`(그 기다림까지 지난 분기, 넘긴 함수 안에서 한 분기에서만
 * 기다렸는지), 아니면 undefined. 기다림은 `await`·`return`(화살표 식 몸 포함)이다. 그 사이에 값을 넘기는 자리는 결과를 받는 것만이다:
 * 그 값의 `then`·`catch`·`finally`, 배열을 받는 `Promise.all`·`race`·`allSettled`·`any`, `expect(x).rejects`·`.resolves`, 같은 파일의
 * 함수 중 받은 인자를 기다리는 것, 이 저장소의 다른 파일(상대 경로·`@babojubot/…`)에서 가져온 함수(따라갈 수 없다), 타입 정보가
 * 있으면 다른 저장소 파일에 몸과 함께 선언하고 첫 인자를 Promise 타입으로 받는 메서드(소유자의 `within`, `promiseParameter`). 전역 함수
 * (`Boolean`·`console.log`), 내장·외부 패키지의 함수(`node:util`의 `inspect`), 받은 인자를 기다리지 않는 같은 파일의 함수는 결과를
 * 받지 않는다. 배열은 그것을 받는 `Promise.all` 등을 거쳐야 하고, 배열을 그대로 기다리면(`await [p]`) 기다림이 아니다.
 * `classify(nodes)`: 여러 읽기 자리를 모아 "always"(분기 없이 기다리거나, if·조건식의 두 쪽 또는 default가 있는 switch의 모든 case에서
 * 기다림, 중첩 포함), "branch"(한 분기에서만), "never"로 나눈다.
 */
function waiting(sourceCode, unreachable = new WeakSet()) {
  const enclosingFunction = (node) => {
    for (let at = node.parent; at; at = at.parent)
      if (functionTypes.has(at.type) || at.type === "FunctionDeclaration")
        return at;
    return undefined;
  };
  /**
   * `node`까지 가는 분기 길들(바깥부터). 함수 안의 자리는 그 함수가 실행되는 길에 이어 붙인다: 이름 있는 함수는 내보냈으면(다른 파일이
   * 부른다) 분기 없이, 자기 밖에서 부르는 자리(호출·new의 callee, 도달할 수 있는 것)나 돌려주는 자리(반환값·반환하는 객체 식의 속성
   * 값: 내보내기처럼 받은 쪽이 부른다)마다 그 자리까지의 길에 잇는다. 이름을
   * 읽기만 하는 자리(인자로 넘기기, 다른 이름에 담기)는 넘겨받은 쪽이 부르는지 모르므로 길이 아니다. 이름 없는 함수(그 자리에 쓴
   * 콜백·메서드)는 넘겨받은 함수가 부른다고 보고 그 함수를 쓴 자리까지의 길에 잇는다. 파일의 맨 위와 `boundary` 함수(받은 인자의
   * 기다림을 그 함수 안에서 볼 때)에서 멈춘다. 길이 없으면 실행되지 않는다. 한 분기에서만 부르는 함수 안의 기다림은 그 분기의 길만
   * 갖는다(#291 외부 리뷰 2회차 STD-3).
   * `propagate`(시한으로 끝날 수 있는 기다림의 거절이 전파되어야 함)면 함수 안의 기다림의 거절은 그 함수의 결과가 거절되는 것이므로,
   * 함수를 부르는 자리에서는 부른 결과가 거절이 전파되게 기다려지는 길만 잇는다(`waitOf`로 그 호출 결과를 본다, #291 외부 리뷰 3회차
   * SPEC-1). 그 자리에서 부르는 이름 없는 함수와 then·catch·finally의 처리기도 그 호출의 결과로 잇는다. 내보낸·돌려준 함수, 그 밖에
   * 넘긴 이름 없는 콜백은 위 경계대로 실행으로 센다(받은 쪽의 소비는 따라갈 수 없다). `entered`는 이미 지난 함수다(순환 막기).
   */
  /** 이름 `identifier`를 그대로 돌려주는 반환(return 문, 화살표 식 몸)이면 그 반환 자리. 반환하는 객체 식의 속성 값도 같다. */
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
    /** 함수를 부른 자리 `call`까지의 길. 거절이 전파되어야 하면 그 호출 결과가 그렇게 기다려지는 길이다. */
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
  /**
   * race·any에서 표시한 Promise와 함께 넘긴 다른 값이 거절만 할 수 있는 Promise인가(`new Promise((_, reject) => …)`, 이행 함수를
   * 받지 않거나 쓰지 않음). 그래야 표시한 Promise가 정해질 때까지 조합이 끝나지 않는다. 시한은 거절로 끝내는 모양이다(공용 within).
   * 그런 Promise를 받은 const 이름도 같다(`seen`은 지난 이름이다).
   */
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
  /** 같은 파일에 정의한 함수(함수 선언, const로 받은 함수 식). */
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

  /**
   * 호출 `call`의 `index`번째 인자로 넘긴 값의 결과를 그 호출이 받는가. 받는 자리는 위치까지 맞아야 한다: 조합 함수는 첫 인자 배열,
   * `expect`는 첫 인자(둘째는 문구), 가져온 시험 도움은 첫 인자(저장소의 기다림 도움 `within`·`settled`는 Promise를 첫 인자로
   * 받는다), 같은 파일의 함수는 그 위치의 매개변수가 기다려질 때다.
   */
  const callPasses = (call, index, isArray, seen, element, mustPropagate) => {
    const callee = call.callee;
    const never = { kind: "never", propagate: false };
    // 출처가 확인된 받는 자리(Promise 조합·expect·저장소 시험 도움)를 부르는 모양과 무관하게 먼저 본다(이름 바꾼 가져오기·별칭·
    // 이름공간 속성·구조 분해, #266 리뷰 SPEC-8·9). 저장소 도움은 그 함수 자체여야 한다(호출 결과 `()`는 무엇인지 모른다).
    if (
      comesFrom(
        sourceCode,
        callee,
        ...[...promiseCombinators].map((name) => `global:Promise.${name}`)
      )
    ) {
      if (index !== 0 || !isArray) return never;
      // race·any는 먼저 끝나는 쪽에서 끝난다. 다른 값이 먼저 이행할 수 있으면 표시한 Promise의 거절은 기다리지 않고 지나간다.
      // 다른 값이 모두 거절만 하면(시한) 조합은 표시한 Promise의 결과나 시한의 거절로 끝난다. 시한의 거절로 끝나면 표시한 Promise는
      // 보지 않았으므로, 그 거절이 시험 실패로 전파되는 자리에서만 센다(propagate). 거절만 하는 값(시한) 자신은 조합을 끝내려고만
      // 있으므로, 다른 값이 먼저 끝나 그 뒤의 거절을 보지 않아도 넘긴 것이다.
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
    // 가져온 도움이 돌려준 객체의 메서드(소유자의 `within`)는 출처로 구현을 알 수 없어, 타입 정보로 다른 저장소 파일에 몸과 함께
    // 선언했고 첫 인자를 Promise 타입으로 받는 것만 가져온 저장소 도움처럼 센다(`promiseParameter`: `takes`와 같은 선언·형 판정이다.
    // `takes`는 처리기를 붙였는지 보아 모든 인자 자리를 세고, 여기는 결과를 받았는지 보아 첫 인자만 센다). 뒤 인자로 받는
    // Promise(gate의 `arrived(…, unless)`)는 도착과 겨루기만 한다(#270 PR 5c-1 외부 리뷰 2회차 STD-1-R2).
    if (
      !isArray &&
      index === 0 &&
      callee.type === "MemberExpression" &&
      promiseParameter(call, index)
    )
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
    // 받은 인자의 기다림은 그 함수 안에서 본다(분기도 그 함수 안까지, boundary).
    return classifyWaits(
      parameter.references
        .filter((reference) => reference.isRead())
        .map((reference) => reference.identifier),
      new Set([...seen, fn]),
      mustPropagate,
      fn
    );
  };
  /** `node`(await)의 거절을 받는 같은 함수 안의 가장 가까운 try 문(catch가 있고 `node`가 그 try 블록 안), 없으면 undefined. */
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
    // 배열 안에 있는가. 배열은 그것을 받는 호출(Promise.all 등)을 거쳐야 기다림에 닿는다.
    let inArray = false;
    // 배열 안이면 그 배열의 원소 중 이 값을 담은 것.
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
        // 실행되지 않는 기다림은 기다림이 아니다: 도달할 수 없는 코드(조기 return 뒤 등), 아무도 부르지 않는 함수 안. 기다림까지의
        // 길은 함수를 부르는 자리의 분기까지 이어 본다(pathsTo). try/catch가 받지 않은 거절은 그 함수의 결과로 나가므로, 거절이
        // 전파되어야 하면 부르는 자리에서도 전파되어야 한다.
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
  /**
   * 읽기 자리들의 기다림을 모아 `{ kind, propagate }`로: kind는 "always"·"branch"·"never", propagate는 센 기다림 중 결과의 거절이
   * 전파되어야 하는 것(시한으로 끝날 수 있는 조합을 거친 것)이 있는지다. `boundary`가 있으면 분기를 그 함수 안까지만 본다.
   */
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
  /**
   * 호출 `call`이 `index`번째 인자(배열이면 그 원소 `element`)로 넘긴 Promise를 넘겨받는가: `callPasses`와 같은 기준(결과를 받는
   * 호출. `race`·`any`는 다른 값이 거절만 할 때만 받는다: 다른 값이 먼저 이행하면 그 Promise의 뒤 거절은 아무도 보지 않는다)에,
   * 가져온 저장소 함수가 그 자리를 Promise 타입으로 받는 것을 더한다.
   */
  const takes = (call, index, isArray, element) =>
    callPasses(call, index, isArray, new Set(), element, false).kind !==
      "never" ||
    (!isArray && promiseParameter(call, index));
  /**
   * 부른 함수가 다른 저장소 파일에 몸과 함께 선언한 구현이고(타입 정보의 서명 선언이 `node_modules` 밖의 다른 파일에 있고 몸이 있다:
   * 가져온 도움, 그 도움이 돌려준 객체의 메서드) 그 자리의 인자를 Promise 타입으로 받는가. 그 함수는 자기 파일에서 받은 Promise를 같은
   * 기준으로 검사받는다(`tests/no-unmarked-later-await`의 매개변수 검사). 같은 파일의 함수는 몸으로 보고(`callPasses`), 함수 타입만
   * 있는 콜백은 무엇을 하는지 모른다. 받은 Promise를 담아 두기만 하는 구현과 이 규칙이 걸리지 않는 파일의 구현은 한계다.
   */
  const promiseParameter = (call, index) => {
    const services = sourceCode.parserServices;
    if (!services?.program) return false;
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
      return false;
    const parameter = signature.getParameters()[index];
    return (
      parameter !== undefined &&
      thenable(
        checker,
        checker.getTypeOfSymbolAtLocation(parameter, node),
        node
      )
    );
  };
  /**
   * 기다림까지의 분기 길(바깥부터)들이 모든 길을 덮는가: 분기 없는 기다림이 있거나, 한 분기 자리의 모든 쪽이 다시 덮인다. 부른 함수
   * 안에서 한 분기에서만 기다린 갈래(`conditional`)는 무엇으로도 덮이지 않는다.
   */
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

/**
 * 식이 test-cleanup의 awaitedLater인가. 이름이 아니라 출처로 본다(공용 판정 `originOf`): 다른 이름으로 가져오기, 이름공간의
 * `x.awaitedLater`, 그것을 받은 const·구조 분해, 동적 가져오기·require에서 꺼낸 것, 그 별칭. 같은 이름의 매개변수는 아니다.
 */
function awaitedLaterOrigin(context, node) {
  const origin = originOf(context.sourceCode.getScope(node), node);
  return (
    origin?.module !== undefined &&
    targetOf(context.filename, origin.module)?.file === cleanupFile &&
    origin.path.length === 1 &&
    origin.path[0] === "awaitedLater"
  );
}

/**
 * 타입이 기다릴 수 있는 값인가: 부를 수 있는 `then`이 있다(유니온이면 그런 갈래가 있다). 함수가 아닌 `then` 속성(`then?: "hold"`)은
 * 기다릴 값이 아니다. `at`은 그 타입을 읽은 TypeScript 노드다.
 */
function thenable(checker, type, at) {
  return (type.isUnion() ? type.types : [type]).some((each) => {
    const then = each.getProperty("then");
    return (
      then !== undefined &&
      checker.getTypeOfSymbolAtLocation(then, at).getCallSignatures().length > 0
    );
  });
}

/** `node`를 품은 가장 가까운 함수나 프로그램(기다림이 도는 자리). */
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

/** `fn`의 몸에서(안에 정의한 함수는 빼고) 기다리는 자리: `await`, `for await`. */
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

/**
 * 읽은 Promise를 넘겨받는 자리인가: 기다림·반환, `then`·`catch`·`finally`, 화살표 함수의 식 몸, 결과를 받는 호출의 인자(`takes`:
 * `Promise.all` 등 조합, `expect(…).rejects`, 받은 인자를 기다리는 같은 파일의 함수, 저장소의 시험 도움). 결과를 받지 않는 호출
 * (`Boolean(p)`, `expect(p).toBeDefined()`)의 인자는 넘김이 아니다. 배열은 그것을 받는 호출을 거쳐야 하고, 배열을 그대로 기다리거나
 * 돌려주면(`await [p]`) 넘겨받기가 아니다.
 */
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

/**
 * 객체 식 `object`(속성 값으로 넣은 객체 포함)를 함수가 돌려주는가: return의 값이나 화살표 함수의 몸. 돌려준 객체에 넣은 Promise는
 * 부른 쪽에 넘긴 것이고, 부른 쪽이 받은 이름을 다시 본다. 기다리거나 인자로 넘긴 객체는 그 속성의 결과를 받지 않는다.
 */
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

/**
 * `callee`가 전역 Promise의 실행기를 그대로 쓰는 생성자인가: 전역 Promise, 또는 전역 Promise를 잇고 자기 생성자를 두지 않은 같은
 * 파일의 클래스(`class Watched extends Promise<T> { then(…) {…} }`). 자기 생성자를 두면 실행기를 어떻게 부르는지 모른다.
 */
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

/**
 * 거절할 수 없는 Promise(gate)인가: 값 없이 이행한 전역 `Promise.resolve()`, 또는 전역 Promise(그 실행기를 그대로 쓰는 하위 클래스
 * 포함)의 실행기가 아무것도 받지 않거나 `resolve` 하나만 이름으로 받고, 그 resolve를 읽은 자리가 모두 거절을 만들 수 없다
 * (`settlesPlainly`: 값 없이 부르기 등, `new Promise((resolve) => child.once("exit", () => resolve()))`). resolve에 thenable을 넘기면
 * 그 거절을 따르고, 나머지 인수(`...settle`)·구조 분해로 받거나 function 실행기가 `arguments`를 읽으면 reject에 닿을 수 있다. 그러면 남은 거절의 길은 실행기가 만드는 동안
 * 동기로 던지는 것뿐이다(한계, CODING_STANDARDS.md#assertions). 값을 넘긴 `Promise.resolve(x)`는 그 값의 거절을 따른다.
 */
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

/**
 * 먼저 만든 Promise를 다른 것을 기다린 뒤에야 기다리면, 그 사이에 거절될 때 처리기가 없어 처리되지 않은 거절이 되고(실행 전체가
 * 엉뚱한 곳에서 실패), 앞의 기다림이 실패하면 그 Promise는 아무도 보지 않고 버려진다(CODING_STANDARDS.md#assertions, #287 STD-2).
 * 변수에 담은(선언·대입) Promise(타입 정보로 봄: `then`이 있는 값)를 같은 함수에서 넘겨받기(기다림·반환·인자·`then`·`catch`) 전에
 * 다른 `await`·`for await`가 오면 짚는다. 안에 정의한 함수(정리 콜백 등)에서의 기다림은 그 사이의 거절을 받지 않으므로 넘겨받기가
 * 아니다. 같은 함수에서 넘기지 않고 안에 정의한 함수만 읽으면(정리 단계에서만 기다림) 그 함수가 돌 때까지 처리기가 없으므로 짚는다. awaitedLater(@babojubot/process/test-cleanup)로 표시한 것과 거절할 수 없는 gate(`neverRejects`)는 짚지 않는다.
 * 객체 속성에 담은 Promise는 따라가지 않는다.
 */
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
        "`{{name}}`의 Promise를 만든 뒤 넘기기 전에 다른 것을 먼저 기다리거나, 나중에 도는 함수(정리 단계 등)만 그것을 기다립니다. 그 사이에 거절되면 처리되지 않은 거절로 엉뚱한 곳에서 실패하고, 앞의 기다림이 실패하면 이 Promise는 아무도 보지 않고 버려집니다. 바로 기다리거나 Promise.all로 함께 기다리고, 뒤에서 기다려야 하면 awaitedLater(@babojubot/process/test-cleanup)로 감싸 담으세요. CODING_STANDARDS.md#assertions",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const services = sourceCode.parserServices;
    if (!services?.program)
      throw new Error(
        "tests/no-unmarked-later-await needs type information (parserOptions.projectService)"
      );
    /** 값이 Promise처럼 기다릴 수 있는가(`thenable`). */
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
    /**
     * 타입이 thenable일 수 있는가: thenable이거나, 그렇지 않음이 증명되지 않는다(any·unknown·타입 매개변수, 무엇이든 담는 `object`·
     * 속성 없는 객체 타입 `{}`).
     */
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
    /**
     * resolve를 읽은 자리 `read`가 거절을 만들 수 없는가: 값 없이 부르기, thenable이 아님이 타입으로 증명되는 값 하나로 부르기, 그 자리가
     * 바라는 함수 타입(넘기는 인자·대입하는 자리)이 인수를 받지 않거나 첫 인수가 thenable이 아님이 증명될 때 넘기기. 그 밖(무엇을
     * 넘길지 모르는 자리, 나머지 인수)은 thenable을 넘겨 거절될 수 있다.
     */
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
     * `made`(만든 식)를 담은 `variable`을 같은 함수에서 넘겨받기 전에 다른 기다림이 오면 짚는다. 담는 식 자체를 그 자리에서 넘기면
     * (`await (starting = start())`) 다른 기다림보다 먼저 넘겨받은 것이다. `readOf`는 변수를 읽은 자리에서 그 Promise를 읽은 식을
     * 고른다(`withResolvers`의 결과는 `g.promise`). `known`이면 타입을 다시 보지 않는다.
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
       * 넘기는 읽기 `read`가 `top` 안에서 만든 자리부터의 모든 길에 있으면 넘긴 것으로 볼 자리. 만든 자리를 품은 곳에서 멈춘다(같은
       * 반복의 몸·같은 분기 안에서 만들고 넘기면 그 안에서는 한 길이다). if·조건식의 한쪽이면 다른 쪽도 다른 기다림보다 먼저 넘겨야
       * 하고, 그때 그 if가 넘긴 자리다. `&&`·`||`·`??`의 오른쪽, 반복의 몸, switch의 case, catch 절은 한 분기다.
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
    /** `Promise.withResolvers()`를 부른 식인가. */
    const resolvers = (init) =>
      init?.type === "CallExpression" &&
      comesFrom(sourceCode, init.callee, "global:Promise.withResolvers");
    /** 변수를 읽은 자리가 `g.promise`면 그 식. */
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
        // 구조 분해한 이름도 저마다 같은 검사를 받는다.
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

/** `parent`의 자식 `child`가 `parent` 안에서 한 분기인가: `&&`·`||`·`??`의 오른쪽, 반복의 몸·갱신, switch의 case, catch 절. */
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
 * `awaitedLater`(먼저 만들고 뒤에서 기다리는 Promise의 표시)는 빈 처리기를 붙이므로, 표시한 Promise를 정말 뒤에서 기다려야 한다
 * (CODING_STANDARDS.md#assertions). 기다리지 않으면 `tests/no-dropped-rejection`이 막는 거절 버리기가 이 함수 안으로 옮겨진 것과 같다.
 * 출처로 판정한다: `@babojubot/process/test-cleanup`·상대 경로 `test-cleanup`에서 가져온 `awaitedLater`(다른 이름 포함), 이름공간
 * 가져오기(그것을 받은 const 포함)의 `x.awaitedLater`, 그것을 받은 `const`, 이름공간·동적 가져오기에서 구조 분해한 이름. 짚는 모양:
 * - 부른 결과를 `const` 변수나 객체 속성(`child.exited = …`)에 바로 담지 않는 것(`awaitedLater(p);`, `await awaitedLater(p)`, 인자로 넘기기).
 * - 담은 `const`를 같은 파일 어디서도 기다리지 않는 것. 기다림의 판정은 `waiting`이 한다: 결과를 받는 호출(`Promise.all`,
 *   `expect(x).rejects`, 받은 인자를 기다리는 같은 파일의 함수, 가져온 함수, 타입 정보로 본 저장소 메서드의 첫 인자)만 값을 넘기고,
 *   무관한 호출(`await Boolean(x)`)은 아니다.
 * - 한 분기(if·조건식의 한쪽, `&&`의 오른쪽, 반복의 몸, catch)에서만 기다리는 것. 두 쪽에서 모두 기다리면 된다.
 * - 담은 속성을 같은 파일에서 같은 경로(루트 식별자·`this`의 이름과 속성 이름들, `child.exited`)로 읽어 기다리는 곳이 없는 것.
 *   경로로 따라갈 수 없는 자리(계산된 이름, 호출 결과의 속성)와 같은 객체를 다른 이름으로 읽는 것은 기다리지 않은 것으로 본다.
 * - 부르지 않고 함수 값으로 넘기거나 다시 내보내는 것(`items.map(awaitedLater)`, `export { awaitedLater } from …`). 결과를 따라갈 수 없다.
 * 속성을 다른 파일에서 읽어 기다리는 것은 따라가지 않아 짚는다. 루트는 이름으로 맞추므로 같은 이름으로 넘겨받은 객체(다른 함수의
 * 매개변수 `child`)는 같은 경로다. 실행되지 않는 기다림은 세지 않는다(#286 항목 21): 도달할 수 없는 코드(조기 `return`·`throw` 뒤)와,
 * 부르는 자리(호출의 callee)가 없거나 그런 함수만 부르는 이름 있는 함수 안(이름을 인자로 넘기거나 다른 이름에 담기만 한 것은 부르는
 * 것이 아니다; 내보내거나 돌려준 함수, 그 자리에 쓴 이름 없는 콜백, 메서드는 실행된다고 본다). 함수 안의 기다림은 그 함수를 부르는
 * 자리의 분기까지 이어 본다: 한 분기에서만 부르면 한 분기다(#291 외부 리뷰 2회차 STD-3).
 * `Promise.race`·`any` 안의 기다림은 다른 값이 모두 거절만 할 수 있을 때(시한을 거절로 끝내는 공용 within의 모양)만 센다. 다른 값이
 * 먼저 이행할 수 있으면 표시한 Promise가 정해지기 전에 끝나, 그 뒤의 거절을 기다리지 않는다. 그런 조합(과 가져온 저장소 도움)은 시한의
 * 거절로 끝날 수 있으므로, 그 거절이 시험 실패로 전파되는 자리에서만 센다: 거절을 성공으로 받는 `expect(…).rejects`·`.catch`·`then`의
 * 거절 처리기·`allSettled`를 거치면 세지 않고, try/catch로 받으면 거절이 나지 않은 길만 덮어 catch에서 다시 기다려야 한다
 * (#291 외부 리뷰 2회차 SPEC-1). 함수 안에서 그렇게 기다리면 그 함수를 부른 결과도 같은 기준으로 본다(#291 외부 리뷰 3회차 SPEC-1).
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
        "awaitedLater의 결과를 const 변수나 객체 속성에 바로 담지 않습니다. 이 함수는 빈 처리기를 붙여 거절을 감추므로, 담아 둔 Promise를 뒤에서 기다려야 그 실패가 시험에 닿습니다. 바로 기다릴 Promise면 awaitedLater 없이 await하세요. CODING_STANDARDS.md#assertions",
      notAwaited:
        "awaitedLater로 표시한 Promise를 이 파일에서 기다리지 않습니다. 빈 처리기가 그 거절을 감춰 실패해도 시험이 통과합니다. 뒤에서 await하거나(Promise.all·expect(…).rejects·받은 인자를 기다리는 함수 포함) 돌려주세요. 무관한 호출의 인자로 넣고 그 호출을 기다리는 것(await Boolean(x))은 기다림이 아닙니다. 기다릴 필요가 없으면 awaitedLater를 쓰지 말고 결과를 단언하세요. CODING_STANDARDS.md#assertions",
      awaitedInBranch:
        "awaitedLater로 표시한 Promise를 한 분기(if·조건식의 한쪽, &&·||의 오른쪽, 반복의 몸, catch, 한 분기에서만 부르는 함수 안, 시한으로 끝날 수 있는 조합을 기다린 try의 거절이 나지 않은 길)에서만 기다립니다. 다른 길로 가면 기다리지 않아 빈 처리기가 그 거절을 감춥니다. 분기 앞에서 기다리거나 모든 분기에서 기다리세요(try의 catch에서도). CODING_STANDARDS.md#assertions",
      notCalled:
        "awaitedLater를 부르지 않고 값으로 넘기거나 다시 내보냅니다. 표시한 Promise를 기다리는지 따라갈 수 없습니다. 그 자리에서 불러 결과를 담고 기다리세요. CODING_STANDARDS.md#assertions",
    },
  },
  create(context) {
    const { sourceCode } = context;
    /** 도달할 수 없는 코드의 기다림 자리(await·return). ESLint 코드 경로 분석으로 모은다. 화살표 함수의 식 몸은 그 함수가 실행되는지로 본다. */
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
    /** 모듈 경로 `source`가 test-cleanup.ts를 가리키는가(패키지 입구·상대 경로·확장자 없는 철자 모두). */
    const fromCleanup = (source) =>
      targetOf(context.filename, source)?.file === cleanupFile;
    /**
     * 식이 test-cleanup의 awaitedLater인가. 이름이 아니라 출처로 본다(공용 판정 `originOf`): 다른 이름으로 가져오기, 이름공간의
     * `x.awaitedLater`, 그것을 받은 const·구조 분해, 동적 가져오기·require에서 꺼낸 것, 그 별칭. 같은 이름의 매개변수는 아니다.
     */
    const isLaterOrigin = (node) => awaitedLaterOrigin(context, node);
    const isAwaitedLater = (identifier) => isLaterOrigin(identifier);
    /** `x.awaitedLater`의 x가 test-cleanup의 모듈 객체(그 별칭 포함)인가. */
    const namespaceMember = (member) => isLaterOrigin(member);
    /** 기다림이 없거나 한 분기에만 있으면 알린다. */
    const reportWaiting = (call, reads) => {
      const found = classify(reads);
      if (found === "never")
        context.report({ node: call, messageId: "notAwaited" });
      else if (found === "branch")
        context.report({ node: call, messageId: "awaitedInBranch" });
    };
    /** 부른 결과가 담긴 곳을 보고 알린다. */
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
    /** awaitedLater를 가리키는 자리 하나. 부르는 자리면 결과를 보고, const로 다시 받는 자리는 넘기고, 그 밖은 값으로 넘긴 것이다. */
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
        // 선언·가져오기·속성 이름 자리는 값을 쓰는 곳이 아니다.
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
      // 다시 내보내면 다른 파일에서 부른 결과를 따라갈 수 없다.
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

/** 출처가 vitest의 `vi.<name>`인가(가져오기·별칭·구조 분해 포함, 같은 이름의 지역 값은 아님). */
const isVi = (origin, name) =>
  origin?.module === "vitest" &&
  origin.path.length === 2 &&
  origin.path[0] === "vi" &&
  origin.path[1] === name;

/** 초기값을 감싼 TS 단언·`await`를 벗긴다(`[] as string[]`, `await vi.hoisted(async () => …)`). */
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

/** 그 선언이 `as const` 리터럴 안의 속성인가(객체·배열 리터럴, 괄호, satisfies만 거쳐 `as const`에 닿음). */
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

/** 속성이 읽기 전용인가: 모든 선언이 `readonly`이거나, 쓰기 접근자 없는 읽기 접근자이거나, `as const` 리터럴의 속성. */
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
 * 값의 선언된 타입이 바뀔 수 없는 모양인가(시험 코드의 공용 타입 판정). 선언으로 보장한 모양만 판정하고, 실행 중의 불변성은 증명하지
 * 않는다: 쓸 수 있는 원본을 읽기 전용 타입으로 담은 별칭, 쓸 수 있는 상태를 읽는 getter, 부를 때 바뀌는 상태를 읽는 함수도 참일 수
 * 있다(그 자리는 리뷰가 본다, CODING_STANDARDS.md#cleanup). 원시 타입, 함수 타입(속성 없음), 모든 속성이 읽기 전용이고 그
 * 속성 타입도 바뀔 수 없는 객체(`as const` 리터럴), 원소도 바뀔 수 없는 ReadonlyArray·읽기 전용 튜플만 참이다. any·unknown, 쓸 수 있는
 * 속성·색인, 바뀔 수 있는 배열·Map·Set·클래스 인스턴스(메서드는 쓸 수 있는 속성), 유니온의 한 갈래라도 바뀔 수 있으면 거짓이다. 순환하는
 * 타입은 방문 표시로 끊는다(판정 중인 것은 다른 갈래가 정한다).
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

/** 원시 값 리터럴(숫자·문자열·불리언·null, 식 없는 template, 부호 붙인 숫자)인가. 정규식은 쓸 수 있는 `lastIndex`를 가진 객체다. */
function primitive(node) {
  if (node?.type === "Literal") return !("regex" in node);
  if (node?.type === "TemplateLiteral") return node.expressions.length === 0;
  return node?.type === "UnaryExpression" && node.argument.type === "Literal";
}

/** 식 `outer`가 안의 식 `inner`의 값을 그대로 낼 수 있는가: TS 단언, `??`·`||`·`&&`의 한쪽, 조건식의 갈래. */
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

/** TS 단언으로 감싼 식이면 그 안의 식. */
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
 * 칸의 초기값에 담긴 함수 리터럴(묶음의 함수, `vi.hoisted` 콜백 안의 함수, `vi.fn`의 구현). 이 함수들은 대역이 부르는 도움이라 그 안의 칸
 * 읽기는 어디서 불러도 짚는다(꺼내 두었다가 await 뒤에 불러도 칸을 그때 읽는다). `vi.hoisted`의 콜백 자신은 처음 한 번 도는 몸이라 뺀다.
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
 * 한 파일의 대역이 시험이 바꿔 끼우는 그 파일의 칸을 아는 모양 밖에서 찾는 자리. 판정은 그 파일 안에서만 한다: 다른 파일의 값은 그
 * 파일이 자기 lint 차례에 같은 규칙으로 판정받는다. `factories`는 그 파일에서 대역을 만드는 들머리(vi.mock의 인라인 factory, 그 파일이
 * 내보낸 함수)다. 돌려주는 것: `{ node, messageId }` 목록.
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
  /** 형 자리(`typeof state` 형 주석)의 참조인가. 값을 읽지 않는다. */
  const inTypePosition = (node) => {
    for (let at = node.parent; at; at = at.parent)
      if (at.type === "TSTypeQuery") return true;
    return false;
  };
  // 칸: 모듈 범위 선언과 대역 쪽 자리가 쓰는 hoisted 콜백의 지역 선언. 값이 칸인지는 타입이 정한다(#286 현행 기준
  // 1절): 바뀔 수 없음이 증명되는 값만 칸이 아니다. 타입 정보가 없으면 선언만으로 증명되는 함수 리터럴·원시 값 리터럴만 칸이 아니다.
  const typed = source.parserServices;
  /** 이 이름(`identifier`, 초기값 `init`)의 값이 바뀔 수 없음이 증명되는가. */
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
  /** 함수 몸의 최상위 문장 가운데 `node`를 담은 것이 첫 await 문장보다 앞인가. 식 몸이면 그 식에 await가 없을 때만. */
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
  /** 판정 결과를 기억한다. 판정 중인 것은 거짓으로 두어 순환을 끊는다. 만드는 함수가 늘면 비운다. */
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
  /** 만든 대역 묶음을 담은 변수의 쓰임이 모두 건네는 자리이거나, 속성을 건네거나 대역 몸의 첫 await 전에 그 메서드를 부르는 자리인가. */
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
  /** 함수가 건네는 자리로만 가는 함수(대역)이거나 factory·만드는 함수인가: 그 함수가 돌려주는 값도 제품에 간다. */
  const returnsToProduct = (fn) =>
    factories.has(fn) ||
    remembered(fn, () =>
      fn.type === "FunctionDeclaration"
        ? usedOnlyAsValue(functionVariable(source, fn))
        : handedOver(fn)
    );
  /**
   * 값(`node`)이 제품에 건네는 자리로만 가는가: factory(또는 만드는 함수)가 돌려주는 식 안(객체·배열·펼치기·TS 단언을 거쳐도 됨),
   * 그런 자리로만 가는 const, 건네는 const 객체의 속성.
   */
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
  /** 모듈 범위에 함수 리터럴로 정의한 이름 붙은 함수인가(`function f`, `const f = 함수 리터럴`). */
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
  /** 같은 파일 안 함수 정의(`function f`·`const f = 함수 리터럴`)가 가리키는 함수 노드. */
  const definitionOf = (callee) => {
    if (callee.type !== "Identifier") return undefined;
    const variable = bindingOf(source, callee);
    const [def] = variable?.defs ?? [];
    if (def?.type === "FunctionName") return def.node;
    if (def?.type === "Variable" && isFunction(unwrapped(def.node.init)))
      return unwrapped(def.node.init);
    return undefined;
  };
  /**
   * 칸을 읽어도 되는 자리인가: (a) factory·만드는 함수의 몸, (b) 대역(factory 바로 안이나 모듈 범위 함수 리터럴, 생성기 아님, 제품에
   * 건네는 값으로만 쓰임)의 몸에서 첫 await를 담은 문장보다 앞.
   */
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
  /** 이 이름의 값을 담은 별칭(선언·대입)을 그릇으로 따라간다. */
  const aliasesFrom = (variable) => {
    for (const { identifier } of variable.references) {
      // 값을 그대로 넘기는 식(TS 단언, `??`·`||`·`&&`, 조건식의 갈래)을 거쳐도 같은 값을 담은 별칭이다.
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
  // 대역 쪽 자리가 쓰는 hoisted 값이면 그 콜백의 지역 칸도 본다.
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

/**
 * 모듈 경계 대역(`vi.mock(…, factory)`·`vi.doMock`)이 시험이 바꿔 끼우는 칸을 대역이 불린 뒤에 다시 찾으면, 그 사이 afterEach·본문이
 * 칸을 바꿀 때 앞 시험의 늦은 호출이 다음 시험의 설정·기록에 닿는다(#286 PR #300 외부 리뷰 2회차 `lease`, PR 3b-3b-2). 아는 모양만
 * 통과시키고 그 밖은 모두 짚는다(판정할 수 없는 것도 짚는다).
 * 칸: 모듈 범위의 `vi.hoisted(…)` 값(구조 분해 선언 포함)·가짜 함수(`vi.fn(…)`), 타입이 바뀔 수 없음이 증명되지 않는 `const`와 그
 * 별칭, `let`·`var`(값이 바뀔 수 있으면 그 별칭은 그릇), 그리고 대역 쪽 자리가 쓰는 hoisted 콜백의 지역 `let`과 바뀔 수 있는 지역 값
 * (콜백 몸 밖, 곧 그 안의 함수에서 읽으면 짚는다). 바뀔 수 없음은 타입 검사기로 증명하고(`unchangeableType`), 타입 정보가 없으면
 * 선언만으로 증명되는 함수 리터럴·원시 값 리터럴만 칸이 아니다.
 * 판정은 그 파일 안에서만 한다. 다른 파일의 값(공용 대역이 내보낸 함수·칸)은 그 파일이 시험 코드 범위에서 자기 lint 차례에 같은
 * 규칙으로 판정받는다(그 파일의 들머리는 내보낸 함수다).
 * 대역 쪽 자리: 들머리(vi.mock의 인라인 factory, 그 파일이 내보낸 함수)와 만드는 함수(들머리·만드는 함수의 몸에서 부르고 결과를
 * 건네는 같은 파일의 함수) 안, 그 안에서 이름이 쓰인 모듈 범위 값의 정의 안(쓰인 값이 다시 쓰는 값까지), 그리고 대역 쪽 자리가 쓰는
 * 칸의 초기값에 담긴 함수(도움) 안.
 * 대역 쪽 자리의 칸 참조가 통과하는 것은 둘뿐이다.
 * - (a) 들머리·만드는 함수의 몸에 바로 있는 참조(대역을 만들 때나 시험이 부를 때 한 번 돈다).
 * - (b) 참조를 감싼 가장 안쪽 함수가 대역이고(가장 가까운 바깥 함수가 factory·만드는 함수인 함수, 또는 모듈 범위에 함수 리터럴로 정의한
 *   이름 붙은 함수), 생성기가 아니고, 참조가 그 몸의 최상위 문장 가운데 첫 await(`for await` 포함, 안쪽 함수의 것은 빼고)를 담은 문장보다
 *   앞선 문장 안에 있다. 대역이란 제품에 건네는 값으로만 쓰이는 함수다: factory·만드는 함수가 돌려주는 식 안(객체·배열·펼치기·TS 단언·그
 *   식에만 쓰이는 const·건네는 const 객체의 속성을 거쳐도 됨), 또는 그런 클래스의 메서드(같은 클래스에서 `this.<그 메서드>`로 부르면 도움).
 *   대역 쪽 자리 안에서 부르거나 인수로 넘기면(도움·콜백) 대역이 아니다.
 * 그릇 칸 참조는 속성을 읽는 자리(`state.x`, `state.x(…)`), 구조 분해 선언(`const { x } = state`), 별칭, 가짜 함수 부르기(`hook(…)`)에서만
 * 받는다. 그릇 값 자체를 인수·속성 값·돌려주는 값으로 넘기면 그 너머의 늦은 읽기를 볼 수 없어 짚는다. 인라인이 아닌 factory 인자도 짚는다.
 */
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
      late: "대역이 시험이 바꿔 끼우는 모듈 칸을 대역 몸의 첫 await 앞이 아닌 자리(await 뒤, 콜백·도움·안쪽 함수, 칸 값을 넘긴 너머)에서 찾습니다. 그 사이 afterEach·본문이 칸을 바꾸면 앞 시험의 늦은 호출이 다음 시험의 설정·기록에 닿습니다. 대역 함수의 첫 await 전에 칸을 지역 값으로 잡고(`const { x } = state`) 그 뒤에는 잡은 것만 쓰세요. CODING_STANDARDS.md#cleanup",
      factory:
        "vi.mock의 factory를 인라인 함수로 두지 않아 대역이 칸을 언제 찾는지 판정할 수 없습니다. factory를 vi.mock 호출 안에 함수로 쓰세요. CODING_STANDARDS.md#cleanup",
    },
  },
  create(context) {
    const { sourceCode } = context;
    const factories = [];
    /** 이름으로 내보낸 것(`export { make }`). 끝에서 그 이름의 함수를 들머리로 푼다. */
    const exportedNames = [];
    /** 그 파일이 내보낸 함수(들머리 가운데 vi.mock factory가 아닌 것). */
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
        // 이름으로 내보낸 함수(`export { make }`)도 들머리다.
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

/** 호출 문맥을 이어 주는 Node 모듈(`AsyncLocalStorage`·`createHook` 등). */
const callContextModules = new Set(["async_hooks", "node:async_hooks"]);

/**
 * 시험 코드는 호출 문맥을 공용 도움(@babojubot/process/call-arming의 `callArming`: 결함, `callAttribution`: 실행 시도 귀속)으로만
 * 쓴다(CODING_STANDARDS.md#cleanup). 문맥을 따로 만들면 무장을 잡는 때(불린 순간)와 문맥이 없거나 끝났을 때의 답(결함 없음)이 파일마다
 * 달라진다. 그 모듈을 가져오는 모든 자리를 공용 가져오기
 * 판정(scripts/eslint-imports.mjs)으로 본다. 그 도움 파일은 eslint.config.js가 이 규칙에서 뺀다.
 */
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
      own: "{{source}}: 시험 코드는 호출 문맥을 callArming(@babojubot/process/call-arming)으로만 씁니다. 시험이 제품 호출을 `run(무장, () => 제품 호출, 그 시험의 testFolders)`로 감싸고, 대역은 불린 순간 `current()`로 무장을 잡으며 무장이 없거나 끝났으면 실패시키지 않습니다. 실행 시도 귀속은 callAttribution으로 씁니다. CODING_STANDARDS.md#cleanup",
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

export default {
  meta: { name: "babojubot-tests" },
  rules: {
    "no-cleanup-in-finally": noCleanupInFinally,
    "no-dropped-rejection": noDroppedRejection,
    "no-unawaited-later": noUnawaitedLater,
    "no-unmarked-later-await": noUnmarkedLaterAwait,
    "no-elapsed-time-assertion": noElapsedTimeAssertion,
    "no-expected-failure": noExpectedFailure,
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
  },
};
