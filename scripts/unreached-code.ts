// 제품과 개발 스크립트의 입구에서 닿지 않는 제품 선언을 찾는다. 시험 파일은 프로그램에 넣지 않으므로, 남는 것은 시험만 쓰거나 아무도
// 쓰지 않는 것이다. 문자열 속 코드, `any`를 거친 쓰임, 쓰기만 하는 기록, 제품도 쓰는 함수의 시험용 옵션은 보지 못한다.
import { isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";
import { codeFormatPattern } from "./test-files.mjs";

/** 파일의 몫. 두 몫 모두 불러오면 도는 코드가 입구이고, 닿지 않는 것은 제품 파일의 선언만 알린다. */
export type Role = "product" | "tool";

export class UnreachedCode extends Error {
  override name = "UnreachedCode";
  readonly code = "UNREACHED_CODE";
  readonly declared: string;
  readonly file: string;
  readonly line: number;
  constructor(declared: string, file: string, line: number) {
    super(
      `${file}:${line}: no product code or development script reaches ${declared}; delete it, or move it to the test helpers if a test needs it`
    );
    this.declared = declared;
    this.file = file;
    this.line = line;
  }
}

/** 가져오기를 풀지 못하면 그 너머의 쓰임이 모두 사라져, 쓰는 코드를 쓰지 않는다고 말한다. */
export class ImportUnresolved extends Error {
  override name = "ImportUnresolved";
  readonly code = "IMPORT_UNRESOLVED";
  readonly file: string;
  readonly specifier: string;
  constructor(file: string, specifier: string) {
    super(`${file}: the import of "${specifier}" could not be resolved`);
    this.file = file;
    this.specifier = specifier;
  }
}

export type UnreachedAnalysis = {
  /** 판정한 제품 선언의 수. */
  declarations: number;
  /** 입구에서 곧바로 닿는 선언의 수. */
  entered: number;
  unreached: UnreachedCode[];
};

/** 선언은 그 이름 노드로 가린다. */
type Key = ts.Node;
type Declared = {
  name: string;
  node: ts.Node;
  inside: Key | undefined;
  role: Role;
};
/** `entry`는 불러오면 도는 코드, `type`은 돌지 않는 형 선언이다. */
type Owner = Key | "entry" | "type";

const keyOf = (declaration: ts.Declaration): Key =>
  ts.getNameOfDeclaration(declaration) ?? declaration;

const named = (node: ts.NamedDeclaration) =>
  node.name !== undefined && !ts.isComputedPropertyName(node.name);

const nameOf = (declaration: ts.Declaration) => {
  const name = ts.getNameOfDeclaration(declaration);
  return name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))
    ? name.text
    : "";
};

const isTypeMember = (node: ts.Node) =>
  ts.isPropertySignature(node) || ts.isMethodSignature(node);

const isClassMember = (
  node: ts.Node
): node is
  ts.MethodDeclaration | ts.AccessorDeclaration | ts.PropertyDeclaration =>
  ts.isClassLike(node.parent) &&
  (ts.isMethodDeclaration(node) ||
    ts.isAccessor(node) ||
    ts.isPropertyDeclaration(node));

type ObjectMember = ts.ObjectLiteralElementLike & {
  parent: ts.ObjectLiteralExpression;
};
const isObjectMember = (node: ts.Node): node is ObjectMember =>
  ts.isObjectLiteralElementLike(node) &&
  ts.isObjectLiteralExpression(node.parent) &&
  !ts.isSpreadAssignment(node);

/** 그 자리에서 곧바로 부르는 함수(`(() => …)()`). */
function calledInPlace(node: ts.Node) {
  let at = node;
  while (ts.isParenthesizedExpression(at.parent)) at = at.parent;
  return ts.isCallExpression(at.parent) && at.parent.expression === at;
}

