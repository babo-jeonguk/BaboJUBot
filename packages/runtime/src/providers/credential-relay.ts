import http from "node:http";
import https from "node:https";
import { createHash, randomBytes } from "node:crypto";
import { lstat, readlink } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import {
  continueAfterFailure,
  hasErrorCode,
  isDisconnect,
  orIfMissing,
  orIfProbeFailed,
  orIfUnreadable,
  type CredentialRelayEndpoint,
  unreachable,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { inFolder, type Folder } from "@babojubot/files";
import { relayIdentityHeaders } from "./relay.ts";
import { passAnswer } from "./answer-flow.ts";
import { recordGrantDrained } from "./users-ended.ts";
import { RuntimeFailure } from "./runtime-failure.ts";

export type RelayInjection = {
  headers: Record<string, string>;
  /** 계정 ID처럼 비밀이 아닌 값은 넣지 않는다. */
  secrets: readonly string[];
};

export type RelayRoute = {
  method: string;
  /** 정확히 같아야 한다(query는 그대로 넘긴다). */
  path: string;
  upstreamPath?: string;
  authorize?: (credential: string) => RelayInjection;
  /** 비밀이 아니다. 있으면 중계는 이 경로에서 연결의 원본을 읽지 않는다. */
  fixed?: Record<string, string>;
};

/** 공통 확인을 건너뛰는 진입점은 없다. */
export type RelayProfile = {
  /** 요청의 Host·경로가 상류를 바꾸지 못한다. */
  upstream: string;
  routes: readonly RelayRoute[];
  /** 던지면 그 원본을 쓸 수 없다. */
  authorize: (credential: string) => RelayInjection;
  /** 소문자 이름이다. */
  droppedHeaders?: readonly string[];
};

export type RelayGrant = {
  token: string;
  organizationId?: string;
  runId?: string;
  /** 어댑터는 이것으로 프로그램을 멈추고 실행 시도를 실패로 끝낸다. */
  failed: AbortSignal;
  /** 여러 번 불러도 된다. */
  revoke: () => void;
};

export type CredentialRelay = CredentialRelayEndpoint & {
  /** 실행 시도가 끝나면 부른 쪽이 `revoke`한다. */
  grant: (scope: RelayGrantScope) => RelayGrant;
};

/** 조직·실행을 주면, 실행 시도 중계가 요청에 덮어쓴 신원(`x-babojubot-relay-*`)과 맞는 요청만 받는다. */
export type RelayGrantScope = {
  signal: AbortSignal;
  organizationId?: string;
  runId?: string;
};

type GrantState = {
  organizationId?: string;
  runId?: string;
  expiresAt: number;
  inflight: Set<{ destroy: () => void }>;
  failure: AbortController;
  release: () => void;
  work: GrantWork;
};

type GrantWork = ReturnType<typeof grantWork>;

/** 원본 읽기는 끊을 수 없어 거둔 뒤에도 이어지므로, 거둔 뒤 남은 요청 일이 다 끝나야 한 번 알린다. */
function grantWork() {
  const drained = Promise.withResolvers<void>();
  let open = 0;
  let revoked = false;
  const check = () => {
    if (revoked && open === 0) drained.resolve();
  };
  return {
    drained: drained.promise,
    enter() {
      open++;
      let left = false;
      return () => {
        if (left) return;
        left = true;
        open--;
        check();
      };
    },
    revoke() {
      revoked = true;
      check();
    },
  };
}

/** 거두지 못한 권한이 오래 남지 않게 한다. */
const grantLifetimeMs = 12 * 60 * 60 * 1000;

const droppedRequestHeaders = new Set([
  "host",
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
  "proxy-authorization",
  "proxy-connection",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  // 상류에 조직·실행 시도 ID를 보내지 않는다.
  relayIdentityHeaders.organization,
  relayIdentityHeaders.run,
]);
const droppedResponseHeaders = new Set([
  "set-cookie",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "trailer",
  "upgrade",
  "proxy-authenticate",
]);

const redirects = new Set([301, 302, 303, 307, 308]);

function keep(
  headers: http.IncomingHttpHeaders,
  dropped: ReadonlySet<string>
): http.OutgoingHttpHeaders {
  const kept: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers))
    if (value !== undefined && !dropped.has(name)) kept[name] = value;
  return kept;
}

