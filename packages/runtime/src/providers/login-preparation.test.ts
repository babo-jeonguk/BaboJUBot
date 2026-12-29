import type { CredentialRelayEndpoint } from "@babojubot/contracts";
import type { CredentialRelay } from "./credential-relay.ts";
import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import { createLateWork, listeningAddress } from "@babojubot/process";
import type { Acquiring } from "@babojubot/process/test-cleanup";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import type { RunRequest } from "@babojubot/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { environmentSchema, jsonLines, runMountsIn } from "../testing.ts";
import { z } from "zod";
import { fixtureFile, runtimeFakes } from "./fake-programs-support.ts";
import { createAntigravityProvider } from "./antigravity.ts";
import { createCodexProvider } from "./codex.ts";
import type { ContainerSettings } from "./container.ts";
import {
  attachedRelayHub,
  request,
  antigravityCallLimits,
  codexCallLimits,
} from "./test-support.ts";
import { insideFolder, stageTierMs } from "@babojubot/process/test-support";
import { acquireListener } from "@babojubot/process/test-cleanup";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { connectionFolders, OrganizationIdRefusal } from "./folders.ts";
import { providerOwnership } from "./test-folders.ts";
import {
  connectionsFor,
  control,
  holdAt,
  resetDoubles,
  resetGate,
  setRace,
  setRefusal,
  launches,
} from "./login-preparation-doubles-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 로그인 준비 시험 폴더가 만들어지기까지. */
    LOGIN_PREP_FOLDER: Record<string, never>;
    /** 로그인 준비 시험의 파일 읽기·쓰기·확인. */
    LOGIN_PREP_IO: Record<string, never>;
    /** 로그인 준비 시험의 파일 대역 gate에 닿기까지. */
    LOGIN_PREP_GATE: Record<string, never>;
    /** 로그인 준비 시험의 리네임 완료 신호를 기다리기까지. */
    LOGIN_PREP_RENAME: Record<string, never>;
    /** 로그인 준비 시험의 중계 요청이 넘겨받아지기까지. */
    LOGIN_PREP_HANDED: Record<string, never>;
    /** 맡긴 중계 요청이 응답을 내기까지. */
    LOGIN_PREP_REQUEST: Record<string, never>;
    /** 로그인 준비 시험의 HTTP 조회가 끝나기까지. */
    LOGIN_PREP_HTTP: Record<string, never>;
    /** 연결 폴더가 맡긴 실행이 시작을 거절하기까지. */
    LOGIN_PREP_RUN_REFUSAL: Record<string, never>;
  }
}

vi.mock("@babojubot/process", async (original) =>
  (await import("./login-preparation-doubles-support.ts")).processDouble(
    await original()
  )
);
vi.mock("node:fs/promises", async (original) =>
  (await import("./login-preparation-doubles-support.ts")).fsDouble(
    await original()
  )
);

/**
 * 정리는 붙잡은 작업을 풀고 실행에 멈춤 신호를 보내 돌아오기를 기다린 뒤 서버를 닫고 대역 칸을 되돌리며, 모두 확인했을 때만 폴더를 지운다.
 * 실행이 돌아온 것은 그 프로그램이 끝났다는 증거가 아니다: 제품 프로바이더는 프로그램의 끝을 확인하지 못해도 정상으로 돌아온다.
 */
const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const providers = providerOwnership(folders);
/** 거절은 실행을 시작하기 전의 확인에서 나므로 그 획득의 상한(기본 `step`)으로 기다린다. */
const runRefusal = (running: Acquiring<unknown>) =>
  folders.rejection(running, "LOGIN_PREP_RUN_REFUSAL");
