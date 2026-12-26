import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { continueAfterFailure } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";

/** 이 연결 폴더의 실행 기록과 폴더 기록이 있는 자리. */
export const recordFolder = (home: string) => path.join(home, "processes");

/** 쓰다 만 기록이 제 이름으로 보이지 않게 임시 이름으로 쓴 뒤 바꾼다. 적은 것을 쓰기 직전에 불려 동기다. */
export function placeRecord(file: string, record: object) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
    renameSync(temp, file);
  } catch (e) {
    continueAfterFailure(
      () => rmSync(temp, { force: true }),
      (cleanup) =>
        diagnostic(
          "warn",
          "recovery.temporary-record-kept",
          "a temporary process record could not be removed",
          { cause: cleanup }
        )
    );
    throw e;
  }
}
