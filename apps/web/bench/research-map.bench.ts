import { expect, type Page } from "@playwright/test";
import { firstApprovalId, goalInput } from "../e2e/support/organization.ts";
import { test } from "../e2e/support/owner.ts";
import type { TieredOwner } from "@babojubot/process/test-cleanup";

// 연구 지도 성능 측정. 손으로 `pnpm --filter @babojubot/web run bench`로 돌린다. 화면은 프로덕션 빌드(vite preview)이고 값은 헤드리스
// Chromium 소프트웨어 렌더링이라 실제 GPU 프레임이 아니며, 변경 전후·조합끼리 비교하는 용도다. 조합마다 새 조직과 새 화면에서
// 재므로 `openMs`는 늘 그 지도를 처음 여는 값이다.

/** 재는 노드 수(`MAP_PERF_SIZES=50,200`). 승인 때 Lead가 만드는 노드는 세지 않은 수다. */
const sizes = (process.env.MAP_PERF_SIZES ?? "50,200,500")
  .split(",")
  .map((given) => {
    const size = Number(given);
    // 서로 다른 두 노드를 잇는 링크를 만들므로 둘은 있어야 한다.
    if (!Number.isInteger(size) || size < 2)
      throw new Error(
        `MAP_PERF_SIZES는 2 이상의 정수를 쉼표로 잇는다: ${given}`
      );
    return size;
  });
const linkRatios = [0, 0.2, 1];
const viewports = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
];
const kinds = ["problem", "hypothesis", "method", "experiment", "result"];
const linkKinds = ["supports", "refutes", "relates"];

/** 고정 seed 난수. 조합마다 같은 지도를 만든다. */
function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
}

async function researchingOrganization(
  owner: TieredOwner,
  page: Page,
  name: string
) {
  const org = (await (
    await page.request.post("/api/organizations", {
      data: { name, ...goalInput },
    })
  ).json()) as { id: string };
  const approvalId = await firstApprovalId(owner, page.request, org.id);
  await page.request.post(
    `/api/organizations/${org.id}/approvals/${approvalId}/decision`,
    { data: { decision: "approve" } }
  );
  return org.id;
}

const nodeTitle = (index: number) =>
  `측정 노드 ${index} — 긴 한국어 제목으로 줄바꿈과 말줄임을 확인한다`;

async function seedNodes(page: Page, orgId: string, count: number) {
  const rand = random(count);
  const nodes: { id: string; depth: number }[] = [];
  for (let i = 0; i < count; i++) {
    const parents = nodes.filter((n) => n.depth < 4);
    const parent =
      i < 3 || rand() < 0.05
        ? undefined
        : parents[Math.floor(rand() * parents.length)];
    const depth = parent ? parent.depth + 1 : 0;
    const res = await page.request.post(
      `/api/organizations/${orgId}/research-nodes`,
      {
        data: {
          kind: kinds[depth],
          title: nodeTitle(i),
          parentNodeId: parent?.id,
        },
      }
    );
    expect(res.status()).toBe(201);
    nodes.push({ id: ((await res.json()) as { id: string }).id, depth });
  }
  return nodes;
}

async function seedLinks(
  page: Page,
  orgId: string,
  nodes: { id: string }[],
  count: number,
  seed: number
) {
  const rand = random(seed);
  const pick = () => nodes[Math.floor(rand() * nodes.length)]!.id;
  for (let i = 0; i < count; i++) {
    const source = pick();
    let target = pick();
    while (target === source) target = pick();
    const res = await page.request.post(
      `/api/organizations/${orgId}/research-links`,
      {
        data: {
          sourceNodeId: source,
          targetNodeId: target,
          kind: linkKinds[i % linkKinds.length],
        },
      }
    );
    expect(res.status()).toBe(201);
  }
}

type Row = {
  nodes: number;
  links: number;
  viewport: string;
  openMs: number;
  panFps: number;
  zoomFps: number;
  dragFps: number;
  selectMs: number;
  reselectMs: number;
  findMs: number;
  editMs: number;
};

