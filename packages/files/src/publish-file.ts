import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { continueAfterFailure } from "@babojubot/contracts/failure";
import { diagnostic } from "@babojubot/contracts/diagnostic";

/** hard link 없이 `rename`만 써서 링크를 만들 수 없는 디스크에서도 된다. */
export async function publishFile(
  file: string,
  contents: string,
  options: { mode: number }
): Promise<void> {
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomUUID()}.tmp`
  );
  try {
    await writeFile(temporary, contents, { flag: "wx", mode: options.mode });
    await rename(temporary, file);
  } catch (error) {
    await continueAfterFailure(
      () => rm(temporary, { force: true }),
      (cleanup) =>
        diagnostic(
          "warn",
          "files.temporary-file-kept",
          "a temporary file could not be removed",
          { cause: cleanup }
        )
    );
    throw error;
  }
}
