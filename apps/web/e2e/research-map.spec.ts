import { expect, test, type Page } from "@playwright/test";
import { firstApprovalId, goalInput } from "./support/organization.ts";
import { openWithLiveEvents, pageLoad } from "./support/live-events.ts";
import { settledBoxes } from "./support/layout.ts";
import { heldRoutes } from "./support/route-work.ts";
import { test as ownedTest } from "./support/owner.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";

/**
 * 연구 지도 화면을 연다. 지도 화면은 셸이 뜬 뒤 따로 불러오는 코드·조회를 거쳐 그려져, 새 context의 첫 표시는
 * 기기 부하에 따라 구독 성립 뒤에도 수 초가 걸린다(부하 평균 약 10에서 3.6~6.5초, CPU 2배 감속 4~11초).
 * 그려질 때까지를 화면 이동으로 보고 테스트 시간 안에서 기다리며, 그 뒤 검사는 기본 기대 시간을 쓴다.
 */
async function openMap(page: Page, path: string) {
  await openWithLiveEvents(page, path);
  const heading = page.getByRole("heading", { name: "연구 지도", level: 1 });
  // 조회 실패 안내가 뜨면 기다리지 않고 바로 실패한다.
  await heading.or(page.getByRole("alert")).first().waitFor();
  await expect(heading).toBeVisible();
}

/** 한 프레임에서 함께 읽은 선택 상태: 주소의 선택 노드(`?node=`), 상세 패널의 노드, 그 패널 제목·상태 글. */
type SelectionFrame = {
  url: string | null;
  panel: string | null;
  heading: string | null;
  status: string | null;
  /** 이 상태가 이어진 프레임 수. */
  frames: number;
};

/** 페이지에 둔 선택 기록: 남긴 상태, 계속 기록하는가, 지금 상태를 한 번 읽어 남기는 표본 함수(매 frame과 끝이 같은 것을 씀). */
type SelectionRecord = {
  frames: SelectionFrame[];
  /** `requestAnimationFrame`이 찍은 표본 수. 멈출 때의 끝 표본은 세지 않는다. */
  ticks: number;
  on: boolean;
  sample: () => void;
};

/**
 * 선택 상태를 매 프레임 같은 관찰에서 읽어, 바뀔 때마다 한 줄로 남긴다. 돌려받은 함수가 기록을 멈추고 기록을 준다.
 * 걸린 시간은 재지 않는다(성능 측정의 몫). 기록은 패널이 빈 프레임과 다른 노드를 보인 프레임까지 담는다.
 * 멈출 때는 같은 표본 함수로 지금 상태를 직접 한 번 더 읽어 남긴다(이 끝 표본은 `frames`에 한 번으로 들어가고, 함께 주는 실제
 * frame 표본 수 `ticks`에는 세지 않는다). 시험이 Playwright로 확인한 최종 상태가 기록의 끝에 반드시 남고, 다음 frame이 그 전에
 * 돌았는지에 기대지 않는다. 끝 표본 없이 멈추면 CPU 감속에서 주소·패널이 frame 사이에 바뀐 뒤 frame 없이 기록이 끝나 최종 상태가
 * 빠졌다(PR #310 CI 46890492153).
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

/** 승인을 받아 가짜 작업자들이 작업마다 연구 노드를 만든 조직. */
async function researchingOrganization(page: Page, name: string) {
  const created = await page.request.post("/api/organizations", {
    data: { name, ...goalInput },
  });
  const org = (await created.json()) as { id: string };
  const approvalId = await firstApprovalId(page.request, org.id);
  return { id: org.id, approvalId };
}

const mapEditCount = async (page: Page, orgId: string) =>
  (
    (await (
      await page.request.get(`/api/organizations/${orgId}/events`)
    ).json()) as { type: string }[]
  ).filter((e) => e.type === "research_map.edited").length;

