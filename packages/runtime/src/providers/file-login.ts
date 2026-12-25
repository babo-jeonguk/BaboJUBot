import { mkdir } from "node:fs/promises";
import type { AttemptFolder } from "./attempt-folder.ts";
import path from "node:path";
import { credentialResidue, residueRefusalFor } from "./credential-relay.ts";
import { connectionFolders } from "./folders.ts";
import { loginLink, readLogin } from "./login-link.ts";
import { oneAtATime } from "./one-at-a-time.ts";
import {
  ConfirmFailed,
  inFolder,
  publishFile,
  removeConfirmed,
  type Kept,
  type Removal,
  type Unverifiable,
} from "@babojubot/files";
import { unreachable } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";

export type LoginPlaceStage = "stand-in" | "run";
export type LoginPlaceCode =
  "LOGIN_PLACE_NOT_FOLDER" | "LOGIN_PLACE_CHANGED" | "LOGIN_PLACE_GONE";

export class LoginPlaceRefusal extends Error {
  override readonly name = "LoginPlaceRefusal";
  readonly code: LoginPlaceCode;
  readonly stage: LoginPlaceStage;
  constructor(stage: LoginPlaceStage, code: LoginPlaceCode, message: string) {
    super(message);
    this.code = code;
    this.stage = stage;
  }
}

function unusablePlace(
  stage: LoginPlaceStage,
  found: Unverifiable,
  outcome: string
): LoginPlaceRefusal {
  const place = "the login place in the organization folder";
  switch (found) {
    case "link":
    case "not_folder":
      return new LoginPlaceRefusal(
        stage,
        "LOGIN_PLACE_NOT_FOLDER",
        `${place} is not a folder; ${outcome}`
      );
    case "changed":
      return new LoginPlaceRefusal(
        stage,
        "LOGIN_PLACE_CHANGED",
        `${place} changed while it was checked; ${outcome}`
      );
  }
}

export type FileLoginShape = {
  label: string;
  /** 원본은 연결의 로그인 전용 폴더에 같은 파일 이름으로 둔다. */
  loginFile: string;
  /** 권한이 빈 것은 조직 폴더에 두는 자리 표시다. */
  contents: (token: string) => string;
  isStandIn: (file: string) => Promise<boolean>;
};

export type AttemptLoginFile = { source: string; target: string };

export type PreparedLogin =
  | { refusal: string }
  | {
      refusal?: undefined;
      home: string;
      /** 격리 실행에만 있다. 돌려준 파일은 그 컨테이너에만 읽기로 넣는다. */
      attemptLogin?: (
        attempt: AttemptFolder,
        token: string
      ) => Promise<AttemptLoginFile>;
    };

