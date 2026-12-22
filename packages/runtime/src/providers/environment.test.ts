import path from "node:path";
import { testFolders } from "@babojubot/process/testing";
import { beforeEach, expect, it, vi } from "vitest";
import { commandFor, providerEnvironment } from "./process.ts";

const folders = testFolders({ tier: "quick" });
beforeEach(() => {
  folders.restore(() => {
    vi.unstubAllEnvs();
  }, "the environment reset");
});

/** 제품 계약이 환경에서 골라 넘기기로 한 이름들. */
const allowedVariables = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "windir",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
];

const expectedEnv = (own: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const picked: NodeJS.ProcessEnv = {};
  for (const name of allowedVariables) {
    const value = Object.hasOwn(process.env, name)
      ? process.env[name]
      : undefined;
    if (value !== undefined) picked[name] = value;
  }
  return {
    ...picked,
    PATH: process.env.PATH,
    HOME: "/product",
    ...(process.platform === "win32"
      ? {
          USERPROFILE: "/product",
          APPDATA: path.join("/product", "AppData/Roaming"),
          LOCALAPPDATA: path.join("/product", "AppData/Local"),
        }
      : {}),
    ...own,
  };
};

it("passes network, certificate and locale settings but no personal secrets", () => {
  vi.stubEnv("HTTPS_PROXY", "http://proxy");
  vi.stubEnv("NODE_EXTRA_CA_CERTS", "/certs.pem");
  vi.stubEnv("LANG", "ko_KR.UTF-8");
  vi.stubEnv("ANTHROPIC_API_KEY", "personal-key");
  vi.stubEnv("CLAUDE_CODE_SESSION_ID", "this-session");
  const env = providerEnvironment("claude", "/product", { HOME: "/product" });
  expect(env).toEqual(expectedEnv({ HOME: "/product" }));
  expect(env).toEqual({
    ...expectedEnv({ HOME: "/product" }),
    HTTPS_PROXY: "http://proxy",
    NODE_EXTRA_CA_CERTS: "/certs.pem",
    LANG: "ko_KR.UTF-8",
  });
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
});

it("passes only the variables named for that connection", () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "chosen");
  vi.stubEnv("OPENAI_API_KEY", "other");
  vi.stubEnv("BABOJUBOT_CLAUDE_WORK_PASS_ENV", "ANTHROPIC_API_KEY, MISSING");
  const chosen = providerEnvironment("claude-work", "/product", {});
  expect(chosen).toEqual(expectedEnv({ ANTHROPIC_API_KEY: "chosen" }));
  expect(chosen.OPENAI_API_KEY).toBeUndefined();
  const codex = providerEnvironment("codex", "/product", {});
  expect(codex).toEqual(expectedEnv({}));
  expect(codex.OPENAI_API_KEY).toBeUndefined();
});

// 이름은 사용자 설정에서 온다. process.env도 물려받은 이름(constructor·toString)에 함수를 돌려주므로 그 이름은 환경에 없는 변수다.
it("passes no inherited name written in the connection's list", () => {
  vi.stubEnv("BABOJUBOT_CLAUDE_WORK_PASS_ENV", "constructor, toString");
  const env = providerEnvironment("claude-work", "/product", {});
  expect(Object.hasOwn(env, "constructor")).toBe(false);
  expect(Object.hasOwn(env, "toString")).toBe(false);
});

it("lets the program location be chosen for a connection", () => {
  expect(commandFor("claude", "claude")).toEqual(["claude"]);
  vi.stubEnv("BABOJUBOT_CLAUDE_WORK_COMMAND", "/opt/claude/bin/claude");
  expect(commandFor("claude-work", "claude")).toEqual([
    "/opt/claude/bin/claude",
  ]);
});