const secretsFingerprint = (secrets: readonly string[]) =>
  createHash("sha256")
    .update([...secrets].sort().join("\n"))
    .digest("hex");

const deny = (res: http.ServerResponse, status: number, code: string): void => {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code } }));
};

/** 원본의 앞부분일 수 있는 끝 조각만 다음 조각이 올 때까지 잡아 둔다. 변형된 반향(인코딩·잘린 값)은 막지 못한다. */
function echoGuard(secrets: readonly string[]): Transform {
  const secretBytes = secrets
    .filter((secret) => secret.length > 0)
    .map((secret) => Buffer.from(secret));
  let held = Buffer.alloc(0);
  return new Transform({
    transform(chunk, _encoding, callback) {
      const buffer = Buffer.concat([held, chunk]);
      if (secretBytes.some((secret) => buffer.includes(secret))) {
        callback(new RuntimeFailure("credential_echoed", "credential echoed"));
        return;
      }
      let keep = 0;
      for (const secret of secretBytes)
        for (let k = Math.min(secret.length - 1, buffer.length); k > keep; k--)
          if (
            buffer.subarray(buffer.length - k).equals(secret.subarray(0, k))
          ) {
            keep = k;
            break;
          }
      held = Buffer.from(buffer.subarray(buffer.length - keep));
      callback(null, buffer.subarray(0, buffer.length - keep));
    },
    flush(callback) {
      callback(null, held);
    },
  });
}

/**
 * 프로그램마다 인증 header가 다르다: OpenCode의 무료 모델은 `Authorization`에 공개 키를 두고 권한은 `x-api-key`에만 싣는다.
 * Google 프로토콜 Go 모델의 `x-goog-api-key` 경로는 중계에 없어 "경로 거부"가 되지만, 이미 `droppedRequestHeaders`에 있어 상류에는 닿지 않는다.
 */
function presentedTokens(req: http.IncomingMessage): string[] {
  const found: string[] = [];
  const authorization = req.headers.authorization;
  if (typeof authorization === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
    if (match) found.push(match[1]!);
  }
  const key = req.headers["x-api-key"];
  if (typeof key === "string" && key) found.push(key);
  const google = req.headers["x-goog-api-key"];
  if (typeof google === "string" && google) found.push(google);
  return found;
}

type RelayFailure = "unreadable" | "rejected" | "unusable";

