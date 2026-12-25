import { openRegularFile } from "@babojubot/files";
import { continueAfterFailure, hasErrorCode } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { RuntimeFailure } from "./runtime-failure.ts";

/**
 * 링크·폴더·특수 파일·없는 경로(위 칸이 폴더가 아닌 경로 포함)는 `undefined`다.
 * 열 때와 그 직후 사이에 바뀐 자리(`code: "changed"`)와 그 밖의 열기·확인·읽기 오류는 던진다.
 */
export async function readRegularFile(
  file: string
): Promise<string | undefined> {
  let opened;
  try {
    opened = await openRegularFile(file);
  } catch (error) {
    if (hasErrorCode("ENOTDIR")(error)) return undefined;
    throw error;
  }
  if (typeof opened === "string") {
    switch (opened) {
      case "changed":
        throw new RuntimeFailure(
          "changed",
          "the file changed while it was opened"
        );
      case "missing":
      case "not-regular":
        return undefined;
    }
  }
  const { handle } = opened;
  try {
    return await handle.readFile("utf8");
  } finally {
    await continueAfterFailure(
      () => handle.close(),
      (error) =>
        diagnostic(
          "warn",
          "provider.file-handle-close-failed",
          "a file handle could not be closed",
          { cause: error }
        )
    );
  }
}
