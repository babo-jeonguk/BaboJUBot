import { present } from "@babojubot/contracts/testing";
import {
  expect,
  type Page,
  type Route,
  type WebSocketRoute,
} from "@playwright/test";
import {
  agentInstructionsSchema,
  instructionCopySchema,
  organizationSchema,
  streamFrameSchema,
} from "@babojubot/contracts";
import {
  approved,
  createdOrganization,
  firstApprovalId,
  readState,
} from "./support/organization.ts";
import { answered } from "./support/replies.ts";
import { isReadyFrame } from "./support/live-events.ts";
import {
  neverAborted,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { test } from "./support/owner.ts";
import { routeWork } from "./support/route-work.ts";

/** `hold(path)`는 그 경로의 다음 GET을 서버 응답을 받은 뒤 붙잡아, 탭에 가는 응답이 요청 시작 때의 상태로 고정된다. */
async function watchGets(owner: TieredOwner, page: Page, under: string) {
  const routes = routeWork(owner, page, "the GET routes");
  const inFlight = new Map<string, { now: number }>();
  /** 경로마다, 그 경로의 다음 GET이 시작될 때 켤 신호. */
  const awaited = new Map<string, () => void>();
  let maxInFlight = 0;
  let holding:
    | { path: string; held: () => void; released: () => Promise<void> }
    | undefined;
  const answer = async (route: Route): Promise<void> => {
    if (route.request().method() !== "GET") return route.fallback();
    const url = new URL(route.request().url());
    const key = url.href;
    const count = inFlight.get(key) ?? { now: 0 };
    inFlight.set(key, count);
    count.now++;
    maxInFlight = Math.max(maxInFlight, count.now);
    awaited.get(url.pathname)?.();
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
      count.now--;
    }
  };
  await page.route(
    (url) => url.pathname.startsWith(under),
    routes.handler(answer)
  );
  return {
    maxInFlight: () => maxInFlight,
    /** 부른 뒤 처음 시작되는 그 경로의 GET. 요청을 일으킬 일보다 먼저 부른다. */
    nextStart(path: string) {
      const started = owner.signal();
      awaited.set(path, started.fire);
      return () => owner.wait(started.arrived, "WEB_REQUEST_STARTED");
    },
    hold(path: string) {
      const reached = owner.signal();
      const { released, release } = routes.hold();
      holding = { path, held: reached.fire, released };
      return {
        held: () => owner.wait(reached.arrived, "WEB_ROUTE_ARRIVED"),
        release,
      };
    },
  };
}

/**
 * 화면에 가는 Event stream을 붙잡아 frame을 하나씩 넘긴다. `routeWebSocket`으로 가로챈 page라 `openWithLiveEvents`를 쓰지 않는다.
 * 화면은 한 Event에서 조직, Inbox 차례로 함께 다시 부른다. Inbox 조회 하나를 늘 붙잡아 두면 그것이 끝나자마자 시작된 다음 조회는
 * 그사이 넘긴 frame의 것뿐이라, 화면이 그 frame을 받아 앞선 조직 조회까지 표시했다는 증거다.
 */
async function steppedEvents(owner: TieredOwner, page: Page) {
  const inboxPath = "/api/inbox";
  const inbox = await watchGets(owner, page, inboxPath);
  let inFlight = inbox.hold(inboxPath);
  const waiting: (string | Buffer)[] = [];
  let passing = false;
  let arrived: (() => void) | undefined;
  const opened: { toPage?: WebSocketRoute } = {};
  const toPage = () => present(opened.toPage, "the page's Event stream");
  await page.routeWebSocket(/\/api\/events/, (ws) => {
    opened.toPage = ws;
    ws.connectToServer().onMessage((message) => {
      if (passing) return ws.send(message);
      waiting.push(message);
      arrived?.();
    });
  });
  const next = async (
    wanted: (message: string | Buffer) => boolean,
    code: "WEB_LIVE_READY" | "WEB_LIVE_EVENT"
  ) => {
    for (;;) {
      const at = waiting.findIndex(wanted);
      if (at >= 0) return present(waiting.splice(at, 1)[0], "the found frame");
      const more = owner.signal();
      arrived = more.fire;
      await owner.wait(more.arrived, code);
    }
  };
  const deliver = async (message: string | Buffer) => {
    await inFlight.held();
    const following = inbox.hold(inboxPath);
    toPage().send(message);
    inFlight.release();
    await following.held();
    inFlight = following;
  };
  return {
    /** 구독 성립을 넘긴다. 화면은 모든 조회를 다시 부른다. */
    ready: async () => deliver(await next(isReadyFrame, "WEB_LIVE_READY")),
    /** 그 조직의 다음 Event 하나를 넘기고 화면이 처리하기를 기다린다. */
    deliver: async (organizationId: string) =>
      deliver(
        await next((message) => {
          const frame = streamFrameSchema.parse(JSON.parse(String(message)));
          return (
            frame.type === "event" &&
            frame.event.organizationId === organizationId
          );
        }, "WEB_LIVE_EVENT")
      ),
    /** 남은 frame과 뒤에 올 frame을 모두 그대로 넘긴다. */
    pass: () => {
      passing = true;
      for (const message of waiting.splice(0)) toPage().send(message);
      inFlight.release();
    },
  };
}

