import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import { expect, type Page } from "@playwright/test";
import {
  settledGroups,
  type AllShown,
  type Box,
} from "../e2e/support/layout.ts";
import {
  approved,
  createdOrganization,
  firstApprovalId,
} from "../e2e/support/organization.ts";
import { test } from "../e2e/support/owner.ts";
import { answered } from "../e2e/support/replies.ts";
import { researchLinkSchema, researchNodeSchema } from "@babojubot/contracts";
import type { TieredOwner } from "@babojubot/process/test-cleanup";

// 연구 지도 성능 측정. 손으로 `pnpm --filter @babojubot/web run bench`로 돌린다. 화면은 프로덕션 빌드(vite preview)이고 값은 헤드리스
// Chromium 소프트웨어 렌더링이라 실제 GPU 프레임이 아니며, 변경 전후·조합끼리 비교하는 용도다. 조합마다 새 조직과 새 화면에서
// 재므로 `openMs`는 늘 그 지도를 처음 여는 값이다.

class MapPerfSizesRefused extends Error {
  override readonly name = "MapPerfSizesRefused";
  readonly code = "NOT_A_NODE_COUNT";
  readonly given: string;
  constructor(given: string) {
    super(`MAP_PERF_SIZES는 2 이상의 정수를 쉼표로 잇는다: ${given}`);
    this.given = given;
  }
}

/** 재는 노드 수(`MAP_PERF_SIZES=50,200`). 승인 때 Lead가 만드는 노드는 세지 않은 수다. */
const sizes = (process.env.MAP_PERF_SIZES ?? "50,200,500")
  .split(",")
  .map((given) => {
    const size = Number(given);
    // 서로 다른 두 노드를 잇는 링크를 만들므로 둘은 있어야 한다.
    if (!Number.isInteger(size) || size < 2)
      throw new MapPerfSizesRefused(given);
    return size;
  });
