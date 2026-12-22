import { expect, it } from "vitest";
import type {
  ProviderConnection,
  RunRequest,
  SessionState,
} from "@babojubot/contracts";
import { testFolders } from "@babojubot/process/testing";
import { createAntigravityProvider } from "./antigravity.ts";
import { callPlanOf } from "./call-plans.ts";
import { createCodexProvider } from "./codex.ts";
import { createOpenCodeProvider } from "./opencode.ts";
import { request } from "./test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 계획 시험의 폴더가 만들어지기까지. */
    PROVIDER_PLAN_HOME: Record<string, never>;
    /** 계획대로 시작한 호출이 끝나기까지. */
    PROVIDER_PLAN_RUN: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });

type Create = (options: { dataDir: string }) => ProviderConnection;
const providers: { name: string; create: Create }[] = [
  { name: "Codex (app-server)", create: (o) => createCodexProvider(o) },
  {
    name: "Codex (exec)",
    create: (o) => createCodexProvider({ ...o, mode: "exec" }),
  },
  { name: "OpenCode", create: (o) => createOpenCodeProvider(o) },
  { name: "Antigravity", create: (o) => createAntigravityProvider(o) },
];

async function adapterOf(create: Create) {
  const dataDir = await folders.within(
    folders.make("babojubot-provider-plan-"),
    "PROVIDER_PLAN_HOME"
  );
  return create({ dataDir }).adapter;
}

const planOf = (adapter: ProviderConnection["adapter"], input: RunRequest) => {
  const plan = callPlanOf(adapter, input);
  if (!plan) throw new Error("the provider published no plan");
  return plan;
};

/** 이어 갈 세션이 있는 요청들: 그 id가 이어 갈 수 없는 값인 것도 있다. */
const resumable = (): SessionState[] => [{ id: "a-session" }, { id: 3 }, {}];

it("plans a second attempt only for a Codex exec call with a previous session, judged from the request alone", async () => {
  const adapter = await adapterOf(providers[1]!.create);
  expect(planOf(adapter, request()).followUp).toBe("none");
  // exec는 이어 갈 세션을 열지 못하면 새 세션으로 다시 연다.
  for (const previousSession of resumable())
    expect(planOf(adapter, { ...request(), previousSession }).followUp).toBe(
      "possible"
    );
});

it.each([providers[0]!, providers[2]!, providers[3]!])(
  "plans one attempt for every $name call",
  async ({ create }) => {
    const adapter = await adapterOf(create);
    for (const previousSession of [null, ...resumable()])
      expect(planOf(adapter, { ...request(), previousSession }).followUp).toBe(
        "none"
      );
  }
);

it.each(providers)(
  "runs a planned $name call with the input taken when it was planned, without reading the request again",
  async ({ name, create }) => {
    const adapter = await adapterOf(create);
    const { proxy, revoke } = Proxy.revocable(
      { ...request(), execution: "container" as const },
      {}
    );
    const plan = planOf(adapter, proxy);
    revoke();
    const result = await folders.within(
      folders.acquire(
        () =>
          plan.run({
            signal: new AbortController().signal,
            emit: async () => {},
          }),
        "ends by itself",
        `a planned ${name} call`
      ),
      "PROVIDER_PLAN_RUN"
    );
    expect(result).toMatchObject({
      stopReason: "failed",
      summary: null,
      usage: null,
      nextSession: null,
    });
    expect(result.error).toEqual(expect.any(String));
  }
);