export function fileLogin(
  dataDir: string,
  connectionId: string,
  shape: FileLoginShape
) {
  const folders = connectionFolders(dataDir, connectionId);
  const home = folders.connection;
  const original = path.join(home, "login", path.basename(shape.loginFile));
  const loginFolder = path.dirname(shape.loginFile);
  const loginParts = loginFolder === "." ? [] : loginFolder.split(path.sep);
  const loginName = path.basename(shape.loginFile);
  const loginFileIn = (productHome: string) =>
    path.join(productHome, shape.loginFile);
  const share = loginLink({
    original,
    fallback: loginFileIn(home),
    label: shape.label,
    setAside: path.join(home, "set-aside"),
  });
  const prepareConnection = async () => {
    await mkdir(home, { recursive: true, mode: 0o700 });
    await share(loginFileIn(home));
  };
  /** Docker는 넣을 자리가 있어야 하므로, 실행 시도마다 그 위에 자기 로그인 파일을 넣을 권한 없는 자리 표시를 둔다. */
  const placePlaceholder = async (organization: string) => {
    await oneAtATime(loginFileIn(organization), async () => {
      const placed = await inFolder(
        organization,
        loginParts,
        async (folder) => {
          const loginAt = folder.at(loginName);
          // 이미 있는 자리 표시는 바꾸지 않는다. 같은 조직의 다른 컨테이너가 그 위에 자기 로그인을 넣고 있을 수 있고, 파일을 바꾸면 그 연결이 떨어져 나간다.
          if (await shape.isStandIn(loginAt)) return;
          await publishFile(loginAt, shape.contents(""), { mode: 0o600 });
        },
        { create: true }
      );
      switch (placed.state) {
        case "reached":
          break;
        case "absent":
          throw new LoginPlaceRefusal(
            "stand-in",
            "LOGIN_PLACE_GONE",
            "the login place in the organization folder disappeared while it was prepared; the stand-in was not placed"
          );
        case "unverifiable":
          throw unusablePlace(
            "stand-in",
            placed.found,
            "the stand-in was not placed"
          );
        default: {
          unreachable(placed, "an unhandled folder state");
        }
      }
    });
  };
  const standIn = async (organization: string) => {
    const checked = await inFolder(organization, loginParts, (folder) =>
      shape.isStandIn(folder.at(loginName))
    );
    switch (checked.state) {
      case "reached":
        return checked.value;
      case "absent":
      case "unverifiable":
        // 확인한 흔적만 면제한다. 확인할 수 없으면 자리 표시가 아니라는 fail-closed 답이다.
        return false;
      default: {
        unreachable(checked, "an unhandled folder state");
      }
    }
  };
  const prepare = async (
    organizationId: string,
    isolated: boolean
  ): Promise<PreparedLogin> => {
    // 잘못된 조직 ID면 여기서 던진다. 로그인 파일은 아직 건드리지 않았다.
    const organization = folders.organization(organizationId);
    await prepareConnection();
    const loginAt = loginFileIn(organization);
    if (isolated) {
      const residue = await credentialResidue(
        organization,
        [shape.loginFile],
        original
      );
      const refusal = residueRefusalFor(residue);
      if (refusal !== undefined && !(await standIn(organization)))
        return { refusal };
      await mkdir(organization, { recursive: true, mode: 0o700 });
      return {
        home: organization,
        async attemptLogin(attempt, token) {
          const source = await attempt.credential(
            path.basename(shape.loginFile),
            shape.contents(token)
          );
          await placePlaceholder(organization);
          return { source, target: loginAt };
        },
      };
    }
    // 이 컴퓨터의 실행도 확인한 폴더를 거쳐 내려간다. 격리 실행이 남긴 폴더 링크는 격리를 끈 뒤에도 남아 있다.
    await mkdir(organization, { recursive: true, mode: 0o700 });
    const linked = await oneAtATime(loginFileIn(organization), async () => {
      const placed = await inFolder(
        organization,
        loginParts,
        async (folder) => {
          const at = folder.at(loginName);
          if (await shape.isStandIn(at)) {
            // 자리 표시인지 확인한 뒤 같은 이름에 그 조직의 컨테이너가 둔 파일은 확인한 것이 아니므로 지우지 않는다.
            // 남긴 위치는 폴더 handle의 경로(Linux `/proc/self/fd/…`)가 아니라 조직 폴더 기준으로 적어 handle을 닫은 뒤에도 찾게 한다.
            const warnKept = (kept: Kept) =>
              diagnostic(
                "warn",
                "login.stand-in-replacement-kept",
                "a file put in place of a login stand-in was kept in the organization folder",
                {
                  fields: {
                    provider: shape.label,
                    keptAs: path.join(...loginParts, kept.keptAs),
                  },
                  ...(kept.because !== undefined && { cause: kept.because }),
                }
              );
            let removal: Removal;
            try {
              removal = await removeConfirmed(at, shape.isStandIn);
            } catch (error) {
              if (
                error instanceof ConfirmFailed &&
                typeof error.kept === "object"
              )
                warnKept(error.kept);
              throw error;
            }
            if (typeof removal === "object") warnKept(removal);
            else
              switch (removal) {
                case "removed":
                case "missing":
                  break;
                case "restored":
                  diagnostic(
                    "warn",
                    "login.stand-in-replacement-restored",
                    "a file put in place of a login stand-in after it was checked was put back; it is not removed",
                    { fields: { provider: shape.label } }
                  );
                  break;
                default: {
                  unreachable(removal, "an unhandled removal");
                }
              }
          }
          return share(at);
        },
        { create: true }
      );
      switch (placed.state) {
        case "reached":
          break;
        case "absent":
          throw new LoginPlaceRefusal(
            "run",
            "LOGIN_PLACE_GONE",
            "the login place in the organization folder disappeared while it was prepared; the run was not started"
          );
        case "unverifiable":
          throw unusablePlace("run", placed.found, "the run was not started");
        default: {
          unreachable(placed, "an unhandled folder state");
        }
      }
      return placed.value;
    });
    const productHome = linked ? organization : home;
    await mkdir(productHome, { recursive: true, mode: 0o700 });
    return { home: productHome };
  };
  const read = () => readLogin(original, loginFileIn(home));
  return { home, original, loginFileIn, prepareConnection, prepare, read };
}