export function createCredentialRelay(options: {
  profile: RelayProfile;
  /** 권한을 확인한 요청에서만 부른다. */
  credential: () => Promise<string | null | undefined>;
  verified: boolean;
  now?: () => number;
}): CredentialRelay {
  const { profile } = options;
  const now = options.now ?? Date.now;
  const upstream = new URL(profile.upstream);
  const client = upstream.protocol === "https:" ? https : http;
  const dropped = new Set([
    ...droppedRequestHeaders,
    ...(profile.droppedHeaders ?? []).map((name) => name.toLowerCase()),
  ]);
  const grants = new Map<string, GrantState>();
  const listeners = new Set<() => void>();
  let failed = false;
  /** 같은 로그인이 다시 읽혀도 풀지 않는다: 로그인을 고쳐야 풀린다. */
  let failedWith: string | null = null;

  const secretsOf = (credential: string): string[] | undefined =>
    orIfUnreadable(() => {
      const secrets = profile
        .authorize(credential)
        .secrets.filter((secret) => secret.length > 0);
      return secrets.length > 0 ? secrets : undefined;
    }, undefined);

  const revoke = (token: string, failure: boolean) => {
    const state = grants.get(token);
    if (!state) return;
    grants.delete(token);
    state.release();
    if (failure)
      state.failure.abort(
        new RuntimeFailure(
          "CREDENTIAL_RELAY_REVOKED",
          "credential relay failed"
        )
      );
    for (const request of state.inflight) request.destroy();
    state.inflight.clear();
    state.work.revoke();
  };
  const fail = (cause: RelayFailure, credential?: string) => {
    if (!failed) {
      failed = true;
      const secrets =
        credential === undefined ? undefined : secretsOf(credential);
      failedWith = secrets ? secretsFingerprint(secrets) : null;
      diagnostic(
        "error",
        "credential-relay.grants-stopped",
        "the relay stopped using the connection's login; isolated runs on it stop",
        { fields: { reason: cause } }
      );
    }
    // 권한을 먼저 거둬 프로그램이 다시 시도해도 상류에 닿지 못하게 한 뒤 알린다.
    for (const token of [...grants.keys()]) revoke(token, true);
    for (const listener of listeners) listener();
  };
  const read = async () =>
    continueAfterFailure(
      async () => (await options.credential())?.trim() || undefined,
      (error) =>
        diagnostic(
          "warn",
          "credential-relay.credential-unread",
          "the relay could not read its credential",
          { cause: error }
        )
    );

  return {
    verified: options.verified,
    failed: () => failed,
    async recover() {
      if (!failed) return;
      const credential = await read();
      const secrets = credential ? secretsOf(credential) : undefined;
      if (secrets && secretsFingerprint(secrets) !== failedWith) {
        failed = false;
        failedWith = null;
      }
    },
    onFailure(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    grant({ signal, organizationId, runId }) {
      if (failed)
        throw new RuntimeFailure(
          "CREDENTIAL_GRANT_REFUSED",
          "credential relay is not available"
        );
      // 거두지 못하고 만료된 권한을 정리한다.
      for (const [token, state] of grants)
        if (state.expiresAt <= now()) revoke(token, false);
      const token = randomBytes(32).toString("base64url");
      const failure = new AbortController();
      const stop = () => revoke(token, false);
      const work = grantWork();
      grants.set(token, {
        organizationId,
        runId,
        expiresAt: now() + grantLifetimeMs,
        inflight: new Set(),
        failure,
        release: () => signal.removeEventListener("abort", stop),
        work,
      });
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      const issued: RelayGrant = {
        token,
        organizationId,
        runId,
        failed: failure.signal,
        revoke: stop,
      };
      recordGrantDrained(issued, work.drained);
      return issued;
    },
    handle(req, res) {
      // 경로를 받은 요청의 일을 권한에 센다. 답을 넘기기 시작하면 그 답의 끝이 넘겨받는다.
      let leave: (() => void) | undefined;
      void (async () => {
        // 이 중계가 발급한 권한인 값만 본다. 서로 다른 권한 둘을 실은 요청은 어느 실행인지 정할 수 없어 거부한다.
        const known = [
          ...new Set(presentedTokens(req).filter((value) => grants.has(value))),
        ];
        if (known.length !== 1) return deny(res, 401, "relay_grant_invalid");
        const token = known[0]!;
        const state = grants.get(token)!;
        if (state.expiresAt <= now()) {
          revoke(token, false);
          return deny(res, 401, "relay_grant_invalid");
        }
        // 격리 실행의 중계는 요청에 그 실행 시도의 신원을 덮어써 넣는다. 다른 조직·실행의 중계로 온 권한은 원본을 읽기 전에 거부한다.
        const relayOrganization =
          req.headers[relayIdentityHeaders.organization];
        if (
          (relayOrganization !== undefined ||
            req.headers[relayIdentityHeaders.run] !== undefined) &&
          (relayOrganization !== state.organizationId ||
            req.headers[relayIdentityHeaders.run] !== state.runId)
        )
          return deny(res, 401, "relay_grant_invalid");
        const target = new URL(req.url ?? "/", "http://relay.invalid");
        const method = (req.method ?? "GET").toUpperCase();
        const route = profile.routes.find(
          (candidate) =>
            candidate.method === method && candidate.path === target.pathname
        );
        if (!route) return deny(res, 403, "relay_route_refused");
        leave = state.work.enter();
        // 거둔 뒤나 프로그램이 연결을 끊은 뒤 끝난 원본 읽기는 쓰지 않는다.
        let gone = false;
        res.once("close", () => {
          gone = true;
        });
        let credential: string | undefined;
        if (!route.fixed) {
          const pending = { destroy: () => res.destroy() };
          state.inflight.add(pending);
          credential = await read();
          state.inflight.delete(pending);
          if (gone) return;
          if (grants.get(token) !== state)
            return deny(res, 401, "relay_grant_invalid");
          if (!credential) {
            fail("unreadable");
            return deny(res, 503, "relay_unavailable");
          }
        }
        let secrets: readonly string[] = [];
        let outgoing: http.ClientRequest;
        try {
          let headers: http.OutgoingHttpHeaders;
          if (route.fixed) {
            headers = {
              ...keep(req.headers, dropped),
              ...route.fixed,
              "accept-encoding": "identity",
            };
          } else {
            const injection = (route.authorize ?? profile.authorize)(
              credential!
            );
            secrets = injection.secrets.filter((secret) => secret.length > 0);
            if (secrets.length === 0)
              throw new RuntimeFailure(
                "CREDENTIAL_INJECTION_EMPTY",
                "no secret to inject"
              );
            headers = {
              ...keep(req.headers, dropped),
              ...injection.headers,
              // 프로그램의 값이 상류에 닿지 않게 한다. 압축 응답은 원본을 확인할 수 없어 거부한다.
              "accept-encoding": "identity",
            };
          }
          const base = upstream.pathname.replace(/\/$/, "");
          outgoing = client.request({
            protocol: upstream.protocol,
            hostname: upstream.hostname,
            port: upstream.port || undefined,
            method,
            path: `${base}${route.upstreamPath ?? route.path}${target.search}`,
            headers,
          });
        } catch (error) {
          diagnostic(
            "warn",
            "credential-relay.request-not-sent",
            "the relay could not send a request upstream",
            { cause: error }
          );
          if (!route.fixed) fail("unusable", credential);
          return deny(res, 503, "relay_unavailable");
        }
        const leaveWithAnswer = leave;
        leave = undefined;
        // 중계가 끊은 것(떠남·취소)이 먼저 알려지므로 뒤따르는 상류 오류를 상류 장애로 남기지 않는다.
        const answer = passAnswer<"guard">(outgoing, res, (end) => {
          done();
          leaveWithAnswer();
          switch (end.by) {
            // 프로그램이 끝까지 받았거나 먼저 떠났거나, 중계가 스스로 거부했거나, 실행 취소·권한 회수로 중계가 끊었다. 모두 답이다.
            case "complete":
            case "requester":
            case "refused":
            case "cancelled":
              return;
            case "upstream":
              if (res.headersSent) {
                diagnostic(
                  "warn",
                  "credential-relay.answer-broke-off",
                  "an upstream answer broke off",
                  { cause: end.error }
                );
                return;
              }
              diagnostic(
                "warn",
                "credential-relay.upstream-unreachable",
                "the relay could not reach the upstream; it answered 502",
                { cause: end.error }
              );
              deny(res, 502, "relay_upstream_failed");
              return;
            // 거르개가 답에서 넣은 비밀을 찾아 멈췄다. 중계 자신의 판단이므로 늘 남긴다.
            case "guard":
              diagnostic(
                "warn",
                "credential-relay.answer-stopped",
                "the relay stopped passing an upstream answer",
                { cause: end.error }
              );
              return;
            default: {
              unreachable(end, "an unhandled answer end");
            }
          }
        });
        const inflight = { destroy: answer.cancel };
        state.inflight.add(inflight);
        const done = () => state.inflight.delete(inflight);
        outgoing.on("response", (incoming) => {
          const status = incoming.statusCode ?? 502;
          // 거부로 먼저 끝냈으므로 그 뒤의 상류 오류가 거부를 끊지 않는다.
          if (redirects.has(status)) {
            answer.refuse();
            return deny(res, 502, "relay_redirect_refused");
          }
          // 권한을 확인한 요청이 거부됐으면 원본 로그인이 거부된 것이다. 연결을 실패로 두고 모든 권한을 거둬, 프로그램의 재시도가 상류에 닿지 않게 한다.
          // 고정 값 경로의 거부는 연결의 로그인과 상관없으므로 그대로 넘긴다.
          if (status === 401 && !route.fixed) {
            answer.refuse();
            fail("rejected", credential);
            return deny(res, 503, "relay_login_rejected");
          }
          // 압축 응답은 안에서 원본을 확인할 수 없다. 상류에 압축하지 않은 응답을 요청했으므로, 그래도 압축해 오면 거부한다.
          const encoding = incoming.headers["content-encoding"];
          if (
            encoding !== undefined &&
            String(encoding).trim().toLowerCase() !== "identity"
          ) {
            answer.refuse();
            return deny(res, 502, "relay_response_refused");
          }
          // 주입한 비밀이 그대로 돌아오면 프로그램에 넘기지 않는다. 연결은 실패로 두지 않는다.
          if (
            secrets.some((secret) =>
              Object.values(incoming.headers).some((value) =>
                value === undefined
                  ? false
                  : (Array.isArray(value) ? value : [value]).some((one) =>
                      one.includes(secret)
                    )
              )
            )
          ) {
            answer.refuse();
            return deny(res, 502, "relay_response_refused");
          }
          res.writeHead(status, keep(incoming.headers, droppedResponseHeaders));
          // 본문을 막아 끊어도 프로그램이 상태와 header를 읽도록 먼저 보낸다.
          res.flushHeaders();
          // 고정 값 경로에는 넣은 비밀이 없어 거르개를 두지 않는다.
          const upstreamAnswer = { stream: incoming, by: "upstream" as const };
          answer.pass(
            route.fixed
              ? [upstreamAnswer]
              : [
                  upstreamAnswer,
                  { stream: echoGuard(secrets), by: "guard" as const },
                ]
          );
        });
        req.pipe(outgoing);
        // 프로그램의 요청이 중간에 끊기면 중계가 상류 요청을 끊는다. 그 뒤의 상류 오류는 그 끊김의 결과다.
        req.on("error", (error) => {
          if (!isDisconnect(error))
            diagnostic(
              "warn",
              "credential-relay.run-request-broke-off",
              "a run's request broke off",
              { cause: error }
            );
          answer.cancel();
        });
      })()
        .catch((error: unknown) => {
          diagnostic(
            "warn",
            "credential-relay.request-failed",
            "the relay failed a request",
            { cause: error }
          );
          deny(res, 500, "relay_failed");
        })
        .finally(() => leave?.());
    },
  };
}

export const residueRefusal =
  "조직 제품 폴더에 로그인 기록이 남아 있어 격리 실행을 시작하지 않았습니다.";

/** `changed_while_checked`는 여는 사이 자리가 바뀌었거나 복사하는 사이 내용이 바뀐 경우다. */
export type ResidueUnverified =
  | "path_unverifiable"
  | "not_regular"
  | "unreadable"
  | "too_large"
  | "changed_while_checked";
export type ResidueCheck =
  | { state: "left" }
  | { state: "none" }
  | { state: "unverified"; reason: ResidueUnverified };
export const residueUnverifiedRefusal: Record<ResidueUnverified, string> = {
  path_unverifiable:
    "조직 제품 폴더의 로그인 자리로 가는 길에 링크나 폴더가 아닌 것이 있어 남은 로그인을 확인하지 못했습니다. 격리 실행을 시작하지 않았습니다. 그 자리를 확인하세요.",
  not_regular:
    "조직 제품 폴더의 로그인 자리에 일반 파일이 아닌 것(링크·특수 파일)이 있어 남은 로그인을 확인하지 못했습니다. 격리 실행을 시작하지 않았습니다. 그 자리를 확인하세요.",
  unreadable:
    "조직 제품 폴더의 로그인 기록을 읽지 못해 남은 로그인을 확인하지 못했습니다. 격리 실행을 시작하지 않았습니다. 서버 기록에서 원인을 확인하세요.",
  too_large:
    "로그인 저장소가 확인할 수 있는 크기보다 커서 남은 로그인을 확인하지 못했습니다. 격리 실행을 시작하지 않았습니다.",
  changed_while_checked:
    "로그인 저장소가 확인 중에 바뀌어 남은 로그인을 확인하지 못했습니다. 격리 실행을 시작하지 않았습니다. 다시 실행하세요.",
};

export function residueRefusalFor(check: ResidueCheck): string | undefined {
  switch (check.state) {
    case "left":
      return residueRefusal;
    case "none":
      return undefined;
    case "unverified":
      return residueUnverifiedRefusal[check.reason];
  }
}

/** 결과를 모르면 격리 실행을 시작하지 않는다(fail closed). */
const unreadableResidue: ResidueCheck = {
  state: "unverified",
  reason: "unreadable",
};

/** 확인할 수 없는 경로는 남은 로그인으로 접지 않고 확인하지 못한 것으로 돌려준다. 비밀값은 읽지 않는다. */
export async function credentialResidue(
  home: string,
  paths: readonly string[],
  known?: string
): Promise<ResidueCheck> {
  for (const relative of paths) {
    const residue = await orIfProbeFailed(
      () => residueAt(home, relative, known),
      unreadableResidue,
      (error) =>
        diagnostic(
          "warn",
          "credential-relay.login-path-unverified",
          "a login path in the organization folder could not be checked",
          { cause: error }
        )
    );
    if (residue.state !== "none") return residue;
  }
  return { state: "none" };
}

/** 남은 로그인이 없다고 할 수 있는 것은 가는 길의 칸이 실제로 없을 때뿐이다. 링크·폴더가 아닌 것·바뀐 칸은 확인하지 못한 것이다. */
export async function residueInFolder(
  root: string,
  parts: readonly string[],
  use: (folder: Folder) => Promise<ResidueCheck>
): Promise<ResidueCheck> {
  const result = await inFolder(root, parts, use);
  switch (result.state) {
    case "reached":
      return result.value;
    case "absent":
      return { state: "none" };
    case "unverifiable":
      return { state: "unverified", reason: "path_unverifiable" };
  }
}

/**
 * 가는 길의 칸이 실제로 없으면 없음이고, 자리에 무엇이 있으면 알려진 원본을 가리키는 링크만 없음이다.
 * 링크 너머는 확인할 수 없으므로 남은 로그인으로 본다.
 */
async function residueAt(
  home: string,
  relative: string,
  known: string | undefined
): Promise<ResidueCheck> {
  const names = relative.split(path.sep === "/" ? "/" : /[/\\]/);
  const name = names.pop();
  if (name === undefined) return { state: "none" };
  return residueInFolder(home, names, async (folder) => {
    const at = folder.at(name);
    const found = await orIfMissing(
      () => lstat(at),
      hasErrorCode("ENOENT", "ENOTDIR"),
      undefined
    );
    if (!found) return { state: "none" };
    if (!found.isSymbolicLink() || known === undefined)
      return { state: "left" };
    return (await readlink(at)) !== known
      ? { state: "left" }
      : { state: "none" };
  });
}
