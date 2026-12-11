// 주석과 시험 제목이 함께 쓰는 작업 이력(이슈·PR 번호, 회차) 판정. 다른 저장소의 이슈(`owner/repo#번호`)·URL 조각·글자가 섞인
// 색 값은 이력이 아니고, `#` 뒤가 숫자뿐인 색 값은 이력으로 본다.
const historyMarker = /(?<![\w/])#\d+(?!\w)|\bPR ?#?\d|\d+ ?회차|\bround \d+/iu;
const regexText = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `repository`(`owner/repo`) 자신의 `owner/repo#번호`·이슈/PR URL도 이력으로 본다. */
export function workHistoryIn(repository) {
  const name = regexText(repository);
  const own = new RegExp(
    `(?<![\\w.-])${name}#\\d+(?!\\w)|github\\.com/${name}/(?:issues|pull)/\\d+`,
    "iu"
  );
  return (text) => historyMarker.test(text) || own.test(text);
}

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

/** 규칙 옵션 `{ repository }`의 모양. */
export const repositoryOption = {
  type: "object",
  properties: {
    repository: { type: "string", pattern: "^[\\w.-]+/[\\w.-]+$" },
  },
  required: ["repository"],
  additionalProperties: false,
};
