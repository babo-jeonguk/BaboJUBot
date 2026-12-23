import { isDeepStrictEqual } from "node:util";
import { expect, type Page } from "@playwright/test";
import { readUntil } from "@babojubot/process/test-support";
import {
  firstApprovalId,
  goalInput,
  readState,
} from "./support/organization.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import { settledBoxes } from "./support/layout.ts";
import { heldRoutes } from "./support/route-work.ts";
import {
  awaitedLater,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { test } from "./support/owner.ts";

/** 지도 화면은 셸이 뜬 뒤 따로 불러오는 코드·조회를 거쳐 그려지므로, 구독이 성립한 뒤에도 제목이 보일 때까지 기다린다. */
async function openMap(owner: TieredOwner, page: Page, path: string) {
  await openWithLiveEvents(owner, page, path);
  await expect(
    page.getByRole("heading", { name: "연구 지도", level: 1 })
  ).toBeVisible();
}

type Curves = { faint: number[]; strong: number[] };

/** 연결 하나를 그린 두 경로(정적 레이어의 연한 것, 그 위의 진한 것)의 좌표를 한 번에 읽는다. 아직 그리지 않은 경로는 빈 목록이다. */
const readCurves = (page: Page, layer: string, ids: string[]) =>
  page.evaluate(
    ({ layer, ids }) =>
      ids.map((id) => {
        const numbers = (selector: string) =>
          (document.querySelector(selector)?.getAttribute("d") ?? "")
            .match(/-?[\d.]+/g)
            ?.map(Number) ?? [];
        return {
          faint: numbers(`svg.${layer} path[data-id="${id}"]`),
          strong: numbers(
            `.react-flow__edge[data-id="${id}"] path.react-flow__edge-path`
          ),
        };
      }),
    { layer, ids }
  );

/** 두 경로가 모두 그려졌고 좌표마다 반 픽셀 안에서 같다. */
const drawnTogether = ({ faint, strong }: Curves) =>
  strong.length > 0 &&
  faint.length === strong.length &&
  faint.every((value, i) => Math.abs(value - strong[i]!) < 0.5);

/** 한 프레임에서 함께 읽은 선택 상태. `url`은 주소의 선택 노드(`?node=`)다. */
type SelectionFrame = {
  url: string | null;
  panel: string | null;
  heading: string | null;
  status: string | null;
  /** 이 상태가 이어진 프레임 수. */
  frames: number;
};

type SelectionRecord = {
  frames: SelectionFrame[];
  /** `requestAnimationFrame`이 찍은 표본 수. 멈출 때의 끝 표본은 세지 않는다. */
  ticks: number;
  on: boolean;
  sample: () => void;
};

/**
 * 선택 상태를 매 프레임 같은 관찰에서 읽어 바뀔 때마다 한 줄로 남긴다. 걸린 시간은 재지 않는다(성능 측정의 몫).
 * 멈출 때 같은 표본 함수로 지금 상태를 한 번 더 읽어 남겨, 시험이 Playwright로 확인한 최종 상태가 기록의 끝에 반드시 남는다.
 * 끝 표본이 없으면 CPU 감속에서 주소·패널이 frame 사이에 바뀐 뒤 frame 없이 기록이 끝나 최종 상태가 빠진다.
 */
async function watchSelection(page: Page) {
  await page.evaluate(() => {
    const w = window as typeof window & { selection: SelectionRecord };
    const record: SelectionRecord = {
      frames: [],
      ticks: 0,
      on: true,
      sample: () => {
        const detail = document.querySelector('[data-testid="node-detail"]');
        const now = {
          url: new URL(location.href).searchParams.get("node"),
          panel: detail?.getAttribute("data-node-id") ?? null,
          heading:
            detail?.querySelector('[data-testid="node-heading"]')
              ?.textContent ?? null,
          status:
            detail?.querySelector('[data-testid="node-status"]')?.textContent ??
            null,
        };
        const last = record.frames.at(-1);
        if (
          last &&
          last.url === now.url &&
          last.panel === now.panel &&
          last.heading === now.heading &&
          last.status === now.status
        )
          last.frames++;
        else record.frames.push({ ...now, frames: 1 });
      },
    };
    w.selection = record;
    const tick = () => {
      if (!record.on) return;
      record.ticks++;
      record.sample();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  return () =>
    page.evaluate(() => {
      const w = window as typeof window & { selection: SelectionRecord };
      w.selection.sample();
      w.selection.on = false;
      return { frames: w.selection.frames, ticks: w.selection.ticks };
    });
}

async function researchingOrganization(
  owner: TieredOwner,
  page: Page,
  name: string
) {
  const created = await page.request.post("/api/organizations", {
    data: { name, ...goalInput },
  });
  const org = (await created.json()) as { id: string };
  const approvalId = await firstApprovalId(owner, page.request, org.id);
  return { id: org.id, approvalId };
}

const mapEditCount = async (page: Page, orgId: string) =>
  (
    await readState<{ type: string }[]>(
      page.request,
      `/api/organizations/${orgId}/events`
    )
  ).filter((e) => e.type === "research_map.edited").length;

test("the owner sees the primary tree with faint secondary links, edits the map in the detail panel live, and each edit wakes the Lead", async ({
  page,
  context,
  owner,
}) => {
  const org = await researchingOrganization(owner, page, "지도 E2E 조직");
  await openMap(owner, page, `/orgs/${org.id}/map`);
  await expect(page.getByRole("main")).toContainText(
    "아직 연구 지도가 없습니다"
  );

  await page.request.post(
    `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
    { data: { decision: "approve" } }
  );
  const cards = page.getByTestId("map-node");
  await expect(cards).toHaveCount(2);
  const first = cards.filter({ hasText: "연구 문제 정리 1" });
  await expect(first).toContainText("연구 문제");
  await expect(first).toContainText("작업 1");

  await first.click();
  await expect(page).toHaveURL(/[?&]node=[0-9a-f-]{36}/);
  const panel = page.getByRole("complementary", { name: "노드 상세" });
  await expect(panel.getByTestId("node-status")).toHaveText("제안됨");
  const linked = panel.getByRole("region", { name: "연결 작업" });
  await expect(
    linked.getByRole("link", { name: /연구 문제 정리 1/ })
  ).toHaveCount(2);

  const other = await context.newPage();
  await openMap(owner, other, `/orgs/${org.id}/map`);
  await expect(other.getByTestId("map-node")).toHaveCount(2);

  const parentId = (await first.getAttribute("data-node-id"))!;
  await panel.getByRole("button", { name: "＋ 하위 노드" }).click();
  await expect(
    panel.getByRole("radio", { name: "가설·아이디어" })
  ).toBeChecked();
  await panel.getByLabel("새 노드 제목").fill("잡음 구간이 오류의 원인이다");
  // 편집 Event 재조회가 몰리는 느린 기기(CPU 4배 감속)에서, 추가한 노드로 넘어가는 동안 패널이 비거나 다른 노드를 보이지
  // 않는지 매 프레임 기록해 본다. 패널이 새 노드를 보인 뒤에 편집한다. 그 전에 편집하면 부모 노드가 바뀐다.
  const selection = await watchSelection(page);
  const cpu = await context.newCDPSession(page);
  await cpu.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await panel.getByRole("button", { name: "노드 추가" }).click();
  await expect(cards).toHaveCount(3);
  await expect(panel.getByLabel("제목", { exact: true })).toHaveValue(
    "잡음 구간이 오류의 원인이다"
  );
  await cpu.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const { frames, ticks } = await selection();
  // 끝 표본만으로 통과하지 않게 실제 frame 표본이 적어도 하나 있었는지 본다(수는 재지 않는다).
  expect(ticks).toBeGreaterThan(0);
  const childId = new URL(page.url()).searchParams.get("node")!;
  expect(childId).not.toBe(parentId);
  // 부모도 새 노드도 상태가 "제안됨"이다.
  const shows = (
    { panel: shown, heading, status }: SelectionFrame,
    id: string,
    title: string
  ) =>
    shown === id && heading?.startsWith(`${title} · `) && status === "제안됨";
  const states = frames.map((frame) =>
    frame.url === parentId && shows(frame, parentId, "연구 문제 정리 1")
      ? "parent"
      : frame.url === childId && shows(frame, parentId, "연구 문제 정리 1")
        ? "url-first"
        : frame.url === childId &&
            shows(frame, childId, "잡음 구간이 오류의 원인이다")
          ? "child"
          : JSON.stringify({ ...frame, frames: undefined })
  );
  const order = ["parent", "url-first", "child"];
  // 끝 표본은 시험이 위에서 확인한 최종 상태(새 노드의 주소와 패널)다.
  expect(states.at(-1)).toBe("child");
  expect(states.filter((state) => !order.includes(state))).toEqual([]);
  expect(states).toEqual(
    [...states].sort((a, b) => order.indexOf(a) - order.indexOf(b))
  );
  await expect
    .poll(() =>
      page.evaluate(() => {
        const card = document.querySelector(
          '.react-flow__node[aria-current="true"] [data-testid="map-node"]'
        );
        const detail = document.querySelector('[data-testid="node-detail"]');
        return {
          url: new URL(location.href).searchParams.get("node"),
          card: card?.getAttribute("data-node-id"),
          cardStatus: card?.getAttribute("data-status"),
          panel: detail?.getAttribute("data-node-id"),
          panelStatus: detail?.querySelector('[data-testid="node-status"]')
            ?.textContent,
        };
      })
    )
    .toEqual({
      url: childId,
      card: childId,
      cardStatus: "proposed",
      panel: childId,
      panelStatus: "제안됨",
    });
  await expect(other.getByTestId("map-node")).toHaveCount(3);
  await expect(panel).toContainText("연구 문제 정리 1");
  // 주 연결은 노드 아래 정적 레이어에 있고, 고른 노드의 경로는 그 위에 같은 경로로 진하게 겹쳐 그린다.
  const primaryCurves = async () =>
    (await readCurves(page, "rm-layer", [`primary:${childId}`]))[0]!;
  // 두 경로는 그리는 때가 달라 자리 잡을 때까지 둘 다 다시 읽는다.
  await expect
    .poll(async () => {
      const curves = await primaryCurves();
      return drawnTogether(curves) ? "drawn together" : curves;
    })
    .toBe("drawn together");

  await panel
    .getByLabel("제목", { exact: true })
    .fill("잡음 구간이 오류의 절반을 만든다");
  await panel.getByRole("button", { name: "제목 저장" }).click();
  await expect(
    cards.filter({ hasText: "잡음 구간이 오류의 절반을 만든다" })
  ).toHaveCount(1);
  await panel
    .getByLabel("상태", { exact: true })
    .selectOption({ label: "진행 중" });
  await expect(panel.getByTestId("node-status")).toHaveText("진행 중");
  const history = panel.getByRole("region", { name: "편집 기록" });
  await expect(history.locator('[data-editor="owner"]')).toHaveCount(3);
  await expect(history).toContainText("상태 제안됨 → 진행 중");

  // 주 부모가 바뀌면 지도 질의를 다시 받아 노드를 새로 배치한다. 그 전의 연결 경로를 기억해 두고 바뀐 뒤에 잰다.
  const pathBefore = (await primaryCurves()).faint;
  await panel.getByRole("button", { name: "주 부모 변경" }).click();
  await panel.getByLabel("새 주 부모 검색").fill("정리 2");
  await panel.getByRole("option", { name: /연구 문제 정리 2/ }).click();
  await panel
    .getByRole("button", { name: /주 부모를 .*연구 문제 정리 2/ })
    .click();
  await expect(panel.getByLabel("새 주 부모 검색")).toHaveCount(0);
  await expect(panel).toContainText("주 부모");
  await expect(history).toContainText(
    "주 부모: “연구 문제 정리 1” → “연구 문제 정리 2”"
  );
  // 편집 기록은 노드 질의로, 배치는 지도 질의로 따로 온다. 새 배치가 그려진 뒤에 위치를 잰다.
  await expect
    .poll(async () => {
      const { faint } = await primaryCurves();
      return faint.length > 0 && !isDeepStrictEqual(faint, pathBefore);
    })
    .toBe(true);

  const [before] = await settledBoxes([first]);
  await panel.getByRole("button", { name: "보조 연결" }).click();
  await panel.getByLabel("연결할 노드 검색").fill("정리 1");
  await panel.getByRole("option", { name: /연구 문제 정리 1/ }).click();
  await panel.getByRole("radio", { name: "뒷받침" }).click();
  await panel.getByRole("button", { name: "보조 연결 추가" }).click();
  await expect(panel.getByLabel("연결할 노드 검색")).toHaveCount(0);
  await expect(panel.locator("[data-link-id]")).toHaveCount(1);
  await expect(panel.locator("[data-link-id]")).toContainText("─뒷받침→");
  // 보조 연결은 지도 질의를 다시 받아 그린다. 새 연결이 지도에 그려진 뒤 자리 잡은 위치를 잰다.
  const linkId = await panel
    .locator("[data-link-id]")
    .getAttribute("data-link-id");
  await expect(
    page.locator(`svg.rm-links path[data-id="${linkId}"]`)
  ).toHaveCount(1);
  expect(await settledBoxes([first])).toEqual([before]);

  await page.route(
    `**/api/organizations/${org.id}/research-nodes/*`,
    (route) =>
      route.request().method() === "PATCH"
        ? route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "node_discarded" } }),
          })
        : route.fallback()
  );
  await panel.getByLabel("제목", { exact: true }).fill("저장되지 않을 제목");
  await panel.getByRole("button", { name: "제목 저장" }).click();
  await expect(panel.getByRole("alert")).toContainText("폐기된 노드는");
  await expect(panel.getByLabel("제목", { exact: true })).toHaveValue(
    "저장되지 않을 제목"
  );
  await page.unrouteAll({ behavior: "wait" });

  await first.click();
  // 선택이 바뀌어 패널이 첫 노드를 보일 때까지 기다린다. 그 전에 누르면 이전 노드를 폐기하려 한다.
  await expect(page).toHaveURL(
    new RegExp(`[?&]node=${await first.getAttribute("data-node-id")}`)
  );
  await expect(panel.getByLabel("제목", { exact: true })).toHaveValue(
    "연구 문제 정리 1"
  );
  await panel.getByRole("button", { name: "폐기", exact: true }).click();
  await expect(first).toHaveAttribute("data-status", "discarded");
  await expect(panel.getByTestId("node-status")).toHaveText("폐기");
  const toast = page.getByTestId("toast");
  await expect(toast).toContainText("노드를 폐기했습니다");
  await expect(
    linked.getByRole("link", { name: /연구 문제 정리 1/ })
  ).toHaveCount(2);
  await toast.getByRole("button", { name: "폐기 취소" }).click();
  await expect(first).toHaveAttribute("data-status", "proposed");
  await expect(toast).toHaveCount(0);

  await panel.getByRole("button", { name: "폐기", exact: true }).click();
  await expect(first).toHaveAttribute("data-status", "discarded");
  await toast.getByRole("button", { name: "닫기" }).click();
  await expect(toast).toHaveCount(0);
  await panel.getByRole("button", { name: /폐기 취소/ }).click();
  await expect(first).toHaveAttribute("data-status", "proposed");

  // 가짜 Lead는 받은 편집을 Lead 대화에 짚는다.
  await readUntil(
    owner,
    "WEB_MESSAGE_STATE",
    () =>
      readState<{ messages: { body: string }[] }>(
        page.request,
        `/api/organizations/${org.id}/messages`
      ),
    ({ messages }) =>
      messages.some((m) => m.body.includes("사용자의 연구 지도 편집"))
  );

  const edits = await mapEditCount(page, org.id);
  const [box] = await settledBoxes([first]);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height + 80, {
    steps: 8,
  });
  await page.mouse.up();
  await expect(
    page.getByRole("button", { name: /자동 정렬로 되돌리기/ })
  ).toBeVisible();
  expect(await mapEditCount(page, org.id)).toBe(edits);

  await linked.getByRole("link", { name: /연구 문제 정리 1 →/ }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
  await page
    .getByRole("region", { name: "연결된 연구 노드" })
    .getByRole("link")
    .click();
  await expect(page).toHaveURL(/\/map\?node=[0-9a-f-]{36}$/);
  await expect(panel).toContainText("연구 문제 정리 1");

  await page.setViewportSize({ width: 390, height: 844 });
  // 좁은 화면 배치는 media query가 바뀐 다음 그리기에서 바뀐다. 자리 잡은 위치를 잰다.
  const [canvas, aside] = await settledBoxes([
    page.getByTestId("map-canvas"),
    panel,
  ]);
  expect(aside.y).toBeGreaterThanOrEqual(canvas.y + canvas.height - 1);
  await panel
    .getByRole("button", { name: "＋ 하위 노드" })
    .scrollIntoViewIfNeeded();
  await expect(
    panel.getByRole("button", { name: "＋ 하위 노드" })
  ).toBeInViewport();
});

test("discarding two nodes in a row keeps both undo toasts, each undoing its own node", async ({
  page,
  owner,
}) => {
  const org = await researchingOrganization(owner, page, "토스트 더미 조직");
  await openMap(owner, page, `/orgs/${org.id}/map`);
  await page.request.post(
    `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
    { data: { decision: "approve" } }
  );
  const cards = page.getByTestId("map-node");
  await expect(cards).toHaveCount(2);
  // 화면 시계를 멈춰 토스트가 제 10초에 닫히지 않게 한다(타이머는 그대로 돈다). 부하가 큰 기기에서 두 번째 폐기까지
  // 10초를 넘겨 앞 토스트가 닫히면 검사가 수명이 아니라 더미를 보지 못한다. 토스트마다의 수명은 toast-stack 단위 검사가 본다.
  await page.clock.setFixedTime(new Date());
  const panel = page.getByRole("complementary", { name: "노드 상세" });
  const discard = async (title: string) => {
    const card = cards.filter({ hasText: title });
    await card.click();
    // 패널이 그 노드를 보일 때까지 기다린다. 그 전에 누르면 이전 노드를 폐기하려 한다.
    await expect(page).toHaveURL(
      new RegExp(`[?&]node=${await card.getAttribute("data-node-id")}`)
    );
    await expect(panel.getByLabel("제목", { exact: true })).toHaveValue(title);
    await panel.getByRole("button", { name: "폐기", exact: true }).click();
    await expect(card).toHaveAttribute("data-status", "discarded");
    return card;
  };
  const a = await discard("연구 문제 정리 1");
  const b = await discard("연구 문제 정리 2");

  const toasts = page.getByTestId("toast");
  await expect(toasts).toHaveCount(2);
  await expect(toasts.nth(0)).toContainText("연구 문제 정리 1");
  await expect(toasts.nth(1)).toContainText("연구 문제 정리 2");
  // 토스트는 들어오는 움직임이 끝난 자리에서 잰다.
  const [top, bottom] = await settledBoxes([toasts.nth(0), toasts.nth(1)]);
  expect(bottom.y).toBeGreaterThan(top.y);
  await expect(
    toasts.getByRole("button", { name: "폐기 취소", exact: true })
  ).toHaveCount(2);

  await toasts
    .filter({ hasText: "연구 문제 정리 1" })
    .getByRole("button", { name: "폐기 취소" })
    .click();
  await expect(a).toHaveAttribute("data-status", "proposed");
  await expect(b).toHaveAttribute("data-status", "discarded");
  await expect(toasts).toHaveCount(1);
  await expect(toasts).toContainText("연구 문제 정리 2");
});

test("a discard answered after the detail panel closes still offers its undo toast", async ({
  page,
  owner,
}) => {
  const org = await researchingOrganization(owner, page, "닫은 패널 폐기 조직");
  await openMap(owner, page, `/orgs/${org.id}/map`);
  await page.request.post(
    `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
    { data: { decision: "approve" } }
  );
  const cards = page.getByTestId("map-node");
  await expect(cards).toHaveCount(2);
  // 화면 시계를 멈춰 토스트가 제 10초에 닫히지 않게 한다(타이머는 그대로 돈다).
  await page.clock.setFixedTime(new Date());
  const panel = page.getByRole("complementary", { name: "노드 상세" });
  const card = cards.filter({ hasText: "연구 문제 정리 1" });
  await card.click();
  await expect(page).toHaveURL(
    new RegExp(`[?&]node=${await card.getAttribute("data-node-id")}`)
  );
  await expect(panel.getByLabel("제목", { exact: true })).toHaveValue(
    "연구 문제 정리 1"
  );
  const discardPath = `/api/organizations/${org.id}/research-nodes/${await card.getAttribute("data-node-id")}/discard`;
  const held = heldRoutes(owner, page, "the held discard");
  const sent = owner.signal();
  await page.route(`**${discardPath}`, async (route) => {
    sent.fire();
    await held.released();
    await route.fallback();
  });
  const answered = awaitedLater(
    page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname === discardPath
    )
  );
  await panel.getByRole("button", { name: "폐기", exact: true }).click();
  await owner.wait(sent.arrived, "WEB_ROUTE_ARRIVED");
  await panel.getByRole("button", { name: "상세 닫기" }).click();
  await expect(panel).toHaveCount(0);
  held.release();
  expect((await answered).status()).toBe(200);
  await held.end();
  await expect(card).toHaveAttribute("data-status", "discarded");
  const toast = page.getByTestId("toast");
  await expect(toast).toContainText("'연구 문제 정리 1' 노드를 폐기했습니다");
  await expect(toast.getByRole("button", { name: "폐기 취소" })).toHaveCount(1);
});

test("parallel secondary links between the same two nodes are drawn apart and listed by link ID", async ({
  page,
  owner,
}) => {
  const org = await researchingOrganization(owner, page, "병렬 보조 연결 조직");
  await page.request.post(
    `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
    { data: { decision: "approve" } }
  );
  const map = () =>
    readState<{ nodes: { id: string }[]; links: { id: string }[] }>(
      page.request,
      `/api/organizations/${org.id}/research-map`
    );
  const { nodes } = await readUntil(
    owner,
    "WEB_MAP_STATE",
    map,
    (now) => now.nodes.length === 2
  );
  const [from, to] = nodes;

  for (const kind of ["supports", "refutes", "relates", "relates"]) {
    const res = await page.request.post(
      `/api/organizations/${org.id}/research-links`,
      { data: { sourceNodeId: from!.id, targetNodeId: to!.id, kind } }
    );
    expect(res.status()).toBe(201);
  }
  const { links } = await map();
  expect(links).toHaveLength(4);

  await openMap(owner, page, `/orgs/${org.id}/map?node=${from!.id}`);
  for (const l of links)
    await expect(
      page.locator(
        `.react-flow__edge[data-id="${l.id}"] path.react-flow__edge-path`
      )
    ).toHaveCount(1);
  // 연결 경로는 노드 크기를 잰 뒤 다시 그려진다. 네 경로가 서로 다르고, 연결마다 연한 것(노드 아래 정적 레이어)과 그 위에 겹친 강조한
  // 것이 같은 길이 될 때까지 한꺼번에 다시 읽는다.
  await expect
    .poll(async () => {
      const curves = await readCurves(
        page,
        "rm-links",
        links.map((l) => l.id)
      );
      return {
        apart: new Set(curves.map(({ strong }) => strong.join(" "))).size,
        torn: curves.filter((pair) => !drawnTogether(pair)),
      };
    })
    .toEqual({ apart: 4, torn: [] });

  // 이름표는 그린 뒤 크기를 재서 자리를 잡으므로 자리를 잡을 때까지 기다린다.
  const labels = page.locator(".react-flow__edge-textwrapper");
  await expect(labels).toHaveCount(4);
  const apart = (a: DOMRect, b: DOMRect) =>
    a.bottom <= b.top ||
    b.bottom <= a.top ||
    a.right <= b.left ||
    b.right <= a.left;
  await expect
    .poll(async () => {
      const boxes = await labels.evaluateAll((els) =>
        els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect)
      );
      return {
        labels: boxes.length,
        overlapping: boxes.flatMap((a, i) =>
          boxes
            .slice(i + 1)
            .filter((b) => !apart(a, b))
            .map((b) => [a, b])
        ),
      };
    })
    .toEqual({ labels: 4, overlapping: [] });

  const panel = page.getByRole("complementary", { name: "노드 상세" });
  const rows = panel.locator("[data-link-id]");
  await expect(rows).toHaveCount(4);
  await expect(rows.filter({ hasText: "─관련→" })).toHaveCount(2);
  for (const l of links)
    await expect(panel.locator(`[data-link-id="${l.id}"]`)).toHaveCount(1);
});
