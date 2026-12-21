import { insideFolder, realPlace } from "@babojubot/process/fs-swap";
import path from "node:path";
import type * as fsModule from "node:fs/promises";
import type * as processModule from "@babojubot/process";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import type { ProviderConnection } from "@babojubot/contracts";
import type { ContainerSettings } from "./container.ts";
import type { CallLimits } from "./test-folders.ts";
import type { createAntigravityProvider } from "./antigravity.ts";
import type { createCodexProvider } from "./codex.ts";

// `vi.mock("@babojubot/process")`·`vi.mock("node:fs/promises")` factory가 이 파일을 불러오므로 그 모듈들을 값으로 불러오지 않는다.
// 시험 파일은 대역 factory에서 `processDouble`·`fsDouble`만 부른다.

export type Operation = "symlink" | "writeFile" | "rename";
export type Gate = {
  claim: (operation: Operation, file: string) => Promise<void> | undefined;
};
export type Race = {
  afterRename?: (from: string, to: string) => Promise<void> | undefined;
  onRead?: (file: string) => void;
};
export type Refusal = { in: string; code: string; refused: string[] };

/** 실행 시도는 공용 실행(`launchTree`) 하나로만 띄우므로(감독 실행기로 띄워 cross-spawn을 거치지 않는다) 그 입구에서 명령을 본다. */
export let spawned: string[][] = [];
let gate: Gate | undefined;
let race: Race | undefined;
let refusal: Refusal | undefined;

export function setRace(next: Race | undefined) {
  race = next;
}

export function setRefusal(next: Refusal | undefined) {
  refusal = next;
}

/** 정리는 첫 동기 단계에서 gate를 연다: 그 뒤 실행을 멈추고 돌아오기를 기다리는 단계가 이 작업에 걸리지 않는다. */
export function resetGate() {
  gate = undefined;
}

export function resetDoubles(): undefined {
  refusal = undefined;
  spawned = [];
  race = undefined;
  return undefined;
}

export function processDouble(real: typeof processModule) {
  const launchTree = ((options: Parameters<typeof real.launchTree>[0]) => {
    spawned.push([...options.command, ...options.args]);
    return real.launchTree(options);
  }) as typeof real.launchTree;
  return { ...real, launchTree };
}

export function fsDouble(real: typeof fsModule) {
  return {
    ...real,
    symlink: (...args: Parameters<typeof real.symlink>) => {
      // 결함과 gate는 불린 순간(기다리기 전) 읽는다.
      const current = gate;
      if (refusal && insideFolder(refusal.in, String(args[1]))) {
        const link = String(args[1]);
        refusal.refused.push(realPlace(link));
        return Promise.reject(
          Object.assign(new Error(`${refusal.code}: cannot link`), {
            code: refusal.code,
          })
        );
      }
      const held = current?.claim("symlink", String(args[1]));
      return held
        ? held.then(() => real.symlink(...args))
        : real.symlink(...args);
    },
    rename: async (...args: Parameters<typeof real.rename>) => {
      // 끼움·gate는 불린 순간 잡는다. 기다린 뒤 칸을 다시 찾으면 그 사이 afterEach·다음 시험이 바꾼 것을 부른다.
      const afterRename = race?.afterRename;
      const held = gate?.claim("rename", String(args[0]));
      await held;
      await real.rename(...args);
      await afterRename?.(String(args[0]), String(args[1]));
    },
    readFile: ((...args: Parameters<typeof real.readFile>) => {
      race?.onRead?.(String(args[0]));
      return real.readFile(...args);
    }) as typeof real.readFile,
    writeFile: (...args: Parameters<typeof real.writeFile>) => {
      const held = gate?.claim("writeFile", String(args[0]));
      return held
        ? held.then(() => real.writeFile(...args))
        : real.writeFile(...args);
    },
  };
}

export function holdAt(
  owner: Pick<TieredOwner, "gate">,
  operation: Operation,
  matches: (file: string) => boolean
) {
  const held = owner.gate();
  const entered: { file?: string } = {};
  gate = {
    claim(asked, file) {
      if (entered.file !== undefined || asked !== operation || !matches(file))
        return undefined;
      entered.file = file;
      return held.wait(new AbortController().signal);
    },
  };
  return {
    arrived: held.arrived,
    entered: () => entered.file!,
    release: () => held.open(),
  };
}

export const fixture = (name: string) => path.resolve("test-fixtures", name);
export const control = (signal = new AbortController().signal) => ({
  signal,
  emit: async () => {},
});

export type CreateOptions = {
  dataDir: string;
  command?: readonly [string, ...string[]];
  container?: ContainerSettings;
  relay?: { upstream?: string; verified?: boolean };
};
export type Create = (options: CreateOptions) => ProviderConnection;

export type Connection = {
  readonly name: string;
  readonly id: string;
  readonly create: Create;
  /** 이 연결의 호출 끝 상한. 정리와 본문 기다림이 같이 쓴다. */
  readonly limits: CallLimits;
  /** 제품 폴더 안 로그인 자리. */
  readonly place: readonly string[];
  /** 로그인 전용 폴더의 원본 이름. */
  readonly original: string;
  readonly invalidOrganization: "throws" | "fails";
  /** 그 접근 토큰을 담은 연결의 로그인(합성)과, 중계가 그 로그인을 넣어 보내는 모델 요청 경로. */
  readonly login: (access: string) => string;
  readonly route: string;
};

export function connectionsFor(
  create: {
    codex: typeof createCodexProvider;
    antigravity: typeof createAntigravityProvider;
  },
  limits: { codex: CallLimits; antigravity: CallLimits }
) {
  return Object.freeze([
    {
      name: "Codex (app-server)",
      id: "codex",
      create: create.codex,
      limits: limits.codex,
      place: ["auth.json"],
      original: "auth.json",
      invalidOrganization: "throws",
      login: (access: string) =>
        JSON.stringify({
          tokens: { access_token: access, account_id: "synthetic-account" },
        }),
      route: "/responses",
    },
    {
      name: "Codex (exec)",
      id: "codex",
      create: (options: CreateOptions) =>
        create.codex({ ...options, mode: "exec" }),
      limits: limits.codex,
      place: ["auth.json"],
      original: "auth.json",
      invalidOrganization: "throws",
      login: (access: string) =>
        JSON.stringify({
          tokens: { access_token: access, account_id: "synthetic-account" },
        }),
      route: "/responses",
    },
    {
      name: "Antigravity",
      id: "antigravity",
      create: create.antigravity,
      limits: limits.antigravity,
      place: [".gemini", "antigravity-cli", "antigravity-oauth-token"],
      original: "antigravity-oauth-token",
      invalidOrganization: "fails",
      login: (access: string) =>
        JSON.stringify({
          token: {
            access_token: access,
            expiry: new Date(Date.now() + 3_600_000).toISOString(),
          },
        }),
      route: "/v1internal:streamGenerateContent",
    },
  ] as const satisfies readonly Connection[]);
}
