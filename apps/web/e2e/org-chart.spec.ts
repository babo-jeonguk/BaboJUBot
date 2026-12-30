import { present } from "@babojubot/contracts/testing";
import { expect, type Locator, type Page } from "@playwright/test";
import {
  agentDetailSchema,
  organizationDetailSchema,
  type AgentAppearance,
} from "@babojubot/contracts";
import {
  approved,
  createdOrganization,
  firstApprovalId,
  readState,
  leadOf,
} from "./support/organization.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import {
  animationsEnded,
  expectNoHorizontalOverflow,
  settledBoxes,
  type Box,
} from "./support/layout.ts";
import { test } from "./support/owner.ts";
import type { TieredOwner } from "@babojubot/process/test-cleanup";

/** 스크린샷을 남길 곳. 지정하면 조직도·꾸미기 창을 찍는다(사람이 보는 확인용이며 비교하지 않는다). */
const shots = process.env.E2E_SHOTS;
const shot = async (page: Page, name: string) => {
  if (!shots) return;
  // 고른 칸 테두리 전환 같은 화면 효과가 끝난 뒤 찍는다.
  await animationsEnded(page);
  await page.screenshot({ path: `${shots}/${name}.png` });
};

/** 지금 색과 다른, 꾸미기 창에서 고를 색. */
function otherColor(current: AgentAppearance["color"]): {
  value: AgentAppearance["color"];
  label: string;
} {
  switch (current) {
    case "lilac":
      return { value: "sky", label: "하늘색" };
    case "sky":
    case "mint":
    case "peach":
    case "lemon":
    case "rose":
    case "sand":
    case "slate":
      return { value: "lilac", label: "라벤더색" };
  }
}

type Point = { x: number; y: number };
type Eyes = { face: Point; left: Point; right: Point };
const eyesIn = (face: Box, left: Box, right: Box): Eyes => {
  const centre = (box: Box) => ({
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
  });
  const inFace = (pupil: Box) => ({
    x: ((centre(pupil).x - face.x) / face.width) * 100,
    y: ((centre(pupil).y - face.y) / face.height) * 100,
  });
  return { face: centre(face), left: inFace(left), right: inFace(right) };
};

/** 얼굴의 가운데(화면 자리)와, 그 얼굴의 폭과 높이를 100으로 친 두 눈동자의 가운데. */
async function settledEyes(
  face: Locator,
  holds: (eyes: Eyes) => boolean = () => true
) {
  const pupils = face.locator(".face-pupil");
  return eyesIn(
    ...(await settledBoxes({
      shown: [{ at: pupils, count: 2 }],
      of: [face, pupils.nth(0), pupils.nth(1)],
      holds: (boxes) => holds(eyesIn(...boxes)),
    }))
  );
}

async function teamOrganization(owner: TieredOwner, page: Page, name: string) {
  const { id } = await createdOrganization(owner, page.request, { name });
  const api = (path: string) => `/api/organizations/${id}${path}`;
  const approvalId = await firstApprovalId(owner, page.request, id);
  await approved(page.request, id, approvalId);
  const org = await readState(page.request, api(""), organizationDetailSchema);
  const workers = org.agents.filter((a) => a.role === "worker");
  expect(workers).toHaveLength(2);
  return {
    id,
    api,
    lead: leadOf(org),
    worker: present(workers[0], "the first Worker"),
    other: present(workers[1], "the second Worker"),
  };
}