// 대역 칸 되돌리기는 시험마다 맨 먼저 맡겨 맨 나중에 놓는다(실행이 돌아온 뒤). gate는 정리의 첫 동기 단계에서 끈다(붙잡힌 작업 풀기와
// 함께, 실행을 멈추기 전).
beforeEach(() => {
  folders.atClose(resetGate);
  folders.own(async () => resetDoubles(), "the doubles' reset");
});
/** 정리는 첫 동기 단계에서 gate를 연다: 그 뒤 실행을 멈추고 돌아오기를 기다리는 단계가 이 작업에 걸리지 않는다. */
function hold() {
  const gate = folders.gate();
  return {
    held: () => gate.wait(new AbortController().signal),
    release: () => gate.open(),
  };
}
const listen = async (handler: http.RequestListener) => {
  const server = await acquireListener(
    folders,
    () => http.createServer(handler),
    { port: 0, host: "127.0.0.1" },
    "a mock server"
  );
  return `http://127.0.0.1:${listeningAddress(server).port}`;
};

const connections = connectionsFor(
  {
    codex: createCodexProvider,
    antigravity: createAntigravityProvider,
  },
  { codex: codexCallLimits, antigravity: antigravityCallLimits }
);

/** 연결은 중계의 받는 쪽만 알린다. 권한을 직접 내어 보는 시험은 내주는 쪽도 있는 중계여야 한다. */
const grants = (
  relay: CredentialRelayEndpoint
): relay is CredentialRelayEndpoint & Pick<CredentialRelay, "grant"> =>
  "grant" in relay && typeof relay.grant === "function";

