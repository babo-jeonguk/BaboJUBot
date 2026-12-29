import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import {
  continueAfterFailure,
  hasErrorCode,
  orIfProbeFailed,
  unreachable,
  type Execution,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { inFolder, openRegularFile, type Unverifiable } from "@babojubot/files";
import type { AttemptFolder } from "./attempt-folder.ts";
import { residueRefusalFor, type ResidueCheck } from "./credential-relay.ts";
import {
  connectionFolders,
  type ContainerHome,
  type HostHome,
} from "./folders.ts";
import { loginLink, readLogin } from "./login-link.ts";

export type LoginPlaceCode =
  "LOGIN_PLACE_NOT_FOLDER" | "LOGIN_PLACE_CHANGED" | "LOGIN_PLACE_GONE";

export class LoginPlaceRefusal extends Error {
  override readonly name = "LoginPlaceRefusal";
  readonly code: LoginPlaceCode;
  constructor(code: LoginPlaceCode, message: string) {
    super(message);
    this.code = code;
  }
}

function unusablePlace(found: Unverifiable): LoginPlaceRefusal {
  const place = "the login place in the organization folder";
  switch (found) {
    case "link":
    case "not_folder":
      return new LoginPlaceRefusal(
        "LOGIN_PLACE_NOT_FOLDER",
        `${place} is not a folder; the run was not started`
      );
    case "changed":
      return new LoginPlaceRefusal(
        "LOGIN_PLACE_CHANGED",
        `${place} changed while it was checked; the run was not started`
      );
  }
}

/** 만드는 것은 덮어쓰지 않는 한 번의 열기다. 이미 있으면 바꾸지 않고, 링크가 하나인 빈 일반 파일일 때만 쓴다. */
async function emptyFileAt(at: string): Promise<ResidueCheck> {
  try {
    await (await open(at, "wx", 0o600)).close();
    return { state: "none" };
  } catch (error) {
    if (!hasErrorCode("EEXIST")(error)) throw error;
  }
  const opened = await openRegularFile(at);
  switch (opened) {
    case "missing":
    case "changed":
      return { state: "unverified", reason: "changed_while_checked" };
    case "not-regular":
      return { state: "unverified", reason: "not_regular" };
  }
  const { handle, info } = opened;
  await continueAfterFailure(
    () => handle.close(),
    (error) =>
      diagnostic(
        "warn",
        "login.mount-place-close-failed",
        "the handle of a login place could not be closed",
        { cause: error }
      )
  );
  if (info.nlink !== 1n) return { state: "unverified", reason: "not_regular" };
  return { state: info.size === 0n ? "none" : "left" };
}

/** Docker는 실행 시도의 로그인 파일을 있는 자리 위에만 붙인다. 그 자리는 비밀이 없는 빈 파일이고, 같은 조직의 컨테이너가 함께 쓴다. */
async function mountPlace(
  home: ContainerHome,
  parts: readonly string[],
  name: string
): Promise<ResidueCheck> {
  return orIfProbeFailed(
    async (): Promise<ResidueCheck> => {
      const placed = await inFolder(
        home.path,
        parts,
        (folder) => emptyFileAt(folder.at(name)),
        { create: true }
      );
      switch (placed.state) {
        case "reached":
          return placed.value;
        case "absent":
          return { state: "unverified", reason: "changed_while_checked" };
        case "unverifiable":
          return { state: "unverified", reason: "path_unverifiable" };
      }
    },
    { state: "unverified", reason: "unreadable" },
    (error) =>
      diagnostic(
        "warn",
        "login.mount-place-unverified",
        "the place an isolated run's login is mounted over could not be checked",
        { cause: error }
      )
  );
}

export type FileLoginShape = {
  label: string;
  /** 원본은 연결의 로그인 전용 폴더에 같은 파일 이름으로 둔다. */
  loginFile: string;
  contents: (token: string) => string;
};

export type AttemptLoginFile = { source: string; target: string };

export type PreparedLogin =
  | { refusal: string }
  | { refusal?: undefined; home: HostHome; attemptLogin?: undefined }
  | {
      refusal?: undefined;
      home: ContainerHome;
      /** 돌려준 파일은 그 컨테이너에만 읽기로 넣는다. */
      attemptLogin: (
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
  const prepareContainer = async (
    organization: ContainerHome
  ): Promise<PreparedLogin> => {
    await mkdir(organization.path, { recursive: true, mode: 0o700 });
    const refusal = residueRefusalFor(
      await mountPlace(organization, loginParts, loginName)
    );
    if (refusal !== undefined) return { refusal };
    return {
      home: organization,
      attemptLogin: async (attempt, token) => ({
        source: await attempt.credential(loginName, shape.contents(token)),
        target: loginFileIn(organization.path),
      }),
    };
  };
  const prepareHost = async (organization: HostHome): Promise<HostHome> => {
    await mkdir(organization.path, { recursive: true, mode: 0o700 });
    const placed = await inFolder(
      organization.path,
      loginParts,
      (folder) => share(folder.at(loginName)),
      { create: true }
    );
    switch (placed.state) {
      case "reached":
        return placed.value ? organization : folders.withoutLinks();
      case "absent":
        throw new LoginPlaceRefusal(
          "LOGIN_PLACE_GONE",
          "the login place in the organization folder disappeared while it was prepared; the run was not started"
        );
      case "unverifiable":
        throw unusablePlace(placed.found);
      default:
        return unreachable(placed, "an unhandled folder state");
    }
  };
  const prepare = async (
    organizationId: string,
    execution: Execution
  ): Promise<PreparedLogin> => {
    // 잘못된 조직 ID면 여기서 던진다. 로그인 파일은 아직 건드리지 않았다.
    const organization = folders.home(organizationId, execution);
    await prepareConnection();
    return organization.execution === "container"
      ? prepareContainer(organization)
      : { home: await prepareHost(organization) };
  };
  const read = () => readLogin(original, loginFileIn(home));
  return { home, original, loginFileIn, prepareConnection, prepare, read };
}
