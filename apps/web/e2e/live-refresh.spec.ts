import {
  expect,
  type Page,
  type Route,
  type WebSocketRoute,
} from "@playwright/test";
import { firstApprovalId, goalInput, leadRun } from "./support/organization.ts";
import { isReadyFrame, pageLoad } from "./support/live-events.ts";
import {
  neverAborted,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import { test } from "./support/owner.ts";
import { routeWork } from "./support/route-work.ts";

/** `hold(path)`는 그 경로의 다음 GET을 서버 응답을 받은 뒤 붙잡아, 탭에 가는 응답이 요청 시작 때의 상태로 고정된다. */
async function watchGets(owner: ResourceOwner, page: Page, under: string) {
  const routes = routeWork(owner, page, "the GET routes", leadRun.timeout);
  const inFlight = new Map<string, number>();
  const started = new Map<string, number>();
  let maxInFlight = 0;
  let holding:
    | { path: string; held: () => void; released: () => Promise<void> }
    | undefined;
  const answer = async (route: Route): Promise<void> => {
    if (route.request().method() !== "GET") return route.continue();
    const url = new URL(route.request().url());
    const key = url.href;
    const now = (inFlight.get(key) ?? 0) + 1;
    inFlight.set(key, now);
    maxInFlight = Math.max(maxInFlight, now);
    started.set(url.pathname, (started.get(url.pathname) ?? 0) + 1);
    try {
      const response = await route.fetch();
      const hold = holding;
      if (hold && url.pathname === hold.path) {
        holding = undefined;
        hold.held();
        await hold.released();
      }
      await route.fulfill({ response });
    } finally {
      inFlight.set(key, inFlight.get(key)! - 1);
    }
  };
  await page.route(
    (url) => url.pathname.startsWith(under),
    routes.handler(answer)
  );
  return {
    maxInFlight: () => maxInFlight,
    started: (path: string) => started.get(path) ?? 0,
    hold(path: string) {
      const reached = owner.signal();
      const { released, release } = routes.hold();
      holding = { path, held: reached.fire, released };
      return {
        held: () =>
          reached.arrived(
            leadRun.timeout,
            `holding a GET ${path} did not happen`
          ),
        release,
      };
    },
  };
}

/** `routeWebSocket`으로 가로챈 page라 구독 준비는 `openWithLiveEvents` 대신 `ready` frame으로 본다. */
async function pausableEvents(owner: ResourceOwner, page: Page) {
  let paused = false;
  const held: (string | Buffer)[] = [];
  let toPage: WebSocketRoute | undefined;
  const ready = owner.signal();
  await page.routeWebSocket(/\/api\/events/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (isReadyFrame(message)) ready.fire();
      if (paused) held.push(message);
      else ws.send(message);
    });
    toPage = ws;
  });
  return {
    ready: () =>
      ready.arrived(pageLoad.timeout, "the first ready frame did not happen"),
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
      for (const message of held.splice(0)) toPage?.send(message);
    },
  };
}

/** 화면 코드의 관찰점(`apps/web/src/live-events.ts`)을 본다. 후속 Event는 Lead의 실행이 낸다. */
const queuedAfterEvent = (page: Page, queryKey: readonly string[]) =>
  expect
    .poll(
      async () =>
        JSON.parse(
          await page.evaluate(
            () => document.documentElement.dataset.liveRefreshQueued ?? "[]"
          )
        ) as string[],
      leadRun
    )
    .toContain(JSON.stringify(queryKey));

async function awaitingApproval(page: Page, name: string) {
  const created = await page.request.post("/api/organizations", {
    data: { name, ...goalInput },
  });
  const org = (await created.json()) as { id: string };
  const api = (path: string) => `/api/organizations/${org.id}${path}`;
  const approvalId = await firstApprovalId(page.request, org.id);
  const approve = async () => {
    const decided = await page.request.post(
      api(`/approvals/${approvalId}/decision`),
      { data: { decision: "approve" } }
    );
    expect(decided.status()).toBe(200);
  };
  return { org, api, approve };
}

test("another tab follows the burst of Events from an initial approval while the organization responses are slow, keeping one request in flight and showing the team after the last Event", async ({
  page,
  context,
  owner,
}) => {
  const { org, api, approve } = await awaitingApproval(
    page,
    "느린 실시간 E2E 조직"
  );
  const watcher = await context.newPage();
  const gets = await watchGets(owner, watcher, api(""));
  const events = await pausableEvents(owner, watcher);
  await watcher.goto(`/orgs/${org.id}/agents`);
  await events.ready();
  const team = watcher.getByRole("region", { name: "조직도" });
  await expect(team.locator("[data-agent-node]")).toHaveCount(1);

  const organizationPath = api("");
  const held = gets.hold(organizationPath);
  await approve();
  await held.held();
  await queuedAfterEvent(watcher, ["organizations", org.id]);
  // 새 Event를 멈춘 채 풀어 준다. 그래도 다시 불러오면 그것은 붙잡힌 동안 받은 Event의 표시 때문이다.
  events.pause();
  const before = gets.started(organizationPath);
  held.release();
  await expect
    .poll(() => gets.started(organizationPath), leadRun)
    .toBeGreaterThan(before);
  events.resume();
  await expect(team).toContainText("작업자 2명", leadRun);
  expect(gets.maxInFlight()).toBe(1);
});

