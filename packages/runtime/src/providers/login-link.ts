import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import { continueAfterFailure } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { oneAtATime } from "./one-at-a-time.ts";

const warned = new Set<string>();
/** 권한 없는 Windows는 EPERM, 링크를 모르는 파일 시스템은 ENOTSUP·EOPNOTSUPP다. */
const noLinks = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP"]);
/** 원본을 옮기면 이미 있는 링크가 원본을 잃으므로, 이 자리로 로그인을 읽을 수 있으면 아무것도 옮기지 않는다. */
async function keepAtFallback(
  original: string,
  fallback: string,
  label: string,
  setAside: string
) {
  const readable = await stat(fallback).then(
    (found) => found.isFile(),
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  );
  if (readable) {
    const fallbackEntry = await lstat(fallback);
    if (fallbackEntry.isFile()) {
      const source = await lstat(original).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        }
      );
      if (source?.isFile()) {
        await mkdir(setAside, { recursive: true, mode: 0o700 });
        await rename(
          original,
          path.join(
            setAside,
            `${Date.now()}-${randomUUID()}-${path.basename(original)}`
          )
        );
        diagnostic(
          "warn",
          "login.spare-login-set-aside",
          "the login folder also held a login file; the connection folder's login is used and the other was moved to the connection's set-aside folder",
          { fields: { provider: label } }
        );
      }
    }
    return;
  }
  const source = await lstat(original).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!source?.isFile()) return;
  await mkdir(path.dirname(fallback), { recursive: true, mode: 0o700 });
  await rm(fallback, { recursive: true, force: true });
  await rename(original, fallback);
}
/**
 * 원본 자리의 보통 파일이 아닌 것(다른 곳을 가리키는 링크 등)은 지운다.
 * 남기면 이 컴퓨터에서 도는 프로그램이 로그인을 갱신할 때 링크를 따라가 그 파일을 덮어쓴다.
 */
async function linkLogin(
  original: string,
  fallback: string,
  at: string,
  label: string,
  setAside: string
): Promise<boolean> {
  await mkdir(path.dirname(original), { recursive: true, mode: 0o700 });
  await mkdir(path.dirname(at), { recursive: true, mode: 0o700 });
  const source = await lstat(original).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (source && !source.isFile())
    await rm(original, { recursive: true, force: true });
  const current = await lstat(at).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  // 링크로 도는 조직과 연결 폴더로 대신 도는 조직이 섞이면 서로 다른 로그인이나 사라진 원본을 읽으므로, 이미 있는 링크도 지금의 판정을 따른다.
  const temporary = `${at}.${randomUUID()}.link`;
  try {
    await symlink(original, temporary, "file");
  } catch (error) {
    if (noLinks.has((error as NodeJS.ErrnoException).code ?? "")) {
      if (!warned.has(label)) {
        warned.add(label);
        diagnostic(
          "warn",
          "login.links-unavailable",
          "this machine cannot create file links; runs share the connection folder",
          { fields: { provider: label }, cause: error }
        );
      }
      await keepAtFallback(original, fallback, label, setAside);
      return false;
    }
    throw error;
  }
  try {
    if (current?.isSymbolicLink() && (await readlink(at)) === original)
      return true;
    if (current?.isFile()) {
      if (at === fallback) await rename(at, original);
      else {
        await mkdir(setAside, { recursive: true, mode: 0o700 });
        await rename(
          at,
          path.join(
            setAside,
            `${Date.now()}-${randomUUID()}-${path.basename(at)}`
          )
        );
        diagnostic(
          "warn",
          "login.organization-login-set-aside",
          "a file at an organization's login place was moved to the connection's set-aside folder, not used as the connection's login",
          { fields: { provider: label } }
        );
      }
    } else if (current) await rm(at, { recursive: true, force: true });
    await rename(temporary, at);
  } finally {
    await continueAfterFailure(
      () => rm(temporary, { force: true }),
      (error) =>
        diagnostic(
          "warn",
          "login.temporary-link-kept",
          "a temporary login link could not be removed",
          { cause: error }
        )
    );
  }
  return true;
}

export function loginLink(options: {
  original: string;
  fallback: string;
  label: string;
  setAside: string;
}) {
  const { original, fallback, label, setAside } = options;
  return (at: string) =>
    oneAtATime(original, () =>
      linkLogin(original, fallback, at, label, setAside)
    );
}

/** 원본을 되돌려 옮기는 rename 두 번 사이에 읽으면 두 자리 모두 비어 있으므로 같은 원본의 링크 작업과 차례를 지킨다. */
export function readLogin(original: string, fallback: string) {
  return oneAtATime(original, () =>
    readFile(original, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return readFile(fallback, "utf8");
    })
  );
}