async function awaitingApproval(owner: TieredOwner, page: Page, name: string) {
  const org = await createdOrganization(owner, page.request, { name });
  const api = (path: string) => `/api/organizations/${org.id}${path}`;
  const approvalId = await firstApprovalId(owner, page.request, org.id);
  const approve = () => approved(page.request, org.id, approvalId);
  return { org, api, approve };
}

test("another tab follows the burst of Events from an initial approval while the organization responses are slow, keeping one request in flight and showing the team after the last Event", async ({
  page,
  context,
  owner,
}) => {
  const { org, api, approve } = await awaitingApproval(
    owner,
    page,
    "느린 실시간 E2E 조직"
  );
  const watcher = await context.newPage();
  const gets = await watchGets(owner, watcher, api(""));
  const events = await steppedEvents(owner, watcher);
  await watcher.goto(`/orgs/${org.id}/agents`);
  const team = watcher.getByRole("region", { name: "조직도" });
  await expect(team.locator("[data-agent-node]")).toHaveCount(1);

  await events.ready();
  const organizationPath = api("");
  const held = gets.hold(organizationPath);
  await approve();
  await events.deliver(org.id);
  await held.held();
  await events.deliver(org.id);
  await events.deliver(org.id);
  // 새 Event를 넘기지 않고 풀어 준다. 그래도 다시 불러오면 그것은 붙잡힌 동안 받은 Event의 표시 때문이다.
  const again = gets.nextStart(organizationPath);
  held.release();
  await again();
  events.pass();
  await expect(team).toContainText("작업자 2명");
  expect(gets.maxInFlight()).toBe(1);
});

test("another tab editing an agent's copy follows a save elsewhere while its copy responses are slow, keeping its draft and one request in flight", async ({
  page,
  context,
  owner,
}) => {
  const org = await createdOrganization(owner, page.request, {
    name: "느린 사본 E2E 조직",
  });
  const leadId = org.lead.id;
  const api = `/api/organizations/${org.id}/agents/${leadId}/instructions`;
  const { copies } = await readState(
    page.request,
    api,
    agentInstructionsSchema
  );
  const role = present(
    copies.find((c) => c.path === "AGENTS.md"),
    "the Lead's AGENTS.md"
  );

  const watcher = await context.newPage();
  const gets = await watchGets(owner, watcher, api);
  const events = await steppedEvents(owner, watcher);
  await watcher.goto(`/orgs/${org.id}/agents/${leadId}/instructions`);
  const section = watcher.getByRole("region", {
    name: "Role·Soul·Skill 사본",
  });
  await section.getByRole("button", { name: "✎ 편집" }).click();
  const editor = section.getByRole("textbox", { name: "AGENTS.md 편집" });
  const draft = "# 지켜보는 탭의 편집\n\n저장하지 않았다.\n";
  await editor.fill(draft);

  const held = gets.hold(api);
  await events.ready();
  await held.held();
  await answered(
    page.request.put(`${api}/${role.id}`, {
      data: { content: "# 다른 곳에서 저장\n", expectedRevision: 1 },
    }),
    200,
    instructionCopySchema
  );
  await events.deliver(org.id);
  const again = gets.nextStart(api);
  held.release();
  await again();
  events.pass();
  await expect(section.getByRole("alert")).toContainText(
    "다른 곳에서 먼저 저장했습니다 (revision 2)"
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
  const org = await createdOrganization(owner, page.request, {
    name: "재연결 E2E 조직",
  });

  const watcher = await context.newPage();
  const reconnect: { gate?: Pick<ReturnType<TieredOwner["gate"]>, "wait"> } =
    {};
  // 정리는 붙잡은 재연결의 gate를 연다. 그때는 서버에 새로 잇지 않는다.
  const closing = { started: false };
  owner.atClose(() => {
    closing.started = true;
  });
  const first = owner.signal();
  let ready = first;
  const live: { connection?: { close: () => Promise<void> } } = {};
  await watcher.routeWebSocket(/\/api\/events/, async (ws) => {
    await reconnect.gate?.wait(neverAborted);
    if (closing.started) return;
    // 끊긴 앞 연결의 frame이 다음 연결의 신호를 켜지 않게 연결마다 제 신호를 쥔다.
    const own = ready;
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (isReadyFrame(message)) own.fire();
      ws.send(message);
    });
    live.connection = ws;
  });
  await watcher.goto(`/orgs/${org.id}/settings`);
  await owner.wait(first.arrived, "WEB_LIVE_READY");
  const policy = watcher
    .getByRole("region", { name: "승인 정책" })
    .getByRole("checkbox", { name: /작업자 추가/ });
  await expect(policy).not.toBeChecked();

  // 승인 정책 변경은 Event 하나만 남기고 아무도 깨우지 않으므로, 끊긴 동안 그 Event를 놓치면 뒤따르는 Event도 없다.
  const reconnecting = owner.gate();
  reconnect.gate = reconnecting;
  await present(live.connection, "the live Event stream").close();
  await answered(
    page.request.put(`/api/organizations/${org.id}/approval-policy`, {
      data: { addWorker: true },
    }),
    200,
    organizationSchema
  );
  await expect(policy).not.toBeChecked();

  const second = owner.signal();
  ready = second;
  reconnecting.open();
  await owner.wait(second.arrived, "WEB_LIVE_READY");
  await expect(policy).toBeChecked();
});
