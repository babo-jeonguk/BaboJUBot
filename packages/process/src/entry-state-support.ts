import { lstatSync } from "node:fs";
import { hasErrorCode } from "@babojubot/contracts";

const notThere = hasErrorCode("ENOENT");

/**
 * 시험이 항목이 있는지 없는지 단언할 때 쓴다. `existsSync`는 권한 거절 같은 조회 실패도 false로 접어 "없음"을 보이지 못한다.
 * 링크는 대상이 아니라 링크 자체를 본다. ENOENT만 없음이고, 다른 조회 실패는 그대로 던진다.
 */
export function entryState(target: string): "present" | "absent" {
  try {
    lstatSync(target);
    return "present";
  } catch (failure) {
    if (notThere(failure)) return "absent";
    throw failure;
  }
}