test("the owner sees the team as an org chart, renames a worker and customizes its face while another tab follows", async ({
  page,
  context,
  owner,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const org = await teamOrganization(owner, page, "조직도 E2E 조직");
  const { lead, worker, other } = org;

  await openWithLiveEvents(owner, page, `/orgs/${org.id}/agents`);
  const chart = page.getByRole("region", { name: "조직도" });
  await expect(chart).toContainText("작업자 2명");
  const node = (name: string | RegExp) =>
    chart.getByRole("link", {
      name: typeof name === "string" ? new RegExp(name) : name,
    });
  // 카드를 그린 다음 frame에 한눈에 맞춘다. 맞춘 뒤에는 Lead가 캔버스 가운데에 있다.
  await settledBoxes({
    shown: [{ at: chart.locator("[data-agent-node]"), count: 3 }],
    of: [
      node(lead.name),
      node(worker.name),
      node(other.name),
      chart.locator(".react-flow"),
    ],
    holds: ([above, left, right, canvas]) =>
      left.y > above.y + above.height &&
      Math.abs(left.y - right.y) < 2 &&
      Math.abs(above.x + above.width / 2 - (canvas.x + canvas.width / 2)) < 2,
  });
  await expect(chart.locator(".react-flow__edge")).toHaveCount(2);
  await expect(node(lead.name)).toContainText("Research Lead");
  await expect(node(worker.name)).toContainText("작업자");
  await expect(
    chart.getByRole("button", { name: "한눈에 보기" })
  ).toBeVisible();
  const leadFace = node(lead.name).locator("svg.face");
  // 깜빡임과 들썩임은 포인터와 상관없이 눈동자의 자리를 바꾼다.
  await page.addStyleTag({
    content: ".face * { animation: none !important; }",
  });
  await expect(leadFace).not.toHaveAttribute("data-tracking", "");
  const atRest = await settledEyes(leadFace);
  await page.mouse.move(atRest.face.x + 120, atRest.face.y - 120);
  await expect(leadFace).toHaveAttribute("data-tracking", "");
  await settledEyes(
    leadFace,
    ({ left, right }) =>
      left.x > atRest.left.x + 1 &&
      left.y < atRest.left.y - 1 &&
      right.x > atRest.right.x + 1 &&
      right.y < atRest.right.y - 1
  );
  await page.mouse.move(1430, 890);
  await expect(leadFace).not.toHaveAttribute("data-tracking", "");
  await settledEyes(
    leadFace,
    ({ left, right }) =>
      Math.abs(left.x - atRest.left.x) < 0.1 &&
      Math.abs(left.y - atRest.left.y) < 0.1 &&
      Math.abs(right.x - atRest.right.x) < 0.1 &&
      Math.abs(right.y - atRest.right.y) < 0.1
  );
  await shot(page, "org-chart-1440");

  const watcher = await context.newPage();
  await openWithLiveEvents(owner, watcher, `/orgs/${org.id}/agents`);
  const watched = watcher.getByRole("region", { name: "조직도" });
  await expect(watched).toContainText(worker.name);

  await node(worker.name).click();
  await expect(page).toHaveURL(new RegExp(`/agents/${worker.id}$`));
  await page.getByRole("button", { name: worker.name, exact: true }).click();
  const input = page.getByRole("textbox", { name: "에이전트 이름" });
  await input.fill("취소할 이름");
  await input.press("Escape");
  await expect(
    page.getByRole("heading", { name: worker.name, exact: true })
  ).toBeVisible();

  await page.getByRole("button", { name: worker.name, exact: true }).click();
  await input.fill("research lead");
  await input.press("Enter");
  // 오류는 이름 칸 바로 아래에 있다. 칸을 감싼 요소 안에서 찾는다.
  await expect(input.locator("..").getByRole("alert")).toHaveText(
    "같은 이름의 에이전트가 이미 있습니다. 다른 이름을 적으세요."
  );
  await input.fill("  통계 담당  ");
  await input.press("Enter");
  await expect(
    page.getByRole("heading", { name: "통계 담당", exact: true })
  ).toBeVisible();
  await expect(watched.getByRole("link", { name: /통계 담당/ })).toBeVisible();
  await shot(page, "agent-detail-1440");

  // 기본 얼굴은 매번 새 ID에서 정해지므로, 저장으로 바뀌는 것이 보이게 지금 얼굴을 읽어 그와 다른 색을 고른다.
  const current = (
    await readState(
      page.request,
      org.api(`/agents/${worker.id}`),
      agentDetailSchema
    )
  ).appearance;
  const color = otherColor(current.color);
  await page.getByRole("button", { name: "얼굴 꾸미기" }).click();
  const dialog = page.getByRole("dialog", { name: "얼굴 꾸미기" });
  await dialog.getByRole("radio", { name: color.label }).check();
  await dialog.getByRole("radio", { name: "반짝이는 눈" }).check();
  await dialog.getByRole("radio", { name: "활짝 웃는 입" }).check();
  await dialog.getByRole("radio", { name: "안경" }).check();
  const preview = dialog.getByRole("img", { name: /얼굴 미리 보기/ });
  await expect(preview).toHaveAttribute("data-accessory", "glasses");
  await expect(preview).toHaveAttribute("data-color", color.value);
  await shot(page, "face-customizer-1440");
  await dialog.getByRole("button", { name: "저장" }).click();
  await expect(dialog).toBeHidden();
  const saved = await readState(
    page.request,
    org.api(`/agents/${worker.id}`),
    agentDetailSchema
  );
  expect(saved.appearance).toEqual({
    color: color.value,
    eyes: "sparkle",
    mouth: "grin",
    accessory: "glasses",
  });
  await expect(
    watched
      .getByRole("link", { name: /통계 담당/ })
      .locator(`svg[data-accessory="glasses"][data-color="${color.value}"]`)
  ).toBeVisible();
  await watcher.close();

  await page.getByRole("button", { name: "얼굴 꾸미기" }).click();
  await dialog.getByRole("radio", { name: "새싹" }).check();
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(
    page.getByRole("button", { name: "얼굴 꾸미기" }).locator("svg.face")
  ).toHaveAttribute("data-accessory", "glasses");

  await page.goto(`/orgs/${org.id}/activity`);
  await expect(page.getByRole("list", { name: "활동 stream" })).toContainText(
    `${worker.name} → 통계 담당`
  );
});

test("the org chart stacks the team under the Lead at 390px without overflowing, and faces hold still with reduced motion", async ({
  page,
  owner,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const org = await teamOrganization(owner, page, "좁은 조직도 E2E 조직");

  await page.goto(`/orgs/${org.id}/agents`);
  const chart = page.getByRole("region", { name: "조직도" });
  const links = chart.getByRole("link");
  const shown = [{ at: links, count: 3 }] as const;
  const node = (name: string) =>
    chart.getByRole("link", { name: new RegExp(name) });
  // 폭을 잰 뒤에 세로로 쌓는다. 작업자끼리도 위아래로 놓이는 것은 이 배치뿐이다.
  const boxes = await settledBoxes({
    shown,
    of: [node(org.lead.name), node(org.worker.name), node(org.other.name)],
    holds: ([lead, first, second]) =>
      first.y > lead.y + lead.height && second.y > first.y + first.height,
  });
  for (const box of boxes) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  expect(boxes[1].x).toBeGreaterThan(boxes[0].x);
  await expectNoHorizontalOverflow(page, shown);
  await expect(chart.locator(".face-eye").first()).toHaveCSS(
    "animation-name",
    "none"
  );
  await shot(page, "org-chart-390");

  await chart.getByRole("link", { name: new RegExp(org.worker.name) }).click();
  await page.getByRole("button", { name: "얼굴 꾸미기" }).click();
  const dialog = page.getByRole("dialog", { name: "얼굴 꾸미기" });
  await expect(dialog.getByRole("button", { name: "저장" })).toBeInViewport();
  await shot(page, "face-customizer-390");
});
