import { randomUUID } from "node:crypto";
import { link, rename, unlink } from "node:fs/promises";
import path from "node:path";
import {
  failureCode,
  hasErrorCode,
  orIfMissing,
} from "@babojubot/contracts/failure";

/** `because`는 예상 밖의 실패일 때만 있다. 이름이 차지됐거나 링크를 만들 수 없는 디스크면 없다. */
export type Kept = { keptAs: string; because?: unknown };
export type Removal = "removed" | "missing" | "restored" | Kept;

/** `code`를 두어, 코드만 남기는 기록도 감싼 오류의 이름이 아니라 원래 원인을 남긴다. */
export class ConfirmFailed extends Error {
  override readonly name = "ConfirmFailed";
  readonly kept: "restored" | Kept;
  readonly code: string;
  constructor(cause: unknown, kept: "restored" | Kept) {
    super("the moved file could not be confirmed; it was not removed", {
      cause,
    });
    this.kept = kept;
    this.code = failureCode(cause);
  }
}

/**
 * 차지된 이름(EEXIST)을 바꾸지 않으려고 hard link로 되돌린다.
 * 링크를 만들 수 없는 디스크에서 옮긴 이름을 다시 열어 복사하면 그사이 그 이름에 놓인 다른 것(링크면 그 너머)을 원래 이름에 둘 수 있어 남겨 둔다.
 */
async function putBack(
  moved: string,
  file: string
): Promise<"restored" | Kept> {
  const keptAs = path.basename(moved);
  try {
    await link(moved, file);
  } catch (error) {
    if (hasErrorCode("EEXIST", "EPERM", "ENOTSUP", "EOPNOTSUPP")(error))
      return { keptAs };
    return { keptAs, because: error };
  }
  return (await removeMoved(moved)) ?? "restored";
}

async function removeMoved(moved: string): Promise<Kept | undefined> {
  try {
    await unlink(moved);
  } catch (error) {
    return { keptAs: path.basename(moved), because: error };
  }
  return undefined;
}

/**
 * 확인한 뒤 이름으로 지우면 그사이 같은 이름에 둔 다른 파일을 지우므로, 이 호출만 아는 이름으로 옮겨 확인한다.
 * 옮긴 이름을 찾아 바꿔 넣는 쪽은 막지 못하지만, 그런 쪽은 그 폴더의 파일을 이미 스스로 지울 수 있다.
 */
export async function removeConfirmed(
  file: string,
  confirm: (moved: string) => Promise<boolean>
): Promise<Removal> {
  const moved = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomUUID()}.removing`
  );
  const renamed = await orIfMissing(
    async () => {
      await rename(file, moved);
      return true;
    },
    hasErrorCode("ENOENT"),
    false
  );
  if (!renamed) return "missing";
  let confirmed: boolean;
  try {
    confirmed = await confirm(moved);
  } catch (error) {
    throw new ConfirmFailed(error, await putBack(moved, file));
  }
  if (!confirmed) return putBack(moved, file);
  return (await removeMoved(moved)) ?? "removed";
}