async function fps(page: Page, fn: () => Promise<void>) {
  await page.evaluate(() => {
    const w = window as typeof window & { frames_: number; stop_: boolean };
    w.frames_ = 0;
    w.stop_ = false;
    const tick = () => {
      w.frames_++;
      if (!w.stop_) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const t0 = Date.now();
  await fn();
  const frames = await page.evaluate(() => {
    const w = window as typeof window & { frames_: number; stop_: boolean };
    w.stop_ = true;
    return w.frames_;
  });
  return Math.round((frames * 1000) / (Date.now() - t0));
}

const cardsInView = (page: Page) =>
  page.evaluate(() => {
    const c = document
      .querySelector('[data-testid="map-canvas"]')!
      .getBoundingClientRect();
    return [
      ...document.querySelectorAll<HTMLElement>('[data-testid="map-node"]'),
    ]
      .map((e) => ({ id: e.dataset.nodeId!, r: e.getBoundingClientRect() }))
      .filter(
        ({ r }) =>
          r.top > c.top + 4 &&
          r.bottom < c.bottom - 4 &&
          r.left > c.left + 4 &&
          r.right < c.right - 4
      )
      .map(({ id, r }) => ({
        id,
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
      }));
  });

/** 다음 측정이 앞 동작의 화면 이동·배치·패널 효과와 겹치지 않게 한다. */
async function settled(page: Page) {
  let last = "";
  await expect
    .poll(
      async () => {
        const now = await page.evaluate(() =>
          JSON.stringify([
            document
              .querySelector(".react-flow__viewport")
              ?.getAttribute("style"),
            [
              ...document.querySelectorAll<HTMLElement>(
                '[data-testid="map-node"]'
              ),
            ].map((e) => {
              const r = e.getBoundingClientRect();
              return [r.x, r.y, r.width, r.height];
            }),
          ])
        );
        const same = now === last;
        last = now;
        return same;
      },
      { intervals: [100] }
    )
    .toBe(true);
}

async function cards(page: Page, n: number) {
  let found = await cardsInView(page);
  if (found.length < n) {
    await page.locator(".react-flow__controls-fitview").click();
    await settled(page);
    found = await cardsInView(page);
  }
  if (found.length < n) throw new Error(`화면 안 카드가 ${n}개보다 적다`);
  return found;
}

/** 클릭부터 그 노드의 패널이 그려진 다음 프레임까지. 화면 안에서 프레임마다 보고, 끝없이 돌지 않게 설정의 상한 안에서 기다린다. */
async function selectMs(page: Page, id: string) {
  const measuring = await page.evaluateHandle(
    (): { clickedAt?: number; shown?: true } => ({})
  );
  const took = await page.waitForFunction(
    ({ id, measuring }) => {
      if (measuring.clickedAt === undefined) {
        measuring.clickedAt = performance.now();
        document
          .querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!
          .click();
        return undefined;
      }
      if (measuring.shown) return performance.now() - measuring.clickedAt;
      if (
        document.querySelector(
          `[data-testid="node-detail"][data-node-id="${id}"]`
        )
      )
        measuring.shown = true;
      return undefined;
    },
    { id, measuring },
    { polling: "raf" }
  );
  return Math.round((await took.jsonValue())!);
}

async function measure(
  page: Page,
  orgId: string,
  target: { id: string },
  farTitle: string
): Promise<Omit<Row, "nodes" | "links" | "viewport">> {
  const opened = Date.now();
  await page.goto(`/orgs/${orgId}/map`, { waitUntil: "commit" });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="map-node"]'),
    null,
    { polling: "raf" }
  );
  const openMs = Date.now() - opened;
  await settled(page);

  const canvas = (await page.getByTestId("map-canvas").boundingBox())!;
  const start = await page.evaluate((box) => {
    for (let y = box.y + 20; y < box.y + box.height - 60; y += 15)
      for (let x = box.x + 60; x < box.x + box.width - 20; x += 15)
        if (
          document
            .elementFromPoint(x, y)
            ?.classList.contains("react-flow__pane")
        )
          return { x, y };
    return null;
  }, canvas);
  if (!start) throw new Error("빈 pane을 찾지 못했다");
  const panFps = await fps(page, async () => {
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let i = 1; i <= 60; i++)
      await page.mouse.move(
        start.x + Math.sin((i / 60) * Math.PI * 2) * 120,
        start.y + i
      );
    await page.mouse.up();
  });

  const zoomFps = await fps(page, async () => {
    await page.mouse.move(
      canvas.x + canvas.width / 2,
      canvas.y + canvas.height / 2
    );
    for (let i = 0; i < 30; i++) await page.mouse.wheel(0, i < 15 ? -60 : 60);
  });
  await settled(page);

  // 보기 상태의 노드 끌기는 하위 노드도 함께 옮긴다.
  const [grab] = await cards(page, 1);
  const dragFps = await fps(page, async () => {
    await page.mouse.move(grab!.x, grab!.y);
    await page.mouse.down();
    for (let i = 1; i <= 60; i++)
      await page.mouse.move(grab!.x + i * 2, grab!.y + Math.sin(i / 10) * 40);
    await page.mouse.up();
  });
  await page.getByRole("button", { name: /자동 정렬로 되돌리기/ }).click();
  await settled(page);

  const [first] = await cards(page, 1);
  const select = await selectMs(page, first!.id);
  await settled(page);
  const second = (await cards(page, 2)).find((c) => c.id !== first!.id)!;
  const reselect = await selectMs(page, second.id);

  const panel = page.getByRole("complementary", { name: "노드 상세" });
  await panel.getByRole("button", { name: "보조 연결" }).click();
  const findStart = Date.now();
  await panel.getByLabel("연결할 노드 검색").fill(farTitle);
  await expect(panel.getByRole("option", { name: farTitle })).toBeVisible();
  const findMs = Date.now() - findStart;

  // 보이는 노드만 그리는 지도도 같은 순서로 잴 수 있게 먼저 그 노드로 이동한다.
  await page.goto(`/orgs/${orgId}/map?node=${target.id}`);
  await panel.getByRole("button", { name: "지도에서 이 노드로 이동" }).click();
  const title = `편집 ${Date.now()}`;
  await panel.getByLabel("제목", { exact: true }).fill(title);
  const editStart = Date.now();
  await panel.getByRole("button", { name: "제목 저장" }).click();
  await expect(
    page.locator(`[data-testid="map-node"][data-node-id="${target.id}"]`)
  ).toContainText(title);
  const editMs = Date.now() - editStart;
  return {
    openMs,
    panFps,
    zoomFps,
    dragFps,
    selectMs: select,
    reselectMs: reselect,
    findMs,
    editMs,
  };
}

for (const size of sizes)
  for (const ratio of linkRatios)
    for (const viewport of viewports) {
      const width = `${viewport.width}px`;
      test(`research map performance: ${size} nodes, link ratio ${ratio}, ${width}`, async ({
        page,
        owner,
      }, info) => {
        const orgId = await researchingOrganization(
          owner,
          page,
          `성능 ${size}노드 ${ratio} ${width}`
        );
        const nodes = await seedNodes(page, orgId, size);
        const links = Math.round(size * ratio);
        await seedLinks(page, orgId, nodes, links, size + links);
        await page.setViewportSize(viewport);
        const row: Row = {
          nodes: size,
          links,
          viewport: width,
          ...(await measure(page, orgId, nodes[0]!, nodeTitle(size - 1))),
        };
        console.log(JSON.stringify(row));
        await info.attach("research-map-perf.json", {
          body: JSON.stringify(row, null, 2),
          contentType: "application/json",
        });
      });
    }