/** 승인 때 Lead가 만드는 노드의 수. */
const approvedNodes = 2;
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
  const org = await createdOrganization(owner, page.request, { name });
  const approvalId = await firstApprovalId(owner, page.request, org.id);
  await approved(page.request, org.id, approvalId);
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
    const { id } = await answered(
      page.request.post(`/api/organizations/${orgId}/research-nodes`, {
        data: {
          kind: kinds[depth],
          title: nodeTitle(i),
          parentNodeId: parent?.id,
        },
      }),
      201,
      researchNodeSchema
    );
    nodes.push({ id, depth });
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
  const pick = () =>
    present(nodes[Math.floor(rand() * nodes.length)], "a node to link").id;
  for (let i = 0; i < count; i++) {
    const source = pick();
    let target = pick();
    while (target === source) target = pick();
    await answered(
      page.request.post(`/api/organizations/${orgId}/research-links`, {
        data: {
          sourceNodeId: source,
          targetNodeId: target,
          kind: linkKinds[i % linkKinds.length],
        },
      }),
      201,
      researchLinkSchema
    );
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
  const counting = await page.evaluateHandle(() => {
    const counted = { frames: 0, stopped: false };
    const tick = () => {
      counted.frames++;
      if (!counted.stopped) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return counted;
  });
  const t0 = Date.now();
  await fn();
  const frames = await counting.evaluate((counted) => {
    counted.stopped = true;
    return counted.frames;
  });
  return Math.round((frames * 1000) / (Date.now() - t0));
}

const nodeCards = (page: Page) => page.getByTestId("map-node");
const mapCanvas = (page: Page) => page.getByTestId("map-canvas");

const middle = ({ x, y, width, height }: Box) => ({
  x: x + width / 2,
  y: y + height / 2,
});
const inside = (canvas: Box) => (card: Box) =>
  card.y > canvas.y + 4 &&
  card.y + card.height < canvas.y + canvas.height - 4 &&
  card.x > canvas.x + 4 &&
  card.x + card.width < canvas.x + canvas.width - 4;
/** 카드를 모두 감싸는 상자. */
function around(cards: Box[]): Box {
  const x = Math.min(...cards.map((c) => c.x));
  const y = Math.min(...cards.map((c) => c.y));
  return {
    x,
    y,
    width: Math.max(...cards.map((c) => c.x + c.width)) - x,
    height: Math.max(...cards.map((c) => c.y + c.height)) - y,
  };
}

/** 한눈에 맞춘 뒤의 관계. 노드가 많으면 배율의 하한에 걸려 카드가 canvas 밖으로 넘치므로, 카드 전체의 가운데로 확인한다. */
function centred(canvas: Box, cards: Box[]) {
  const [a, b] = [middle(canvas), middle(around(cards))];
  return Math.abs(a.x - b.x) < 4 && Math.abs(a.y - b.y) < 4;
}

/** 지도의 카드 상자를 앞 동작의 결과가 그려진 뒤에 잰다. */
async function mapBoxes(
  page: Page,
  shown: AllShown,
  holds: (canvas: Box, cards: Box[]) => boolean
) {
  const [canvases, cards] = await settledGroups({
    shown,
    of: [mapCanvas(page), nodeCards(page)],
    holds: ([[canvas], found]) => canvas !== undefined && holds(canvas, found),
  });
  return { canvas: present(canvases[0], "the map canvas"), cards };
}

/** canvas 안에 있는 카드. `n`개보다 적으면 한눈에 맞춘다. */
async function cardsInView(page: Page, shown: AllShown, n: number) {
  let { canvas, cards } = await mapBoxes(page, shown, () => true);
  if (cards.filter(inside(canvas)).length < n) {
    await page.locator(".react-flow__controls-fitview").click();
    ({ canvas, cards } = await mapBoxes(page, shown, centred));
  }
  const found = cards.flatMap((card, at) =>
    inside(canvas)(card) ? [{ at, ...middle(card) }] : []
  );
  if (found.length < n)
    throw new TestEvidenceFailure({
      code: "WRONG_COUNT",
      what: "the cards in view, at least",
      expected: n,
      actual: found.length,
    });
  return { cards, found };
}

const idOf = async (page: Page, card: { at: number }) =>
  present(
    await nodeCards(page).nth(card.at).getAttribute("data-node-id"),
    "the ID of the card"
  );

/** 첫 카드에서 잰 다른 카드들의 자리가 같다. 화면을 옮겨도 그대로다. */
const sameShape = (a: Box[], b: Box[]) =>
  a.length === b.length &&
  a.every((card, i) => {
    const [from, other, to] = [a[0], b[i], b[0]];
    return (
      from !== undefined &&
      other !== undefined &&
      to !== undefined &&
      Math.abs(card.x - from.x - (other.x - to.x)) < 1 &&
      Math.abs(card.y - from.y - (other.y - to.y)) < 1
    );
  });

/** 누를 카드를 찾기 시작한 때부터 그 노드의 패널이 그려진 다음 프레임까지. 화면 안에서 프레임마다 보고, 끝없이 돌지 않게 설정의 상한 안에서 기다린다. 카드가 없으면 바로 끝낸다. */
async function selectMs(page: Page, id: string) {
  const measuring = await page.evaluateHandle(
    (): { clickedAt?: number; shown?: true } => ({})
  );
  const ended = await page.waitForFunction(
    ({ nodeId, seen }): { tookMs: number | null } | undefined => {
      if (seen.clickedAt === undefined) {
        const startedAt = performance.now();
        const card = document.querySelector(
          `.react-flow__node[data-id="${nodeId}"]`
        );
        if (!(card instanceof HTMLElement)) return { tookMs: null };
        seen.clickedAt = startedAt;
        card.click();
        return undefined;
      }
      if (seen.shown) return { tookMs: performance.now() - seen.clickedAt };
      if (
        document.querySelector(
          `[data-testid="node-detail"][data-node-id="${nodeId}"]`
        )
      )
        seen.shown = true;
      return undefined;
    },
    { nodeId: id, seen: measuring },
    { polling: "raf" }
  );
  return Math.round(
    present(
      (await ended.jsonValue())?.tookMs,
      `the card of node ${id} on the map`
    )
  );
}

async function measure(
  page: Page,
  orgId: string,
  {
    target,
    farTitle,
    total,
  }: {
    target: { id: string };
    farTitle: string;
    total: number;
  }
): Promise<Omit<Row, "nodes" | "links" | "viewport">> {
  const opened = Date.now();
  await page.goto(`/orgs/${orgId}/map`, { waitUntil: "commit" });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="map-node"]'),
    null,
    { polling: "raf" }
  );
  const openMs = Date.now() - opened;
  const drawn = [{ at: nodeCards(page), count: total }] as const;
  // 카드를 그린 다음 frame에 한눈에 맞춘다.
  const { canvas } = await mapBoxes(page, drawn, centred);
  const empty = await page.evaluate((box) => {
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
  const start = present(empty, "an empty spot of the map");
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

  const turned = await page.evaluateHandle(() => {
    const wheel = { travelled: 0 };
    addEventListener(
      "wheel",
      ({ deltaY }) => (wheel.travelled += Math.abs(deltaY)),
      { capture: true, passive: true }
    );
    return wheel;
  });
  const zoomFps = await fps(page, async () => {
    await page.mouse.move(
      canvas.x + canvas.width / 2,
      canvas.y + canvas.height / 2
    );
    for (let i = 0; i < 30; i++) await page.mouse.wheel(0, i < 15 ? -60 : 60);
  });
  await page.waitForFunction((wheel) => wheel.travelled >= 30 * 60, turned);

  // 보기 상태의 노드 끌기는 하위 노드도 함께 옮긴다.
  const { cards: laidOut, found: draggable } = await cardsInView(
    page,
    drawn,
    1
  );
  const grab = present(draggable[0], "a card in view to drag");
  const dragFps = await fps(page, async () => {
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    for (let i = 1; i <= 60; i++)
      await page.mouse.move(grab.x + i * 2, grab.y + Math.sin(i / 10) * 40);
    await page.mouse.up();
  });
  await page.getByRole("button", { name: /자동 정렬로 되돌리기/ }).click();
  await mapBoxes(page, drawn, (_, cards) => sameShape(cards, laidOut));

  const first = present(
    (await cardsInView(page, drawn, 1)).found[0],
    "a card in view to choose"
  );
  const firstId = await idOf(page, first);
  const select = await selectMs(page, firstId);
  const panel = page.getByRole("complementary", { name: "노드 상세" });
  const chosen = [
    {
      at: panel.locator(
        `[data-testid="node-detail"][data-node-id="${firstId}"]`
      ),
      count: 1,
    },
  ] as const;
  const second = present(
    (await cardsInView(page, chosen, 2)).found.find(
      ({ at }) => at !== first.at
    ),
    "another card in view to choose"
  );
  const reselect = await selectMs(page, await idOf(page, second));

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
          ...(await measure(page, orgId, {
            target: present(nodes[0], "the first node"),
            farTitle: nodeTitle(size - 1),
            total: size + approvedNodes,
          })),
        };
        console.log(JSON.stringify(row));
        await info.attach("research-map-perf.json", {
          body: JSON.stringify(row, null, 2),
          contentType: "application/json",
        });
      });
    }