/** 맨 바깥의 `const a = …`·`const { a } = …`이면 그 변수 선언. */
function topLevelVariable(node: ts.Node): ts.VariableDeclaration | undefined {
  let at = node;
  while (ts.isBindingElement(at)) at = at.parent.parent;
  return ts.isVariableDeclaration(at) &&
    ts.isVariableStatement(at.parent.parent) &&
    ts.isSourceFile(at.parent.parent.parent)
    ? at
    : undefined;
}

/** 값을 받는 가져오기의 글자 이름. 코드가 아닌 파일(그림)은 뺀다. */
function moduleNames(source: ts.SourceFile) {
  const found: ts.StringLiteralLike[] = [];
  const visit = (node: ts.Node) => {
    const name =
      (ts.isImportDeclaration(node) && node.importClause !== undefined) ||
      ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? node.arguments[0]
          : undefined;
    if (
      name &&
      ts.isStringLiteralLike(name) &&
      !isBuiltin(name.text) &&
      (!name.text.startsWith(".") || codeFile.test(name.text))
    )
      found.push(name);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}
const codeFile = new RegExp(`\\.${codeFormatPattern}$`);

/** 내보내기가 없는 파일은 모듈 심볼이 없다. */
const loadedWithoutExports = (
  program: ts.Program,
  source: ts.SourceFile,
  specifier: string
) =>
  specifier.startsWith(".") &&
  program.getSourceFile(
    path.resolve(path.dirname(source.fileName), specifier)
  ) !== undefined;

export function analyzeUnreached(
  program: ts.Program,
  roleOf: (file: string) => Role | undefined,
  root: string
): UnreachedAnalysis {
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().flatMap((source) => {
    const role = roleOf(source.fileName);
    return role === undefined ? [] : [{ source, role }];
  });
  const declared = new Map<Key, Declared>();
  const ours = new Set(sources.map(({ source }) => source));
  const judged = (node: ts.Node) => ours.has(node.getSourceFile());

  const members = (type: ts.Type) =>
    type.isUnion() ? type.types : [checker.getNonNullableType(type)];
  const callable = (type: ts.Type) =>
    members(checker.getNonNullableType(type)).some(
      (each) => each.getCallSignatures().length > 0
    );

  const place = (node: ts.Node) => {
    const source = node.getSourceFile();
    return {
      file: path.relative(root, source.fileName).split(path.sep).join("/"),
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
    };
  };

  const propertiesNamed = (type: ts.Type | undefined, name: string) => {
    const found: ts.Symbol[] = [];
    const visit = (at: ts.Type) => {
      if (at.isUnionOrIntersection()) at.types.forEach(visit);
      const property = at.getProperty(name);
      if (property) found.push(property);
    };
    if (type) visit(checker.getNonNullableType(type));
    return found;
  };

  /** 객체가 받는 형이 그 이름을 정하면 쓰임은 그 형의 속성으로 본다. 무엇이든 받는 자리에 바로 적은 객체도 그 너머를 볼 수 없다. */
  const typedElsewhere = (member: ObjectMember) => {
    const contextual = checker.getContextualType(member.parent);
    return (
      contextual !== undefined &&
      ((contextual.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0 ||
        propertiesNamed(contextual, nameOf(member)).length > 0 ||
        members(contextual).some(
          (each) => each.getStringIndexType() !== undefined
        ))
    );
  };

  function collect(
    node: ts.Node,
    inside: { key: Key; name: string; role: Role }
  ) {
    const { role } = inside;
    const declare = (name: ts.Node, label = name.getText()) => {
      declared.set(name, { name: label, node: name, inside: inside.key, role });
      return { key: name, name: label, role };
    };
    let within = inside;
    if (
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      ts.isSourceFile(node.parent)
    )
      within = declare(keyOf(node), node.name?.text ?? "default");
    else if (
      (ts.isVariableDeclaration(node) || ts.isBindingElement(node)) &&
      ts.isIdentifier(node.name) &&
      topLevelVariable(node) !== undefined
    )
      within = declare(node.name);
    else if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node))
      within = { key: node, name: node.name.text, role };
    else if (
      (isClassMember(node) ||
        isTypeMember(node) ||
        (isObjectMember(node) && !typedElsewhere(node))) &&
      named(node) &&
      (ts.isAccessor(node) || callable(checker.getTypeAtLocation(node)))
    ) {
      const name = keyOf(node);
      declare(name, `${inside.name}.${name.getText()}`);
    }
    ts.forEachChild(node, (child) => collect(child, within));
  }
  for (const { source, role } of sources)
    collect(source, { key: source, name: "", role });

  /** 심볼이 가리키는 선언. 가져온 이름과 합친 형의 속성은 원래 선언까지 푼다. */
  const targets = (symbol: ts.Symbol | undefined): Key[] => {
    const found = new Set<Key>();
    const seen = new Set<ts.Symbol>();
    const follow = (at: ts.Symbol) => {
      if (seen.has(at)) return;
      seen.add(at);
      if (at.flags & ts.SymbolFlags.Alias) {
        follow(checker.getAliasedSymbol(at));
        return;
      }
      for (const declaration of at.declarations ?? []) {
        const key = keyOf(declaration);
        if (declared.has(key)) found.add(key);
      }
      for (const origin of checker.getRootSymbols(at)) follow(origin);
    };
    if (symbol) follow(symbol);
    return [...found];
  };

  /** `node`가 놓인 자리를 돌리는 선언. */
  function ownersOf(node: ts.Node): Owner[] {
    // 그것을 품은 식을 셈할 때 도는 호출 안에 있는가. 함수 본문은 그 함수를 부를 때 돈다.
    let runs: "read" | "called" | "body" = "read";
    for (
      let child = node, parent = node.parent;
      parent !== undefined;
      child = parent, parent = parent.parent
    ) {
      if (
        ts.isTypeAliasDeclaration(parent) ||
        ts.isInterfaceDeclaration(parent)
      )
        return ["type"];
      if (ts.isFunctionLike(parent) && !calledInPlace(parent)) runs = "body";
      else if (
        runs === "read" &&
        (ts.isCallExpression(parent) ||
          ts.isNewExpression(parent) ||
          ts.isTaggedTemplateExpression(parent))
      )
        runs = "called";
      if (
        isMethodOf(parent, child) &&
        ts.isObjectLiteralExpression(parent.parent)
      ) {
        const own = keyOf(parent);
        if (declared.has(own)) return [own];
        const contextual = checker.getContextualType(parent.parent);
        const keys = propertiesNamed(contextual, nameOf(parent)).flatMap(
          targets
        );
        if (keys.length > 0) return keys;
      }
      const key = ts.isBindingElement(parent)
        ? undefined
        : ts.isVariableDeclaration(parent)
          ? variableOwners(parent, child, runs === "called")
          : declarationOwner(parent, child);
      if (key !== undefined) return key;
    }
    return ["entry"];
  }
  const isMethodOf = (
    node: ts.Node,
    child: ts.Node
  ): node is
    ts.MethodDeclaration | ts.AccessorDeclaration | ts.PropertyAssignment =>
    ((ts.isMethodDeclaration(node) || ts.isAccessor(node)) &&
      node.name !== child) ||
    (ts.isPropertyAssignment(node) &&
      node.initializer === child &&
      ts.isFunctionLike(child));
  /** 불러올 때 도는 호출은 그 변수를 아무도 쓰지 않아도 돈다. */
  const variableOwners = (
    node: ts.VariableDeclaration,
    child: ts.Node,
    called: boolean
  ): Owner[] | undefined => {
    if (node.name === child || topLevelVariable(node) === undefined)
      return undefined;
    if (called) return ["entry"];
    const names: Key[] = [];
    const visit = (at: ts.Node) => {
      if (declared.has(at)) names.push(at);
      ts.forEachChild(at, visit);
    };
    visit(node.name);
    return names.length > 0 ? names : undefined;
  };
  const declarationOwner = (node: ts.Node, child: ts.Node) => {
    if (
      !ts.isFunctionDeclaration(node) &&
      !ts.isClassLike(node) &&
      !isClassMember(node)
    )
      return undefined;
    const key = keyOf(node);
    return key !== child && declared.has(key) ? [key] : undefined;
  };

  const next = new Map<Key, Set<Key>>();
  const entered = new Set<Key>();
  const connect = (owners: readonly Owner[], keys: readonly Key[]) => {
    for (const owner of owners)
      for (const key of keys) {
        if (owner === "type" || owner === key) continue;
        if (owner === "entry") entered.add(key);
        else {
          const known = next.get(owner);
          if (known) known.add(key);
          else next.set(owner, new Set([key]));
        }
      }
  };

  // 값이 다른 형의 자리로 넘어가면, 그 형의 속성을 쓰는 코드가 넘어온 값의 속성을 쓴다.
  // 돌고 도는 형이 있어 깊이를 끊는다. 더 얕은 자리에서 다시 만나면 그만큼 더 본다.
  const handed = new Map<ts.Type, Map<ts.Type, number>>();
  const deepest = 4;
  function handOver(to: ts.Type, from: ts.Type, depth: number): void {
    const target = checker.getNonNullableType(to);
    const given = checker.getNonNullableType(from);
    if (target === given || depth > deepest) return;
    const known = handed.get(target) ?? new Map<ts.Type, number>();
    if ((known.get(given) ?? Infinity) <= depth) return;
    handed.set(target, known.set(given, depth));
    if (target.isUnion()) {
      for (const each of target.types) handOver(each, given, depth);
      return;
    }
    if (given.isUnion()) {
      for (const each of given.types) handOver(target, each, depth);
      return;
    }
    if (target.getProperty("then") && given.getProperty("then")) {
      const awaited = checker.getAwaitedType(target);
      const settled = checker.getAwaitedType(given);
      if (awaited && settled) handOver(awaited, settled, depth + 1);
    }
    // 아무 이름이나 받는 자리는 넘어온 속성을 이름을 밝히지 않고 쓴다.
    if (target.getStringIndexType())
      connect(["entry"], checker.getPropertiesOfType(given).flatMap(targets));
    for (const property of checker.getPropertiesOfType(target)) {
      const same = given.getProperty(property.name);
      if (!same || same === property) continue;
      const readers = targets(property);
      const used = targets(same).filter((key) => !readers.includes(key));
      // 제품이 선언하지 않은 속성(라이브러리의 형)은 라이브러리가 부른다.
      connect(readers.length > 0 ? readers : ["entry"], used);
      if (property.declarations?.some(judged))
        handOver(
          checker.getTypeOfSymbol(property),
          checker.getTypeOfSymbol(same),
          depth + 1
        );
    }
    for (const [index, signature] of target.getCallSignatures().entries()) {
      const other = given.getCallSignatures()[index];
      if (!other) continue;
      handOver(signature.getReturnType(), other.getReturnType(), depth + 1);
      // 넘어온 함수가 인수를 읽으므로, 인수는 받는 형에서 그 함수로 흐른다.
      for (const [at, parameter] of other.getParameters().entries()) {
        const argument = signature.getParameters()[at];
        if (argument)
          handOver(
            checker.getTypeOfSymbol(parameter),
            checker.getTypeOfSymbol(argument),
            depth + 1
          );
      }
    }
  }

  /** 부모 형의 메서드를 다시 정의하면, 부모 형을 쓰는 코드가 그것을 부른다. */
  const overrides = (node: ts.ClassLikeDeclaration) => {
    for (const clause of node.heritageClauses ?? [])
      for (const parent of clause.types) {
        const base = checker.getTypeAtLocation(parent);
        for (const member of node.members) {
          if (!named(member)) continue;
          const property = base.getProperty(nameOf(member));
          if (!property) continue;
          const above = targets(property);
          connect(above.length > 0 ? above : ["entry"], [keyOf(member)]);
        }
      }
  };

  function read(node: ts.Identifier | ts.PrivateIdentifier) {
    const { parent } = node;
    if (
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      (declared.has(node) && !ts.isShorthandPropertyAssignment(parent))
    )
      return;
    if (ts.isTypeQueryNode(parent)) {
      // 형을 값에서 얻는 상수(schema, 이름 목록)는 그 형이 쓰임이다. 함수의 형을 묻는 것은 부르는 것이 아니다.
      if (!callable(checker.getTypeAtLocation(node)))
        connect(["entry"], targets(checker.getSymbolAtLocation(node)));
      return;
    }
    const owners = ownersOf(node);
    if (
      ts.isBindingElement(parent) &&
      ts.isObjectBindingPattern(parent.parent) &&
      (parent.propertyName ?? parent.name) === node &&
      ts.isIdentifier(node)
    )
      for (const property of propertiesNamed(
        checker.getTypeAtLocation(parent.parent),
        node.text
      ))
        connect(owners, targets(property));
    else if (ts.isShorthandPropertyAssignment(parent)) {
      const value = checker.getShorthandAssignmentValueSymbol(parent);
      connect(owners, targets(value));
      for (const property of propertiesNamed(
        checker.getContextualType(parent.parent),
        parent.name.text
      ))
        if (value)
          handOver(
            checker.getTypeOfSymbolAtLocation(property, node),
            checker.getTypeOfSymbolAtLocation(value, node),
            0
          );
    } else if (
      !(ts.isPropertyAssignment(parent) && parent.name === node) &&
      !(ts.isJsxAttribute(parent) && parent.name === node)
    )
      connect(owners, targets(checker.getSymbolAtLocation(node)));
  }

  /** 대괄호로 꺼낼 수 있는 속성: 열쇠의 형이 이름을 정하면 그것들, 아니면 모두. */
  function chosen(node: ts.ElementAccessExpression) {
    const object = checker.getTypeAtLocation(node.expression);
    const key = checker.getTypeAtLocation(node.argumentExpression);
    const keys = key.isUnion() ? key.types : [key];
    return keys.every((each) => each.isStringLiteral())
      ? keys.flatMap((each) => propertiesNamed(object, each.value))
      : checker.getPropertiesOfType(checker.getNonNullableType(object));
  }

  function connectUses(node: ts.Node) {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) read(node);
    if (ts.isElementAccessExpression(node))
      connect(ownersOf(node), chosen(node).flatMap(targets));
    if (ts.isClassLike(node)) overrides(node);
    if (ts.isExpression(node) && !ts.isPropertyAccessExpression(node.parent)) {
      const contextual = checker.getContextualType(node);
      if (contextual) handOver(contextual, checker.getTypeAtLocation(node), 0);
    }
    ts.forEachChild(node, connectUses);
  }
  for (const { source } of sources) {
    for (const name of moduleNames(source))
      if (
        checker.getSymbolAtLocation(name) === undefined &&
        !loadedWithoutExports(program, source, name.text)
      )
        throw new ImportUnresolved(place(source).file, name.text);
    connectUses(source);
  }

  const reached = new Set(entered);
  for (const key of reached)
    for (const other of next.get(key) ?? []) reached.add(other);
  return {
    declarations: [...declared.values()].filter(
      ({ role }) => role === "product"
    ).length,
    entered: entered.size,
    unreached: [...declared.values()]
      .filter(
        ({ node, inside, role }) =>
          role === "product" &&
          !reached.has(node) &&
          // 닿지 않는 class의 메서드는 class 하나로 알린다.
          !(inside && declared.has(inside) && !reached.has(inside))
      )
      .map(({ name, node }) => {
        const { file, line } = place(node);
        return new UnreachedCode(name, file, line);
      }),
  };
}