test("the owner sees the primary tree with faint secondary links, edits the map in the detail panel live, and each edit wakes the Lead", async ({
  page,
  context,
}) => {
  const org = await researchingOrganization(page, "지도 E2E 조직");
  await openMap(page, `/orgs/${org.id}/map`);
  await expect(page.getByRole("main")).toContainText(
    "아직 연구 지도가 없습니다"
  );

  // 승인하면 가짜 작업자가 작업마다 연구 노드를 만들어 작업을 잇는다. 새로고침 없이 지도에 나타난다.
  await page.request.post(
    `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
    { data: { decision: "approve" } }
  );
  const runs = { timeout: 20_000 };
  const cards = page.getByTestId("map-node");
  await expect(cards).toHaveCount(2, runs);
  const first = cards.filter({ hasText: "연구 문제 정리 1" });
  await expect(first).toContainText("연구 문제");
  await expect(first).toContainText("작업 1", runs);

  // 노드를 고르면 상세 패널: 종류·상태·연결 작업과 산출물.
  await first.click();
  await expect(page).toHaveURL(/[?&]node=[0-9a-f-]{36}/);
  const panel = page.getByRole("complementary", { name: "노드 상세" });
  await expect(panel.getByTestId("node-status")).toHaveText("제안됨");
  const linked = panel.getByRole("region", { name: "연결 작업" });
  await expect(
    linked.getByRole("link", { name: /연구 문제 정리 1/ })
  ).toHaveCount(2, runs);

  // 다른 탭에서도 같은 지도가 새로고침 없이 갱신된다.
  const other = await context.newPage();
  await openMap(other, `/orgs/${org.id}/map`);
  await expect(other.getByTestId("map-node")).toHaveCount(2);

  // 하위 노드 추가: 종류 기본값은 부모 다음 단계다.
  const parentId = (await first.getAttribute("data-node-id"))!;
  await panel.getByRole("button", { name: "＋ 하위 노드" }).click();
  await expect(
    panel.getByRole("radio", { name: "가설·아이디어" })
  ).toBeChecked();
  await panel.getByLabel("새 노드 제목").fill("잡음 구간이 오류의 원인이다");
  // 추가한 노드가 선택되면 패널은 비거나 다른 노드를 보이지 않고 부모에서 그 노드로 바로 넘어가며, 패널의 제목·상태는
  // 늘 패널이 보이는 노드의 것이다. 편집 Event 재조회가 몰리는 느린 기기(CPU 4배 감속)에서 매 프레임 기록해 본다.
  // 주소가 먼저 바뀌고 패널이 따라오기까지의 시간은 성능 측정의 몫이라 여기서 재지 않는다.
  // 패널이 새 노드를 보인 뒤에 편집한다. 그 전에 편집하면 부모 노드가 바뀐다.
  const selection = await watchSelection(page);
  const cpu = await context.newCDPSession(page);
  await cpu.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await panel.getByRole("button", { name: "노드 추가" }).click();
  await expect(cards).toHaveCount(3);
  await expect(panel.getByLabel("제목", { exact: true })).toHaveValue(
    "잡음 구간이 오류의 원인이다",
    runs
  );
  await cpu.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const { frames, ticks } = await selection();
  // 끝 표본만으로 통과하지 않게 실제 frame 표본이 적어도 하나 있었는지 본다(수는 재지 않음, PR #310 외부 리뷰 3회차 STD-REC-1-R3).
  expect(ticks).toBeGreaterThan(0);
  const childId = new URL(page.url()).searchParams.get("node")!;
  expect(childId).not.toBe(parentId);
  // 프레임마다 허용한 상태 중 하나다: 고르기 전(부모), 주소만 새 노드, 패널도 새 노드. 상태는 뒤로 가지 않고 새 노드에서 끝난다.
  // 패널은 어느 상태에서든 그 노드의 제목과 상태(부모도 새 노드도 "제안됨")를 함께 보인다.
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
  // 끝 표본은 시험이 위에서 확인한 최종 상태(새 노드의 주소와 패널)다. 그 앞 frame들은 허용한 상태이고 순서를 어기지 않아야
  // 한다: 패널이 비거나 다른 노드를 보인 frame, 새 노드에서 부모로 돌아간 frame이 있으면 아래 두 확인이 실패한다.
  expect(states.at(-1)).toBe("child");
  expect(states.filter((state) => !order.includes(state))).toEqual([]);
  expect(states).toEqual(
    [...states].sort((a, b) => order.indexOf(a) - order.indexOf(b))
  );
  // 지도에서 고른 노드(`aria-current`)와 패널의 노드·상태가 한 관찰에서 같다.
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
  const curve = async (selector: string) =>
    ((await page.locator(selector).getAttribute("d")) ?? "")
      .match(/-?[\d.]+/g)!
      .map(Number);
  // 두 경로는 그리는 때가 달라 자리 잡을 때까지 둘 다 다시 읽는다.
  await expect(async () => {
    const strong = await curve(
      `.react-flow__edge[data-id="primary:${childId}"] path.react-flow__edge-path`
    );
    const faint = await curve(
      `svg.rm-layer path[data-id="primary:${childId}"]`
    );
    expect(faint).toHaveLength(strong.length);
    faint.forEach((v, i) => expect(v).toBeCloseTo(strong[i]!, 0));
  }).toPass(pageLoad);

  // 제목·상태 수정. 편집 기록에 편집자가 남는다.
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

  // 주 부모 변경: 다른 문제 아래로.
  // 주 부모가 바뀌면 지도 질의를 다시 받아 노드를 새로 배치한다. 그 전의 연결 경로를 기억해 두고 바뀐 뒤에 잰다.
  const primaryPath = `svg.rm-layer path[data-id="primary:${childId}"]`;
  const pathBefore = await curve(primaryPath);
  await panel.getByRole("button", { name: "주 부모 변경" }).click();
  await panel.getByLabel("새 주 부모 검색").fill("정리 2");
  await panel.getByRole("option", { name: /연구 문제 정리 2/ }).click();
  await panel
    .getByRole("button", { name: /주 부모를 .*연구 문제 정리 2/ })
    .click();
  // 바꾸고 나면 주 부모 변경 창은 닫힌다.
  await expect(panel.getByLabel("새 주 부모 검색")).toHaveCount(0);
  await expect(panel).toContainText("주 부모");
  await expect(history).toContainText(
    "주 부모: “연구 문제 정리 1” → “연구 문제 정리 2”"
  );
  // 편집 기록은 노드 질의로, 배치는 지도 질의로 따로 온다. 새 배치가 그려진 뒤에 위치를 잰다.
  await expect.poll(() => curve(primaryPath)).not.toEqual(pathBefore);

  // 보조 연결 추가: 원래 문제를 뒷받침한다. 주 배치는 바뀌지 않는다.
  const [before] = await settledBoxes([first]);
  await panel.getByRole("button", { name: "보조 연결" }).click();
  await panel.getByLabel("연결할 노드 검색").fill("정리 1");
  await panel.getByRole("option", { name: /연구 문제 정리 1/ }).click();
  await panel.getByRole("radio", { name: "뒷받침" }).click();
  await panel.getByRole("button", { name: "보조 연결 추가" }).click();
  // 더하고 나면 보조 연결 창은 닫힌다.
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

  // 거부·실패한 편집은 지도를 바꾸지 않고 이유를 보이며 입력을 지우지 않는다.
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

  // 하위·보조 연결·작업이 있는 노드를 폐기해도 기록은 남고, 폐기 취소로 이전 상태로 돌아간다.
  await first.click();
  // 선택이 바뀌어 패널이 첫 노드를 보일 때까지 기다린다. 그 전에 누르면 이전 노드를 폐기하려 한다.
  await expect(page).toHaveURL(
    new RegExp(`[?&]node=${await first.getAttribute("data-node-id")}`)
  );
  await expect(panel.getByLabel("제목", { exact: true })).toHaveValue(
    "연구 문제 정리 1"
  );
  // 폐기는 되돌릴 수 있어 묻지 않고 바로 하고, 화면 아래 토스트에서 폐기 취소를 준다.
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

  // 패널의 폐기 취소도 그대로 있다. 토스트는 닫기로 닫는다.
  await panel.getByRole("button", { name: "폐기", exact: true }).click();
  await expect(first).toHaveAttribute("data-status", "discarded");
  await toast.getByRole("button", { name: "닫기" }).click();
  await expect(toast).toHaveCount(0);
  await panel.getByRole("button", { name: /폐기 취소/ }).click();
  await expect(first).toHaveAttribute("data-status", "proposed");

  // 사용자 편집은 Lead를 깨우고, 가짜 Lead는 받은 편집을 Lead 대화에 짚는다.
  await expect
    .poll(
      async () =>
        (
          (await (
            await page.request.get(`/api/organizations/${org.id}/messages`)
          ).json()) as { messages: { body: string }[] }
        ).messages.some((m) => m.body.includes("사용자의 연구 지도 편집")),
      runs
    )
    .toBe(true);

  // 노드 끌기는 보기 상태다. 편집 기록도 Lead 깨우기도 만들지 않는다.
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

  // 작업 상세에서 연결된 연구 노드로 이동한다.
  await linked.getByRole("link", { name: /연구 문제 정리 1 →/ }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
  await page
    .getByRole("region", { name: "연결된 연구 노드" })
    .getByRole("link")
    .click();
  await expect(page).toHaveURL(/\/map\?node=[0-9a-f-]{36}$/);
  await expect(panel).toContainText("연구 문제 정리 1");

  // 좁은 화면에서는 상세 패널이 지도 아래에 쌓인다.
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
}) => {
  const org = await researchingOrganization(page, "토스트 더미 조직");
  await openMap(page, `/orgs/${org.id}/map`);
  await page.request.post(
    `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
    { data: { decision: "approve" } }
  );
  const cards = page.getByTestId("map-node");
  await expect(cards).toHaveCount(2, { timeout: 20_000 });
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

  // 새 토스트가 와도 앞 토스트는 남는다. 먼저 폐기한 노드의 토스트가 위, 새 토스트가 맨 아래다.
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

  // 앞 토스트의 폐기 취소는 그 노드만 되돌리고, 뒤 토스트는 남는다.
  await toasts
    .filter({ hasText: "연구 문제 정리 1" })
    .getByRole("button", { name: "폐기 취소" })
    .click();
  await expect(a).toHaveAttribute("data-status", "proposed");
  await expect(b).toHaveAttribute("data-status", "discarded");
  await expect(toasts).toHaveCount(1);
  await expect(toasts).toContainText("연구 문제 정리 2");
});