test("another tab editing an agent's copy follows a save elsewhere while its copy responses are slow, keeping its draft and one request in flight", async ({
  page,
  context,
  owner,
}) => {
  const created = await page.request.post("/api/organizations", {
    data: { name: "느린 사본 E2E 조직", ...goalInput },
  });
  const org = (await created.json()) as {
    id: string;
    agents: { id: string; role: string }[];
  };
  const leadId = org.agents.find((a) => a.role === "lead")!.id;
  const api = `/api/organizations/${org.id}/agents/${leadId}/instructions`;
  const { copies } = (await (await page.request.get(api)).json()) as {
    copies: { id: string; path: string }[];
  };
  const role = copies.find((c) => c.path === "AGENTS.md")!;

  const watcher = await context.newPage();
  const gets = await watchGets(owner, watcher, api);
  const events = await pausableEvents(owner, watcher);
  await watcher.goto(`/orgs/${org.id}/agents/${leadId}/instructions`);
  await events.ready();
  const section = watcher.getByRole("region", {
    name: "Role·Soul·Skill 사본",
  });
  await section.getByRole("button", { name: "✎ 편집" }).click();
  const editor = section.getByRole("textbox", { name: "AGENTS.md 편집" });
  const draft = "# 지켜보는 탭의 편집\n\n저장하지 않았다.\n";
  await editor.fill(draft);

  const held = gets.hold(api);
  const saved = await page.request.put(`${api}/${role.id}`, {
    data: { content: "# 다른 곳에서 저장\n", expectedRevision: 1 },
  });
  expect(saved.status()).toBe(200);
  await held.held();
  await queuedAfterEvent(watcher, [
    "organizations",
    org.id,
    "agents",
    leadId,
    "instructions",
  ]);
  events.pause();
  const before = gets.started(api);
  held.release();
  await expect.poll(() => gets.started(api), leadRun).toBeGreaterThan(before);
  events.resume();
  await expect(section.getByRole("alert")).toContainText(
    "다른 곳에서 먼저 저장했습니다 (revision 2)",
    leadRun
  );
  const revisions = section
    .getByRole("region", { name: "revision 목록" })
    .getByRole("button");
  await expect(revisions).toHaveCount(2);
  await expect(revisions.first()).toContainText("revision 2");
  await expect(editor).toHaveValue(draft);
  expect(gets.maxInFlight()).toBe(1);
});

test("after the Event stream drops and reconnects, another tab shows what changed while it was cut off", async ({
  page,
  context,
  owner,
}) => {
  const created = await page.request.post("/api/organizations", {
    data: { name: "재연결 E2E 조직", ...goalInput },
  });
  const org = (await created.json()) as { id: string };

  const watcher = await context.newPage();
  const reconnect: { gate?: Pick<ReturnType<ResourceOwner["gate"]>, "wait"> } =
    {};
  let onReady = () => {};
  const nextReady = () => {
    const ready = owner.signal();
    onReady = ready.fire;
    return ready;
  };
  let connection: { close: () => Promise<void> } | undefined;
  await watcher.routeWebSocket(/\/api\/events/, async (ws) => {
    await reconnect.gate?.wait(neverAborted);
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (isReadyFrame(message)) onReady();
      ws.send(message);
    });
    connection = ws;
  });
  const first = nextReady();
  await watcher.goto(`/orgs/${org.id}/settings`);
  await first.arrived(pageLoad.timeout, "the first ready frame did not happen");
  const policy = watcher
    .getByRole("region", { name: "승인 정책" })
    .getByRole("checkbox", { name: /작업자 추가/ });
  await expect(policy).not.toBeChecked();

  // 승인 정책 변경은 Event 하나만 남기고 아무도 깨우지 않으므로, 끊긴 동안 그 Event를 놓치면 뒤따르는 Event도 없다.
  const reconnecting = owner.gate();
  reconnect.gate = reconnecting;
  await connection!.close();
  const changed = await page.request.put(
    `/api/organizations/${org.id}/approval-policy`,
    { data: { addWorker: true } }
  );
  expect(changed.status()).toBe(200);
  await expect(policy).not.toBeChecked();

  const second = nextReady();
  reconnecting.open();
  await second.arrived(
    pageLoad.timeout,
    "the ready frame after reconnecting did not happen"
  );
  await expect(policy).toBeChecked();
});
