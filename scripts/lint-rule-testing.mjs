// 타입 정보를 쓰는 검사는 코드를 바꿀 때마다 TypeScript 프로그램을 다시 만들어 한 번에 100ms 가까이 든다. 그래서 확인할 규칙만 켜고,
// 그 규칙 중 하나라도 타입 정보를 쓸 때(`meta.docs.requiresTypeChecking`)만 타입 정보를 만든다.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { invariantBroken } from "@babojubot/contracts/failure";
import { ESLint } from "eslint";

const withoutTypes = {
  languageOptions: { parserOptions: { projectService: false, project: null } },
};

/** ESLint 기본 규칙은 플러그인에 없어 빈 meta가 되고, 타입 정보를 쓰지 않는다. */
async function configuredRules(repository) {
  const configs = (
    await import(pathToFileURL(`${repository}/eslint.config.js`).href)
  ).default;
  const plugins = new Map();
  for (const config of configs)
    for (const [space, plugin] of Object.entries(config.plugins ?? {}))
      for (const [name, rule] of Object.entries(plugin.rules ?? {}))
        plugins.set(`${space}/${name}`, rule.meta);
  const rules = new Map();
  for (const config of configs)
    for (const id of Object.keys(config.rules ?? {}))
      rules.set(id, plugins.get(id) ?? {});
  return rules;
}

/** 규칙이 돌지 않은 검사다: "잡지 않음"으로 읽히지 않게 멈춘다. 줄은 parser가 알릴 때만 있다. */
export class LintParseFailure extends Error {
  name = "LintParseFailure";
  /** @param {string} filePath @param {import("eslint").Linter.LintMessage} original */
  constructor(filePath, original) {
    super(`${filePath}: parsing failed: ${original.message}`);
    this.filePath = filePath;
    this.line = original.line;
    this.column = original.column;
    this.original = original;
  }
}

/** @param {string} filePath @param {readonly import("eslint").Linter.LintMessage[]} messages */
export function refuseUnparsed(filePath, messages) {
  const fatal = messages.find((message) => message.fatal);
  if (fatal) throw new LintParseFailure(filePath, fatal);
}

export const diagnostic = (ruleId, messageId) => ({ ruleId, messageId });

/** no-restricted-syntax는 항목마다 messageId가 같아 설정 묶음의 message로 진단을 가린다. */
export const restricted = (entry) => ({
  ruleId: "no-restricted-syntax",
  message: entry.message,
});

export const times = (count, identifier) =>
  Array.from({ length: count }, () => identifier);

export function identifierOf(message) {
  return message.ruleId === "no-restricted-syntax"
    ? { ruleId: message.ruleId, message: message.message }
    : { ruleId: message.ruleId, messageId: message.messageId };
}

/** ruleLinter의 결과를 [식별 값] 목록으로 비교하는 시험 도움을 만든다. */
export function lintIdentifiers(lint) {
  const idsOf = async (code, filePath, rules) =>
    (await lint(code, filePath, rules)).map(identifierOf);
  const reportedAs = async (code, filePath, rules, expected, label) => {
    const messages = await lint(code, filePath, rules);
    assert.deepEqual(messages.map(identifierOf), expected, label);
    return messages;
  };
  return { idsOf, reportedAs };
}

/** `rules`를 빼면 설정 전체(타입 정보 포함)로 검사해 모든 메시지를 돌려준다. */
export function ruleLinter(repository) {
  const everything = new ESLint({ cwd: repository });
  const known = configuredRules(repository);
  /** 같은 묶음은 타입 정보 프로그램을 함께 쓴다. */
  const linters = new Map();

  async function linterFor(rules) {
    const key = [...rules].sort().join(" ");
    if (!linters.has(key))
      linters.set(
        key,
        known.then((configured) => {
          const typed = rules.some((id) => {
            const meta = configured.get(id);
            // 설정이 걸지 않는 규칙을 고르면 아무것도 잡지 않아 "잡지 않는다"는 확인이 저절로 통과한다.
            if (!meta) invariantBroken(`eslint.config.js sets no rule ${id}`);
            return meta.docs?.requiresTypeChecking === true;
          });
          return new ESLint({
            cwd: repository,
            ruleFilter: ({ ruleId }) => rules.includes(ruleId),
            overrideConfig: typed ? [] : [withoutTypes],
          });
        })
      );
    return linters.get(key);
  }

  return async function lint(code, filePath, rules) {
    const eslint = rules ? await linterFor(rules) : everything;
    const [result] = await eslint.lintText(code, { filePath });
    refuseUnparsed(filePath, result.messages);
    return rules
      ? result.messages.filter((m) => rules.includes(m.ruleId))
      : result.messages;
  };
}