// 폐기의 답이 오기 전에 상세 패널을 닫아도 폐기 취소 토스트는 뜬다. 토스트는 패널이 아니라 폐기한 일에 딸린다.
ownedTest(
  "a discard answered after the detail panel closes still offers its undo toast",
  async ({ page, owner }) => {
    const org = await researchingOrganization(page, "닫은 패널 폐기 조직");
    await openMap(page, `/orgs/${org.id}/map`);
    await page.request.post(
      `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
      { data: { decision: "approve" } }
    );
    const cards = page.getByTestId("map-node");
    await expect(cards).toHaveCount(2, { timeout: 20_000 });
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
    // 붙잡은 요청은 이 시험의 소유자가 맡은 gate에서 기다린다(본문이 풀지 못하고 실패해도 정리가 열고 route를 뗀다).
    const held = heldRoutes(owner, page, "the held discard");
    await page.route(
      `**/api/organizations/${org.id}/research-nodes/*/discard`,
      async (route) => {
        await held.released();
        await route.fallback();
      }
    );
    const answered = awaitedLater(
      page.waitForResponse((r) => r.url().endsWith("/discard") && r.ok())
    );
    await panel.getByRole("button", { name: "폐기", exact: true }).click();
    await panel.getByRole("button", { name: "상세 닫기" }).click();
    await expect(panel).toHaveCount(0);
    held.release();
    await answered;
    await held.end();
    await expect(card).toHaveAttribute("data-status", "discarded");
    const toast = page.getByTestId("toast");
    await expect(toast).toContainText("'연구 문제 정리 1' 노드를 폐기했습니다");
    await expect(toast.getByRole("button", { name: "폐기 취소" })).toHaveCount(
      1
    );
  }
);

test("parallel secondary links between the same two nodes are drawn apart and listed by link ID", async ({
  page,
}) => {
  const org = await researchingOrganization(page, "병렬 보조 연결 조직");
  await page.request.post(
    `/api/organizations/${org.id}/approvals/${org.approvalId}/decision`,
    { data: { decision: "approve" } }
  );
  let nodes: { id: string; title: string }[] = [];
  await expect
    .poll(
      async () => {
        const res = await page.request.get(
          `/api/organizations/${org.id}/research-map`
        );
        nodes = ((await res.json()) as { nodes: typeof nodes }).nodes;
        return nodes.length;
      },
      { timeout: 20_000 }
    )
    .toBe(2);
  const [from, to] = nodes;

  // 같은 방향의 두 노드 사이: 종류가 다른 연결 2개와 같은 종류의 연결 2개.
  for (const kind of ["supports", "refutes", "relates", "relates"]) {
    const res = await page.request.post(
      `/api/organizations/${org.id}/research-links`,
      { data: { sourceNodeId: from!.id, targetNodeId: to!.id, kind } }
    );
    expect(res.status()).toBe(201);
  }
  const links = (
    (await (
      await page.request.get(`/api/organizations/${org.id}/research-map`)
    ).json()) as { links: { id: string }[] }
  ).links;
  expect(links).toHaveLength(4);

  // 새 context의 첫 지도 표시를 한 번의 기대 시간에 넣지 않는다. 지도가 그려진 뒤 연결을 검사한다.
  await openMap(page, `/orgs/${org.id}/map?node=${from!.id}`);
  const paths = links.map((l) =>
    page.locator(
      `.react-flow__edge[data-id="${l.id}"] path.react-flow__edge-path`
    )
  );
  for (const p of paths) await expect(p).toHaveCount(1);
  // 연결 경로는 노드 크기를 잰 뒤 다시 그려진다. 네 경로가 서로 다를 때까지 다시 읽는다.
  await expect
    .poll(
      async () =>
        new Set(await Promise.all(paths.map((p) => p.getAttribute("d")))).size,
      pageLoad
    )
    .toBe(4);

  // 연한 보조 연결은 노드 아래 정적 레이어에 있고, 강조한 연결은 그 위에 같은 경로로 겹쳐 그린다.
  const sameCurves = async () => {
    for (const l of links) {
      const curve = async (selector: string) =>
        ((await page.locator(selector).getAttribute("d")) ?? "")
          .match(/-?[\d.]+/g)!
          .map(Number);
      const faint = await curve(`svg.rm-links path[data-id="${l.id}"]`);
      const strong = await curve(
        `.react-flow__edge[data-id="${l.id}"] path.react-flow__edge-path`
      );
      expect(faint).toHaveLength(strong.length);
      faint.forEach((v, i) => expect(v).toBeCloseTo(strong[i]!, 0));
    }
  };
  await expect(sameCurves).toPass(pageLoad);

  // 선택한 노드에 닿은 연결의 종류 이름도 서로 겹치지 않는다. 이름표는 그린 뒤 크기를 재서 자리를 잡으므로 자리를 잡을 때까지 기다린다.
  const labels = page.locator(".react-flow__edge-textwrapper");
  await expect(labels).toHaveCount(4);
  await expect(async () => {
    const boxes = await labels.evaluateAll((els) =>
      els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect)
    );
    for (const [i, a] of boxes.entries())
      for (const b of boxes.slice(i + 1))
        expect(
          a.bottom <= b.top ||
            b.bottom <= a.top ||
            a.right <= b.left ||
            b.right <= a.left
        ).toBe(true);
  }).toPass({ timeout: 5_000 });

  // 상세 패널은 관계마다 한 행씩 보인다. 같은 종류의 두 연결도 따로 보인다.
  const panel = page.getByRole("complementary", { name: "노드 상세" });
  const rows = panel.locator("[data-link-id]");
  await expect(rows).toHaveCount(4);
  await expect(rows.filter({ hasText: "─관련→" })).toHaveCount(2);
  for (const l of links)
    await expect(panel.locator(`[data-link-id="${l.id}"]`)).toHaveCount(1);
});
