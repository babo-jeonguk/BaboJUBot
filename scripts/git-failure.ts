export type GitFailureDetail =
  | {
      code: "GIT_FAILED";
      args: string[];
      status: number | null;
      signal: NodeJS.Signals | null;
      stderr: string;
    }
  | { code: "GITDIR_UNNAMED"; file: string };

function gitFailureText(detail: GitFailureDetail): string {
  switch (detail.code) {
    case "GIT_FAILED":
      return `git ${detail.args.join(" ")} failed (exit ${detail.status ?? detail.signal}): ${detail.stderr}`;
    case "GITDIR_UNNAMED":
      return `${detail.file} does not name a gitdir`;
  }
}

/** 실행된 git이 거절했거나, 읽은 `.git` 파일에 gitdir 줄이 없는 것이다. git을 띄우지 못한 오류는 그대로 던진다. */
export class GitFailure extends Error {
  override readonly name = "GitFailure";
  readonly code: GitFailureDetail["code"];
  readonly detail: GitFailureDetail;

  constructor(detail: GitFailureDetail) {
    super(gitFailureText(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}