async function setup(connection: (typeof connections)[number]) {
  const made = await folders.within(
    folders.make("babojubot-login-prep-"),
    "LOGIN_PREP_FOLDER"
  );
  const root = await folders.step("LOGIN_PREP_IO", () => realpath(made));
  // 받은 환경을 남기고 끝나는 프로그램이라 프로바이더 실행은 실패하지만, 프로세스를 띄웠는지·어느 폴더로 띄웠는지는 남는다.
  // 컨테이너 안에서 돌면 붙인 자리(FAKE_DOCKER_MOUNTS)를 그때 모두 훑어 로그인 내용이 든 파일을 남긴다.
  // 실행 시도의 임시 자리는 실행이 끝나면 지워지므로 끝난 뒤에는 볼 수 없다.
  const script = path.join(root, "dump-env.cjs");
  const dump = path.join(root, "env.jsonl");
  const scans = path.join(root, "mount-scans.jsonl");
  const state = path.join(root, "docker-state");
  const folder = path.join(root, "providers", connection.id);
  const original = path.join(folder, "login", connection.original);
  await folders.step("LOGIN_PREP_IO", async () => {
    await writeFile(
      script,
      `require("node:fs").appendFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env) + "\\n");
if (process.env.FAKE_DOCKER_MOUNTS !== undefined)
  require(${JSON.stringify(fixtureFile("mount-scan.ts"))}).scanMounts(${JSON.stringify(scans)}, "synthetic-login");`
    );
    await mkdir(state);
    await mkdir(path.dirname(original), { recursive: true });
    await writeFile(original, '{"synthetic-login":1}', { mode: 0o600 });
  });
  const dumper: [string, ...string[]] = fake.written(script);
  const container: ContainerSettings = {
    docker: [
      ...fake("fake-docker.mjs"),
      state,
      JSON.stringify({ codex: dumper, agy: dumper }),
    ],
    image: "babojubot-runner-test",
    owner: "owner-test",
    relay: attachedRelayHub(folders),
    lateWork: createLateWork(),
  };
  const upstreamSeen: (string | undefined)[] = [];
  const upstream = await listen((req, res) => {
    upstreamSeen.push(req.headers.authorization);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const created = connection.create({
    dataDir: root,
    command: dumper,
    container,
    relay: { upstream, verified: true },
  });
  const provider = providers.ownProvider(created, connection.limits);
  const relay = present(
    provider.credentialRelay,
    "the connection's credential relay"
  );
  if (!grants(relay))
    throw new TestEvidenceFailure({
      code: "UNEXPECTED_KIND",
      what: "the connection's credential relay",
      expected: "a relay that grants",
      actual: Object.keys(relay).join(),
    });
  const handed: { onHanded?: () => void } = {};
  const relayUrl = await listen((req, res) => {
    relay.handle(req, res);
    handed.onHanded?.();
  });
  /** 살아 있는 권한이면 403(경로 거절), 거둔 권한이면 401이다. */
  const relayStatus = async (token: string) =>
    folders.step(
      "LOGIN_PREP_HTTP",
      async (signal) => {
        const response = await fetch(`${relayUrl}/not-a-route`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          signal,
        });
        const status = response.status;
        await response.body?.cancel();
        return status;
      },
      { cancel: { endMs: stageTierMs.step } }
    );
  const requestFor = async (organizationId: string): Promise<RunRequest> => {
    const input = request();
    input.identity.organizationId = organizationId;
    input.context.organization.id = organizationId;
    const shared = path.join(root, "organizations", organizationId, "shared");
    await folders.step("LOGIN_PREP_IO", () =>
      mkdir(shared, { recursive: true })
    );
    return {
      ...input,
      workspace: { cwd: shared, organization: shared },
    };
  };
  const organization = (organizationId: string) =>
    connectionFolders(root, connection.id).host(organizationId).path;
  const loginAt = (organizationId: string) =>
    path.join(organization(organizationId), ...connection.place);
  /** 프로그램이 돌기 전에는 파일이 없다. */
  const records = async <T>(file: string, each: z.ZodType<T>) =>
    folders.step("LOGIN_PREP_IO", async () =>
      jsonLines(
        await orIfMissing(
          () => readFile(file, "utf8"),
          hasErrorCode("ENOENT"),
          ""
        ),
        each
      )
    );
  const dumps = () => records(dump, environmentSchema);
  /** 컨테이너 실행마다 붙인 자리와 그 안에서 로그인 내용이 든 파일(실행 중에 훑은 것). */
  const mountScans = () => records(scans, z.unknown());
  const runMounts = async () =>
    folders.step("LOGIN_PREP_IO", async () =>
      runMountsIn(await readFile(path.join(state, "calls.jsonl"), "utf8"))
    );
  return {
    root,
    folder,
    original,
    /** 연결 폴더의 로그인 자리. 링크를 만들 수 없으면 원본이 여기 보통 파일로 있다. */
    connectionPlace: path.join(folder, ...connection.place),
    upstreamSeen,
    relay,
    relayUrl,
    handed,
    provider,
    relayStatus,
    requestFor,
    organization,
    loginAt,
    dumps,
    runMounts,
    mountScans,
  };
}

describe.each(connections)("$name", (connection) => {
  it("does not start the program when cancelled while the organization's login link is being made, and finishes the link first", async () => {
    const env = await setup(connection);
    const a = crypto.randomUUID();
    const held = holdAt(folders, "symlink", (file) =>
      insideFolder(env.organization(a), file)
    );
    const cancel = new AbortController();
    const running = env.provider.adapter.execute(
      await env.requestFor(a),
      control(cancel.signal)
    );
    await folders.wait(held.arrived, "LOGIN_PREP_GATE", {
      unless: running,
    });
    cancel.abort();
    held.release();
    const result = await folders.within(running, "PROVIDER_EXECUTE");
    expect(result.stopReason).toBe("cancelled");
    expect(launches).toEqual([]);
    expect(
      await folders.step("LOGIN_PREP_IO", () => readlink(env.loginAt(a)))
    ).toBe(env.original);
    expect(
      await folders.step("LOGIN_PREP_IO", () => readFile(env.original, "utf8"))
    ).toBe('{"synthetic-login":1}');
    expect(
      (
        await folders.step("LOGIN_PREP_IO", () =>
          readdir(path.dirname(env.loginAt(a)))
        )
      ).filter((name) => name.endsWith(".link"))
    ).toEqual([]);
    // 다음 조직의 준비는 막히지 않는다.
    const b = crypto.randomUUID();
    await folders.within(
      env.provider.adapter.execute(await env.requestFor(b), control()),
      "PROVIDER_EXECUTE"
    );
    expect(launches).toHaveLength(1);
    expect((await env.dumps()).map((one) => one.HOME)).toEqual([
      env.organization(b),
    ]);
  });

  // 중계는 이 컴퓨터의 실행이 읽는 연결의 로그인을 읽는다. 로그인을 옮기는 동안 온 요청은 옮기기가 끝난 뒤 옮긴 자리의 로그인으로 간다.
  // 옮기는 도중에 읽으면 되돌아오는 방향의 rename 두 번 사이에서 두 자리 모두 비어 보인다.
  // 그 실패는 파일 입출력이 끝나는 때에 달려 있어, 시험은 실패 결과 대신 읽기 시작과 옮기기 끝의 차례를 본다.
  const relayRequest = (env: Awaited<ReturnType<typeof setup>>) => {
    const { token } = env.relay.grant({
      signal: new AbortController().signal,
      organizationId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
    });
    const handed = folders.signal();
    env.handed.onHanded = handed.fire;
    let settled = false;
    const answer = folders.acquire(
      async (signal) => {
        try {
          const response = await fetch(`${env.relayUrl}${connection.route}`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: "{}",
            signal,
          });
          const status = response.status;
          await response.body?.cancel();
          return { status };
        } finally {
          settled = true;
        }
      },
      "ends by itself",
      "the relay request",
      { cancel: { endMs: stageTierMs.step } }
    );
    return { handed, answer, settled: () => settled };
  };
  const recordReads =
    (env: Awaited<ReturnType<typeof setup>>, events: string[]) =>
    (file: string) => {
      if (file === env.original) events.push("read original");
      if (file === env.connectionPlace) events.push("read connection place");
    };

  it("holds a relay request that comes while the login is moved back to the login folder, between the two renames of the move as well, then sends it with that login", async () => {
    const env = await setup(connection);
    // 링크를 만들 수 없던 동안 원본은 연결 폴더 자리의 보통 파일로 옮겨져 있었다. 링크를 만들 수 있게 되면 격리를 끈 실행의 준비가
    // 그 파일을 원본 자리로 옮기고(첫 rename) 그 자리에 원본을 가리키는 링크를 둔다(둘째 rename).
    await folders.step("LOGIN_PREP_IO", async () => {
      await rm(env.original, { force: true });
      await mkdir(path.dirname(env.connectionPlace), { recursive: true });
      await writeFile(env.connectionPlace, connection.login("moving-access"), {
        mode: 0o600,
      });
    });
    const first = holdAt(
      folders,
      "rename",
      (file) => file === env.connectionPlace
    );
    const firstMoved = folders.signal();
    const second = hold();
    const events: string[] = [];
    setRace({
      afterRename(from, to) {
        // 첫 rename을 한 뒤 둘째 rename을 붙잡는다: 원본 자리에만 로그인이 있고 연결 자리는 비어 있다.
        if (from === env.connectionPlace) {
          firstMoved.fire();
          return second.held();
        }
        if (to === env.connectionPlace) events.push("moved");
        return undefined;
      },
      onRead: recordReads(env, events),
    });
    const running = env.provider.adapter.execute(
      await env.requestFor(crypto.randomUUID()),
      control()
    );
    await folders.wait(first.arrived, "LOGIN_PREP_GATE", {
      unless: running,
    });
    const relayed = relayRequest(env);
    await folders.wait(relayed.handed.arrived, "LOGIN_PREP_HANDED", {
      unless: relayed.answer,
    });
    expect(relayed.settled()).toBe(false);
    first.release();
    await folders.wait(firstMoved.arrived, "LOGIN_PREP_RENAME", {
      unless: running,
    });
    // 두 rename 사이: 요청은 아직 끝나지 않았고 상류에도 가지 않았다.
    expect(relayed.settled()).toBe(false);
    expect(env.upstreamSeen).toEqual([]);
    second.release();
    const response = await folders.within(relayed.answer, "LOGIN_PREP_REQUEST");
    expect(response.status).toBe(200);
    expect(events).toEqual(["moved", "read original"]);
    expect(env.upstreamSeen).toEqual(["Bearer moving-access"]);
    expect(env.relay.failed()).toBe(false);
    await folders.within(running, "PROVIDER_EXECUTE");
    expect(
      await folders.step("LOGIN_PREP_IO", () => readlink(env.connectionPlace))
    ).toBe(env.original);
  });

  it("holds a relay request that comes while the login is moved to the connection folder when links become impossible, then sends it with that login", async () => {
    const env = await setup(connection);
    await folders.step("LOGIN_PREP_IO", () =>
      writeFile(env.original, connection.login("moving-access"), {
        mode: 0o600,
      })
    );
    const refuse = {
      in: env.root,
      code: "ENOTSUP",
      refused: [] as string[],
    };
    setRefusal(refuse);
    const held = holdAt(folders, "rename", (file) => file === env.original);
    const events: string[] = [];
    setRace({
      afterRename(from) {
        if (from === env.original) events.push("moved");
        return undefined;
      },
      onRead: recordReads(env, events),
    });
    const organizationId = crypto.randomUUID();
    const running = env.provider.adapter.execute(
      await env.requestFor(organizationId),
      control()
    );
    await folders.wait(held.arrived, "LOGIN_PREP_GATE", {
      unless: running,
    });
    const relayed = relayRequest(env);
    await folders.wait(relayed.handed.arrived, "LOGIN_PREP_HANDED", {
      unless: relayed.answer,
    });
    // 옮기는 rename을 붙잡은 동안: 요청은 아직 끝나지 않았고 상류에도 가지 않았다.
    expect(relayed.settled()).toBe(false);
    expect(env.upstreamSeen).toEqual([]);
    held.release();
    const response = await folders.within(relayed.answer, "LOGIN_PREP_REQUEST");
    expect(response.status).toBe(200);
    expect(events).toEqual(["moved", "read original", "read connection place"]);
    expect(env.upstreamSeen).toEqual(["Bearer moving-access"]);
    expect(env.relay.failed()).toBe(false);
    await folders.within(running, "PROVIDER_EXECUTE");
    // 거절은 연결 자리와 그 조직 자리에 링크를 만들려 할 때 났다.
    expect([...new Set(refuse.refused.map(path.dirname))]).toEqual([
      path.dirname(env.connectionPlace),
      path.dirname(env.loginAt(organizationId)),
    ]);
    expect(
      await folders.step("LOGIN_PREP_IO", () =>
        lstat(env.connectionPlace).then((info) => info.isFile())
      )
    ).toBe(true);
    const absent = await folders.step("LOGIN_PREP_IO", () =>
      stat(env.original).then(
        () => undefined,
        (error: NodeJS.ErrnoException) => ({
          code: error.code,
          path: error.path,
        })
      )
    );
    expect(absent).toEqual({ code: "ENOENT", path: env.original });
  });

  it("refuses an organization id that is not one before touching any login file", async () => {
    const env = await setup(connection);
    // 연결 폴더에 바로 있는 예전 로그인. 준비가 시작되면 원본으로 옮겨진다.
    const older = path.join(env.folder, ...connection.place);
    await folders.step("LOGIN_PREP_IO", async () => {
      await mkdir(path.dirname(older), { recursive: true });
      await writeFile(older, '{"older":1}');
    });
    const input = await env.requestFor(crypto.randomUUID());
    input.identity.organizationId = "../escape";
    const running = env.provider.adapter.execute(input, control());
    if (connection.invalidOrganization === "throws")
      expect(await runRefusal(running)).toEqual(
        failureOf(OrganizationIdRefusal, {
          code: "ORGANIZATION_ID_NOT_UUID",
          organizationId: "../escape",
        })
      );
    else
      expect(
        (await folders.within(running, "PROVIDER_EXECUTE")).stopReason
      ).toBe("failed");
    expect(launches).toEqual([]);
    const [olderIsFile, olderText, originalText] = await folders.step(
      "LOGIN_PREP_IO",
      async () => [
        (await lstat(older)).isFile(),
        await readFile(older, "utf8"),
        await readFile(env.original, "utf8"),
      ]
    );
    expect(olderIsFile).toBe(true);
    expect(olderText).toBe('{"older":1}');
    expect(originalText).toBe('{"synthetic-login":1}');
  });
});
