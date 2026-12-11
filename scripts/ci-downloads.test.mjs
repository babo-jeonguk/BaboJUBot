import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import {
  acquireListener,
  childCommandMs,
  folderMakeMs,
  withOwner,
} from "@babojubot/process/test-cleanup";
import {
  commandFailure,
  probeEnvironment,
  within,
} from "@babojubot/process/test-support";

const workflow = parse(
  readFileSync(
    new URL("../.github/workflows/scaffold.yml", import.meta.url),
    "utf8"
  )
);
const install = workflow.jobs["test-opencode"].steps.find(
  (each) => each.name === "Install OpenCode"
);
// `curl <옵션> -o "$archive" \` 줄에서 옵션만 꺼낸다. 옵션에는 따옴표·변수가 없어야 한다.
const flags = /^\s*curl ([^"$\\\n]+?) -o "\$archive" \\$/m
  .exec(install.run)?.[1]
  ?.split(/\s+/);
const hasCurl =
  probeEnvironment({
    variable: "BABOJUBOT_REQUIRE_CURL",
    what: "curl 내려받기 재시도",
    probe: () => {
      const missing = commandFailure("curl", ["--version"], childCommandMs);
      return missing === undefined ? { value: true } : { missing };
    },
  }) ?? false;

test("downloads to a file with curl's transient-only retries", () => {
  assert.ok(flags, install.run);
  assert.deepEqual(
    flags.slice(flags.indexOf("--retry"), flags.indexOf("--retry") + 2),
    ["--retry", "2"]
  );
  // 실패한 HTTP 응답을 파일로 남기지 않고, 재시도 경고와 마지막 오류를 로그에 남긴다.
  assert.ok(flags.includes("-fSL") && flags.includes("--no-progress-meter"));
  assert.ok(!flags.includes("--retry-all-errors"));
  // 받은 묶음은 파일에서 푼다(파이프로 받으면 curl이 받다 만 내용을 버리지 못한다).
  assert.doesNotMatch(install.run, /curl[^\n]*\|/);
  assert.match(install.run, /tar -xzf "\$archive"/);
});

const curlLimitMs = 20_000;

function portOf(server) {
  const address = server.address();
  assert.ok(
    address !== null && typeof address === "object",
    "the server is not listening on a port"
  );
  return address.port;
}

const listening = (owner, handler) =>
  acquireListener(
    owner,
    () => createServer(handler),
    { port: 0, host: "127.0.0.1" },
    "the download server"
  );

async function serve(statuses, owner) {
  const requests = [];
  const server = await listening(owner, (request, response) => {
    const status = statuses[Math.min(requests.length, statuses.length - 1)];
    requests.push(request.url);
    // curl이 기다리지 않도록 Retry-After를 0으로 준다.
    response.writeHead(status, { "retry-after": "0" });
    response.end(status === 200 ? "archive" : `error ${status}`);
  });
  return {
    url: `http://127.0.0.1:${portOf(server)}/opencode.tar.gz`,
    requests,
  };
}

const downloadFolder = (owner) =>
  owner.within(
    owner.make("ci-download-"),
    folderMakeMs,
    "the download folder was not made"
  );

/** 꺼진 curl의 종료 코드 없음(null)을 결과로 돌려주면 "0이 아니다" 단언이 시한 초과를 curl의 실패로 읽어 통과하므로, 시한을 넘기면 그 까닭으로 실패한다. */
async function runCurl(owner, args) {
  const child = owner.ownChild(() =>
    spawn("curl", args, { stdio: ["ignore", "ignore", "pipe"] })
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const [status] = await within(
    once(child, "close"),
    curlLimitMs,
    `curl did not finish within ${curlLimitMs} ms`
  );
  return { status, stderr };
}

async function download(url, owner) {
  assert.ok(flags, install.run);
  const file = path.join(await downloadFolder(owner), "archive.tar.gz");
  // 시험에서는 재시도 사이 대기를 0초로 둔다. 시도 횟수와 오류 판단은 workflow 옵션 그대로다.
  const { status, stderr } = await runCurl(owner, [
    ...flags,
    "--retry-delay",
    "0",
    "-o",
    file,
    url,
  ]);
  return { status, stderr, file };
}

test(
  "recovers when the server fails transiently and then answers",
  { skip: !hasCurl },
  () =>
    withOwner(async (owner) => {
      const server = await serve([503, 502, 200], owner);
      const result = await download(server.url, owner);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(server.requests.length, 3);
      assert.equal(readFileSync(result.file, "utf8"), "archive");
    })
);

test("fails at once on a permanent error such as 404", { skip: !hasCurl }, () =>
  withOwner(async (owner) => {
    const server = await serve([404, 200], owner);
    const result = await download(server.url, owner);
    assert.equal(result.status, 22, result.stderr);
    assert.equal(server.requests.length, 1);
    assert.equal(existsSync(result.file), false);
  })
);

test(
  "fails after three attempts and leaves the retry warnings and the last error in the log",
  { skip: !hasCurl },
  () =>
    withOwner(async (owner) => {
      const server = await serve([503], owner);
      const result = await download(server.url, owner);
      assert.equal(result.status, 22, result.stderr);
      assert.equal(server.requests.length, 3);
      assert.match(result.stderr, /retries? left/);
      assert.match(result.stderr, /503/);
    })
);

// 서버가 Retry-After로 요구한 대기는 --max-time이 막지 못하므로 --retry-max-time으로 재시도 전체를 묶는다. 그 시간 안에 시작한
// 마지막 시도는 --max-time까지 돌 수 있다(curl --retry-max-time 문서). 최악 시간의 30초는 압축 풀기·안내 여유다.
test("fits the retries' worst case, server-requested waits included, inside the install step's time limit", () => {
  assert.ok(flags, install.run);
  const value = (name) => Number(flags[flags.indexOf(name) + 1]);
  const total = value("--retry-max-time");
  const perAttempt = value("--max-time");
  assert.ok(total > 0, "--retry-max-time bounds every retry and wait");
  assert.ok(perAttempt > 0, "--max-time bounds each attempt");
  const worst = total + perAttempt + 30;
  assert.ok(
    worst <= install["timeout-minutes"] * 60,
    `${worst}s > ${install["timeout-minutes"]} minutes`
  );
});

test(
  "fails at once with the last error when the server asks to wait longer than the retry budget",
  { skip: !hasCurl },
  () =>
    withOwner(async (owner) => {
      const requests = [];
      const server = await listening(owner, (request, response) => {
        requests.push(request.url);
        response.writeHead(429, { "retry-after": "600" });
        response.end("slow down");
      });
      // 600초를 기다렸다면 curl의 시한(`curlLimitMs`)을 넘겨 시험이 실패한다. 22는 curl이 스스로 끝냈다는 뜻이다.
      const result = await download(
        `http://127.0.0.1:${portOf(server)}/opencode.tar.gz`,
        owner
      );
      assert.equal(result.status, 22, result.stderr);
      assert.equal(requests.length, 1);
      assert.match(result.stderr, /429/);
    })
);

// 연결은 됐는데 본문이 멈추는 서버. 멈춤 판정(--speed-limit 아래로 --speed-time 동안)만 1초로 줄인다(curl은 뒤에 준 값이 앞의 값을 덮는다).
test(
  "retries a stalled transfer as a timeout without waiting for the per-attempt limit and fails with that error after three attempts",
  { skip: !hasCurl },
  () =>
    withOwner(async (owner) => {
      const requests = [];
      // 멈춘 응답의 연결은 소유자의 닫기가 끊는다(`acquireListener`).
      const server = await listening(owner, (request, response) => {
        requests.push(request.url);
        response.writeHead(200, { "content-length": "100" });
        response.write("partial");
      });
      assert.ok(flags, install.run);
      const dir = await downloadFolder(owner);
      const { status, stderr } = await runCurl(owner, [
        ...flags,
        "--speed-time",
        "1",
        "--retry-delay",
        "0",
        "-o",
        path.join(dir, "archive.tar.gz"),
        `http://127.0.0.1:${portOf(server)}/opencode.tar.gz`,
      ]);
      assert.equal(status, 28, stderr);
      assert.equal(requests.length, 3);
      // 시도마다 상한(timed out)이 아니라 멈춤 판정(too slow)으로 끊겼다.
      assert.match(stderr, /Operation too slow/);
    })
);

// OpenCode 묶음은 약 122MB다. Ubuntu 미러가 느릴 때도 받도록 시도마다 상한(--max-time)은 이 묶음을 초당 400KB로 받을 시간 이상이다.
test("cuts only a stalled download and gives a slow one time to finish", () => {
  assert.ok(flags, install.run);
  const value = (name) => Number(flags[flags.indexOf(name) + 1]);
  assert.ok(value("--speed-limit") > 0 && value("--speed-time") > 0);
  const archiveBytes = 122 * 1024 * 1024;
  assert.ok(
    value("--max-time") >= archiveBytes / (400 * 1024),
    `--max-time ${value("--max-time")}s is too short for a slow mirror`
  );
});
