import { expect, type Locator, type Page, type Route } from "@playwright/test";
import { openWithLiveEvents } from "./support/live-events.ts";
import { createSettledOrganization, leadRun } from "./support/organization.ts";
import { routeWork } from "./support/route-work.ts";
import {
  neverAborted,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import { test } from "./support/owner.ts";

type Org = { id: string; api: (path: string) => string };

async function newOrganization(page: Page, name: string): Promise<Org> {
  const { id } = await createSettledOrganization(page, name);
  return { id, api: (path) => `/api/organizations/${id}${path}` };
}

async function get<T>(page: Page, path: string) {
  const res = await page.request.get(path);
  expect(res.ok(), path).toBe(true);
  return (await res.json()) as T;
}

async function post(page: Page, path: string, data: object = {}) {
  const res = await page.request.post(path, { data });
  expect(res.ok(), path).toBe(true);
}

/**
 * 안내가 없다는 단언과 이유가 보인다는 단언이 같은 칸을 찾게 한다.
 * 칸을 찾는 법이 어긋나면 이 칸에 이유가 보임을 단언하는 중단 조직 시험이 실패한다.
 */
const noticeOf = (decision: Locator) => decision.getByRole("note");

const stage = (page: Page, org: Org) =>
  get<{ stage: string }>(page, org.api("")).then((o) => o.stage);

/** 방금 생긴 요청·제출이 보인 뒤에 부른다. */
const runsSettled = (page: Page, org: Org) =>
  expect
    .poll(async () => {
      const list = await get<{ status: string }[]>(page, org.api("/runs"));
      return list.length > 0 && list.every((r) => r.status === "completed");
    }, leadRun)
    .toBe(true);

async function pendingApprovals(page: Page, org: Org, kind: string) {
  const list = await get<{ id: string; kind: string; status: string }[]>(
    page,
    org.api("/approvals")
  );
  return list.filter((a) => a.kind === kind && a.status === "pending");
}

/** 승인으로 생긴 팀이 첫 작업 두 개를 끝낼 때까지 기다린다. */
async function approveInitial(page: Page, org: Org) {
  const [initial] = await pendingApprovals(page, org, "initial_research");
  expect(initial).toBeDefined();
  await post(page, org.api(`/approvals/${initial!.id}/decision`), {
    decision: "approve",
  });
  await expect
    .poll(async () => {
      const tasks = await get<{ status: string }[]>(page, org.api("/tasks"));
      return tasks.filter((t) => t.status === "completed").length;
    }, leadRun)
    .toBe(2);
}

async function requestResult(page: Page, org: Org) {
  const pending = async () =>
    (
      await get<{ id: string; status: string }[]>(page, org.api("/results"))
    ).find((s) => s.status === "pending")?.id;
  await post(page, org.api("/messages"), { body: "결과 제출 부탁해요" });
  await expect.poll(pending, leadRun).toBeTruthy();
  await runsSettled(page, org);
  return (await pending())!;
}

/**
 * 결정 POST는 서버까지 보내 저장하게 하고 응답만 붙잡아, 그사이 서버의 Event가 응답보다 먼저 화면에 닿게 한다.
 * `deliver`는 응답을 놓아주고 화면이 그 응답을 받을 때까지 기다린다. 응답은 놓아주기 전에는 끝나지 않으므로 그 대기는 놓아줄 때 건다.
 */
async function holdDecisionReply(owner: ResourceOwner, page: Page) {
  const released = owner.gate();
  const reached = owner.signal();
  const url = /\/decision$/;
  const handler = async (route: Route) => {
    const response = await route.fetch();
    reached.fire();
    await released.wait(neverAborted);
    await route.fulfill({ response });
  };
  const routed = owner.acquire(
    () => ({ url }),
    async (_routed, deadline) => {
      released.open();
      await deadline.within(
        page.unroute(url, handler),
        "taking the held decision route off"
      );
    },
    "the held decision route"
  );
  await page.route(url, handler);
  return {
    sent: () =>
      reached.arrived(leadRun.timeout, "the decision reply was not held"),
    release: () => released.open(),
    deliver: async () => {
      const delivered = page.waitForEvent("requestfinished", {
        predicate: (request) => url.test(request.url()),
        timeout: 60_000,
      });
      released.open();
      await delivered;
    },
    dispose: () => owner.end(routed),
  };
}

test("an approval decided here focuses its record even when the Event lands before the reply, while another screen keeps its focus", async ({
  page,
  owner,
  context,
}) => {
  const org = await newOrganization(page, "결정 표시 승인 E2E 조직");
  const [approval] = await pendingApprovals(page, org, "initial_research");
  expect(approval).toBeDefined();
  await post(page, org.api("/pause"));
  const pausedNotice = "조직이 일시정지 중입니다 · 결정하면 재개";

  const other = await context.newPage();
  await openWithLiveEvents(other, `/inbox/${org.id}/approval/${approval!.id}`);
  const otherDecision = other.getByRole("region", { name: "결정" });
  await expect(otherDecision).toContainText(pausedNotice);
  const kept = other.getByRole("link", { name: /원래 화면에서 자세히 보기/ });
  await kept.focus();
  await expect(kept).toBeFocused();

  const path = `/orgs/${org.id}/approvals/${approval!.id}`;
  await openWithLiveEvents(page, path);
  const decision = page.getByRole("region", { name: "결정" });
  await expect(decision).toContainText(pausedNotice);
  const held = await holdDecisionReply(owner, page);
  await decision.getByRole("button", { name: "승인" }).click();
  await held.sent();
  await expect(decision).toContainText("승인됨");
  await expect(decision).not.toBeFocused();
  await expect(otherDecision).toContainText("승인됨");
  await expect(kept).toBeFocused();

  held.release();
  await expect(decision).toBeFocused();
  await expect(page).toHaveURL(path);
  await expect(kept).toBeFocused();
  await expect(otherDecision).not.toBeFocused();
  await held.dispose();
  expect(await stage(page, org)).toBe("researching");
});

test("a stopped organization refuses initial approval decisions but still takes worker requests, which leave a paused organization paused and whose late reply leaves the next item alone", async ({
  page,
  owner,
}) => {
  test.setTimeout(180_000);
  const closedNotice = "중단된 조직이라 결정할 수 없습니다.";

  const stopped = await newOrganization(page, "결정 표시 중단 E2E 조직");
  const [initial] = await pendingApprovals(page, stopped, "initial_research");
  await post(page, stopped.api("/stop"));
  for (const path of [
    `/orgs/${stopped.id}/approvals/${initial!.id}`,
    `/inbox/${stopped.id}/approval/${initial!.id}`,
  ]) {
    await page.goto(path);
    const decision = page.getByRole("region", { name: "결정" });
    await expect(noticeOf(decision)).toHaveText(closedNotice);
    await decision.getByLabel(/결정 사유/).fill("사유가 있어도 막힌다");
    for (const name of ["승인", "수정 요청", "반려"])
      await expect(decision.getByRole("button", { name })).toBeDisabled();
  }

  const org = await newOrganization(page, "결정 표시 작업자 E2E 조직");
  await approveInitial(page, org);
  expect(
    (
      await page.request.put(org.api("/approval-policy"), {
        data: { addWorker: true },
      })
    ).ok()
  ).toBe(true);
  for (const count of [1, 2]) {
    await post(page, org.api("/messages"), { body: "작업자 추가: researcher" });
    await expect
      .poll(
        async () => (await pendingApprovals(page, org, "add_worker")).length,
        leadRun
      )
      .toBe(count);
    await runsSettled(page, org);
  }
  const [first, second] = await pendingApprovals(page, org, "add_worker");

  // 작업자 추가 결정은 조직을 재개하지 않으므로 재개한다는 말 없이 일시정지만 알린다.
  await post(page, org.api("/pause"));
  await openWithLiveEvents(page, `/inbox/${org.id}/approval/${first!.id}`);
  const decision = page.getByRole("region", { name: "결정" });
  await expect(
    decision.getByText("조직이 일시정지 중입니다", { exact: true })
  ).toBeVisible();

  const held = await holdDecisionReply(owner, page);
  await decision.getByRole("button", { name: "승인" }).click();
  await held.sent();
  await page.getByRole("button", { name: "Inbox 열기" }).click();
  await page
    .getByRole("complementary", { name: "Inbox" })
    .locator(`a[href="/inbox/${org.id}/approval/${second!.id}"]`)
    .click();
  await expect(page).toHaveURL(`/inbox/${org.id}/approval/${second!.id}`);
  const note = decision.getByLabel(/결정 사유/);
  await expect(note).toHaveValue("");
  await note.fill("다음 요청의 사유");
  await expect(note).toBeFocused();
  await held.deliver();
  await expect(note).toBeFocused();
  await expect(note).toHaveValue("다음 요청의 사유");
  await expect(decision.getByRole("button", { name: "반려" })).toBeEnabled();
  await held.dispose();
  expect(
    (await get<{ status: string }>(page, org.api(`/approvals/${first!.id}`)))
      .status
  ).toBe("approved");
  expect(await stage(page, org)).toBe("paused");

  await post(page, org.api("/stop"));
  await page.goto(`/orgs/${org.id}/approvals/${second!.id}`);
  const reject = decision.getByRole("button", { name: "반려" });
  await expect(reject).toBeVisible();
  await expect(noticeOf(decision)).toHaveCount(0);
  await decision.getByLabel(/결정 사유/).fill("중단해서 필요 없습니다");
  await reject.click();
  await expect(decision).toContainText("반려됨");
  await expect(decision).toBeFocused();
});

test("result decisions say what they do to a paused organization, focus the record only for this screen's success, and leave focus alone after another screen or a 409", async ({
  page,
  owner,
  context,
}) => {
  test.setTimeout(180_000);
  const org = await newOrganization(page, "결정 표시 결과 E2E 조직");
  await approveInitial(page, org);
  const first = await requestResult(page, org);
  await post(page, org.api("/pause"));
  const pausedNotice =
    "조직이 일시정지 중입니다 · 수정 요청하면 재개 · 최종 완료하면 연구 종료";

  const other = await context.newPage();
  await openWithLiveEvents(
    other,
    `/inbox/${org.id}/result_submission/${first}`
  );
  const otherDecision = other.getByRole("region", { name: "결정" });
  await expect(otherDecision).toContainText(pausedNotice);
  const kept = other.getByRole("link", { name: /원래 화면에서 자세히 보기/ });
  await kept.focus();

  const path = `/orgs/${org.id}/results/${first}`;
  await openWithLiveEvents(page, path);
  const decision = page.getByRole("region", { name: "결정" });
  await expect(decision).toContainText(pausedNotice);
  await decision.getByLabel(/의견/).fill("한계도 적어 주세요");
  const held = await holdDecisionReply(owner, page);
  await decision.getByRole("button", { name: "수정 요청" }).click();
  await held.sent();
  await expect(decision).toContainText("수정 요청됨");
  await expect(decision).not.toBeFocused();
  await expect(otherDecision).toContainText("수정 요청됨");
  await expect(kept).toBeFocused();
  held.release();
  await expect(decision).toBeFocused();
  await expect(page).toHaveURL(path);
  await expect(kept).toBeFocused();
  await held.dispose();
  // 일시정지 중의 수정 요청은 조직을 재개한다(Lead가 다시 제출하면 결과 검토로 넘어간다).
  await expect.poll(() => stage(page, org)).not.toBe("paused");

  const pendingSecond = async () =>
    (
      await get<{ id: string; status: string }[]>(page, org.api("/results"))
    ).find((s) => s.status === "pending")?.id;
  await expect.poll(pendingSecond, leadRun).toBeTruthy();
  const second = (await pendingSecond())!;
  await runsSettled(page, org);
  await post(page, org.api("/pause"));

  await openWithLiveEvents(other, `/orgs/${org.id}/results/${second}`);
  const evidence = other
    .getByRole("region", { name: /근거 산출물/ })
    .getByRole("link")
    .first();
  await evidence.focus();
  await expect(evidence).toBeFocused();

  // 처리기가 서버에 잇지 않는 WebSocket이라 이 오래된 화면은 Event를 받지 않는다.
  const stale = await context.newPage();
  await stale.routeWebSocket(/\/api\/events/, () => {});
  await stale.goto(`/inbox/${org.id}/result_submission/${second}`);
  const staleDecision = stale.getByRole("region", { name: "결정" });
  await expect(staleDecision).toContainText(pausedNotice);

  await post(page, org.api(`/results/${second}/decision`), {
    decision: "complete",
  });
  await expect(otherDecision).toContainText("연구를 최종 완료했습니다");
  await expect(evidence).toBeFocused();

  const staleHeld = await holdDecisionReply(owner, stale);
  await staleDecision.getByLabel(/의견/).fill("늦게 보낸 수정 요청");
  await staleDecision.getByRole("button", { name: "수정 요청" }).click();
  await staleHeld.sent();
  const staleKept = stale.getByRole("link", {
    name: /원래 화면에서 자세히 보기/,
  });
  await staleKept.focus();
  await expect(staleKept).toBeFocused();
  await staleHeld.deliver();
  await expect(staleDecision).toContainText("연구를 최종 완료했습니다");
  await expect(staleDecision.getByRole("button")).toHaveCount(0);
  await expect(staleDecision).not.toContainText("늦게 보낸 수정 요청");
  await expect(staleKept).toBeFocused();
  await staleHeld.dispose();
  expect(await stage(page, org)).toBe("completed");
});

test("switching between result submissions on the Inbox and detail screens leaves each one's note, completion confirm and decided-here focus behind", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const [org, otherOrg] = await Promise.all([
    newOrganization(page, "결정 표시 전환 E2E 조직"),
    newOrganization(page, "결정 표시 전환 E2E 다른 조직"),
  ]);
  const submitResult = async (o: Org) => {
    await approveInitial(page, o);
    return requestResult(page, o);
  };
  const [first, other] = await Promise.all([
    submitResult(org),
    submitResult(otherOrg),
  ]);

  await post(page, org.api(`/results/${first}/decision`), {
    decision: "request_changes",
    note: "근거를 보완해 주세요",
  });
  const resubmittedAfter = async (previous: string) => {
    const find = async () =>
      (
        await get<
          { id: string; status: string; previousSubmissionId: string | null }[]
        >(page, org.api("/results"))
      ).find(
        (s) => s.status === "pending" && s.previousSubmissionId === previous
      )?.id;
    await expect.poll(find, leadRun).toBeTruthy();
    await runsSettled(page, org);
    return (await find())!;
  };
  const second = await resubmittedAfter(first);

  const decision = page.getByRole("region", { name: "결정" });
  const note = decision.getByLabel(/의견/);
  const confirm = decision.getByRole("group", { name: /최종 완료할까요/ });

  await page.goto(`/orgs/${org.id}/results/${second}`);
  const title = page.getByRole("heading", { level: 1, name: "결과 제출" });
  await note.fill("다시 낸 제출의 의견");
  await decision.getByRole("button", { name: "최종 완료" }).click();
  await expect(confirm).toBeVisible();
  await page.getByRole("link", { name: "직전 제출 보기" }).click();
  await expect(page).toHaveURL(`/orgs/${org.id}/results/${first}`);
  await expect(decision).toContainText("근거를 보완해 주세요");
  await expect(title).toBeFocused();

  await page.getByRole("link", { name: "다시 제출된 결과 보기" }).click();
  await expect(page).toHaveURL(`/orgs/${org.id}/results/${second}`);
  await expect(note).toHaveValue("");
  await expect(confirm).toHaveCount(0);

  await note.fill("한 번 더 보완해 주세요");
  await decision.getByRole("button", { name: "수정 요청" }).click();
  await expect(decision).toContainText("수정 요청됨");
  await expect(decision).toBeFocused();
  await page.getByRole("link", { name: "직전 제출 보기" }).click();
  await expect(page).toHaveURL(`/orgs/${org.id}/results/${first}`);
  await expect(decision).toContainText("근거를 보완해 주세요");
  await expect(title).toBeFocused();

  const third = await resubmittedAfter(second);

  // Inbox: 다른 조직의 제출을 먼저 열어 두어, 돌아올 때 불러오는 동안 화면이 비지 않고 같은 자리에서 바뀐다.
  await openWithLiveEvents(
    page,
    `/inbox/${otherOrg.id}/result_submission/${other}`
  );
  await expect(note).toBeVisible();
  await page.getByRole("button", { name: "Inbox 열기" }).click();
  const inbox = page.getByRole("complementary", { name: "Inbox" });
  await inbox.getByRole("button", { name: "전체 조직" }).click();
  const pick = async (o: Org, id: string) => {
    const href = `/inbox/${o.id}/result_submission/${id}`;
    await inbox.locator(`a[href="${href}"]`).click();
    await expect(page).toHaveURL(href);
  };
  await pick(org, third);
  await note.fill("세 번째 제출의 의견");
  await decision.getByRole("button", { name: "최종 완료" }).click();
  await expect(confirm).toBeVisible();

  await pick(otherOrg, other);
  await expect(note).toHaveValue("");
  await expect(confirm).toHaveCount(0);

  await note.fill("다른 조직 제출의 의견");
  await decision.getByRole("button", { name: "수정 요청" }).click();
  await expect(decision).toContainText("수정 요청됨");
  await expect(decision).toBeFocused();
  await pick(org, third);
  await expect(note).toHaveValue("");
  const complete = decision.getByRole("button", { name: "최종 완료" });
  await complete.focus();
  await expect(complete).toBeFocused();
  await post(page, org.api(`/results/${third}/decision`), {
    decision: "complete",
  });
  await expect(decision).toContainText("연구를 최종 완료했습니다");
  await expect(decision).not.toBeFocused();
  expect(
    await page.evaluate(() => document.activeElement === document.body)
  ).toBe(true);
});

test("a result submitted to an organization that is then stopped cannot be decided on the detail or Inbox screens", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const org = await newOrganization(page, "결정 표시 결과 중단 E2E 조직");
  await approveInitial(page, org);
  const submission = await requestResult(page, org);
  await post(page, org.api("/stop"));
  for (const path of [
    `/orgs/${org.id}/results/${submission}`,
    `/inbox/${org.id}/result_submission/${submission}`,
  ]) {
    await page.goto(path);
    const decision = page.getByRole("region", { name: "결정" });
    await expect(noticeOf(decision)).toHaveText(
      "중단된 조직이라 결정할 수 없습니다."
    );
    await decision.getByLabel(/의견/).fill("의견이 있어도 막힌다");
    for (const name of ["수정 요청", "최종 완료"])
      await expect(decision.getByRole("button", { name })).toBeDisabled();
  }
});

test("a completed organization locks the decisions that change its stage, like the server, without a notice", async ({
  page,
  owner,
}) => {
  test.setTimeout(240_000);
  // 실제 흐름에서는 결정 대기와 최종 완료가 함께 오지 않아, 화면의 조직 조회 응답에서 단계만 `completed`로 바꿔 화면의 판정을 본다.
  // 시험의 API 요청(`page.request`)은 `page.route`가 가로채지 않으므로 조직은 실제로 진행한다.
  const org = await newOrganization(page, "결정 표시 완료 E2E 조직");
  const [initial] = await pendingApprovals(page, org, "initial_research");
  const routes = routeWork(
    owner,
    page,
    "the completed organization",
    leadRun.timeout
  );
  await page.route(
    new RegExp(`/api/organizations/${org.id}$`),
    routes.handler(async (route) => {
      const response = await route.fetch();
      const detail = (await response.json()) as object;
      await route.fulfill({
        response,
        json: { ...detail, stage: "completed", pausedFrom: null },
      });
    })
  );
  const lockedWithoutNotice = async (
    paths: string[],
    note: RegExp,
    buttons: string[]
  ) => {
    for (const path of paths) {
      await page.goto(path);
      const decision = page.getByRole("region", { name: "결정" });
      await decision.getByLabel(note).fill("적어도 막힌다");
      for (const name of buttons)
        await expect(decision.getByRole("button", { name })).toBeDisabled();
      await expect(noticeOf(decision)).toHaveCount(0);
    }
  };
  await lockedWithoutNotice(
    [
      `/orgs/${org.id}/approvals/${initial!.id}`,
      `/inbox/${org.id}/approval/${initial!.id}`,
    ],
    /결정 사유/,
    ["승인", "수정 요청", "반려"]
  );
  await approveInitial(page, org);
  const submission = await requestResult(page, org);
  await lockedWithoutNotice(
    [
      `/orgs/${org.id}/results/${submission}`,
      `/inbox/${org.id}/result_submission/${submission}`,
    ],
    /의견/,
    ["수정 요청", "최종 완료"]
  );
});
