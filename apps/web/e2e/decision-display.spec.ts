import { only, present } from "@babojubot/contracts/testing";
import assert from "node:assert/strict";
import { expect, type Locator, type Page } from "@playwright/test";
import {
  approvalSchema,
  approvalSummaryListSchema,
  organizationDetailSchema,
  organizationSchema,
  resultSubmissionSchema,
  resultSubmissionSummaryListSchema,
  type ApprovalKind,
  type DecideResultInput,
} from "@babojubot/contracts";
import { effectsRan } from "./support/focus.ts";
import { cutOffFromEvents, openWithLiveEvents } from "./support/live-events.ts";
import {
  approved,
  commanded,
  createSettledOrganization,
  initialTasksCompleted,
  messageAnswered,
  organizationState,
  readState,
  runCompleted,
  toldLead,
} from "./support/organization.ts";
import { answered, fulfillJson } from "./support/replies.ts";
import { routeWork } from "./support/route-work.ts";
import {
  awaitedLater,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { test } from "./support/owner.ts";

type Org = { id: string; api: (path: string) => string };

async function newOrganization(
  owner: TieredOwner,
  page: Page,
  name: string
): Promise<Org> {
  const { id } = await createSettledOrganization(owner, page, name);
  return { id, api: (path) => `/api/organizations/${id}${path}` };
}

const decideResult = (
  page: Page,
  org: Org,
  submissionId: string,
  data: DecideResultInput
) =>
  answered(
    page.request.post(org.api(`/results/${submissionId}/decision`), { data }),
    200,
    resultSubmissionSchema
  );

/**
 * 안내가 없다는 단언과 이유가 보인다는 단언이 같은 칸을 찾게 한다.
 * 칸을 찾는 법이 어긋나면 이 칸에 이유가 보임을 단언하는 중단 조직 시험이 실패한다.
 */
const noticeOf = (decision: Locator) => decision.getByRole("note");

const stage = async (page: Page, org: Org) =>
  (await readState(page.request, org.api(""), organizationDetailSchema)).stage;

async function pendingApprovals(page: Page, org: Org, kind: ApprovalKind) {
  const list = await readState(
    page.request,
    org.api("/approvals"),
    approvalSummaryListSchema
  );
  return list.filter((a) => a.kind === kind && a.status === "pending");
}

const initialApproval = async (page: Page, org: Org) =>
  only(
    await pendingApprovals(page, org, "initial_research"),
    "the initial approval waiting for a decision"
  );

/** 승인으로 생긴 팀이 첫 작업 두 개를 끝낼 때까지 기다린다. */
async function approveInitial(owner: TieredOwner, page: Page, org: Org) {
  const { id } = await initialApproval(page, org);
  await approved(page.request, org.id, id);
  await initialTasksCompleted(owner, page.request, org.id);
}

/** 결정을 기다리는 제출이 생기고 그것을 낸 실행이 끝날 때까지 기다린다. `previous`는 그 제출이 고쳐 낸 앞 제출이다. */
async function submittedResult(
  owner: TieredOwner,
  page: Page,
  org: Org,
  previous: string | null
) {
  const { id, submittedByRunId } = await organizationState(
    owner,
    "WEB_RESULT_STATE",
    { request: page.request, organizationId: org.id },
    async (read) =>
      (await read("/results", resultSubmissionSummaryListSchema)).find(
        (s) => s.status === "pending" && s.previousSubmissionId === previous
      ),
    (submission) => submission !== undefined
  );
  // 이어서 조직을 멈추거나 결정하면 도는 실행이 취소되거나 그 일이 다음 실행에 묶이므로, 제출을 낸 실행이 끝난 뒤에 돌려준다.
  await runCompleted(owner, page.request, org.id, submittedByRunId);
  return id;
}

async function requestResult(owner: TieredOwner, page: Page, org: Org) {
  await toldLead(page.request, org.id, "결과 제출 부탁해요");
  return submittedResult(owner, page, org, null);
}

/**
 * 결정 POST는 서버까지 보내 저장하게 하고 응답만 붙잡아, 그사이 서버의 Event가 응답보다 먼저 화면에 닿게 한다.
 * `deliver`는 화면이 응답을 처리하며 Inbox를 다시 부를 때까지 기다린다. Event도 그 조회를 부르므로 `cutOffFromEvents`한 화면에만 쓴다.
 */
async function holdDecisionReply(owner: TieredOwner, page: Page, path: string) {
  const routes = routeWork(owner, page, "the held decision reply");
  const { released, release } = routes.hold();
  const reached = owner.signal();
  await page.route(
    (url) => url.pathname === path,
    routes.handler(async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const response = await route.fetch();
      reached.fire();
      await released();
      await route.fulfill({ response });
    })
  );
  return {
    sent: () => owner.wait(reached.arrived, "WEB_ROUTE_ARRIVED"),
    release,
    deliver: async () => {
      const handled = awaitedLater(
        page.waitForRequest(
          (request) =>
            request.method() === "GET" &&
            new URL(request.url()).pathname === "/api/inbox"
        )
      );
      release();
      await handled;
    },
  };
}

test("an approval decided here focuses its record even when the Event lands before the reply, while another screen keeps its focus", async ({
  page,
  owner,
  context,
}) => {
  const org = await newOrganization(owner, page, "결정 표시 승인 E2E 조직");
  const [approval] = await pendingApprovals(page, org, "initial_research");
  assert(approval !== undefined);
  await commanded(page.request, org.id, "pause");
  const pausedNotice = "조직이 일시정지 중입니다 · 결정하면 재개";

  const other = await context.newPage();
  await openWithLiveEvents(
    owner,
    other,
    `/inbox/${org.id}/approval/${approval.id}`
  );
  const otherDecision = other.getByRole("region", { name: "결정" });
  await expect(otherDecision).toContainText(pausedNotice);
  const kept = other.getByRole("link", { name: /원래 화면에서 자세히 보기/ });
  await kept.focus();
  await expect(kept).toBeFocused();

  const path = `/orgs/${org.id}/approvals/${approval.id}`;
  await openWithLiveEvents(owner, page, path);
  const decision = page.getByRole("region", { name: "결정" });
  await expect(decision).toContainText(pausedNotice);
  const held = await holdDecisionReply(
    owner,
    page,
    org.api(`/approvals/${approval.id}/decision`)
  );
  await decision.getByRole("button", { name: "승인" }).click();
  await held.sent();
  await expect(decision).toContainText("승인됨");
  await effectsRan(page);
  await expect(decision).not.toBeFocused();
  await expect(otherDecision).toContainText("승인됨");
  await effectsRan(other);
  await expect(kept).toBeFocused();

  held.release();
  await expect(decision).toBeFocused();
  await expect(page).toHaveURL(path);
  await expect(kept).toBeFocused();
  await expect(otherDecision).not.toBeFocused();
  expect(await stage(page, org)).toBe("researching");
});

test("a stopped organization refuses initial approval decisions but still takes worker requests, which leave a paused organization paused and whose late reply leaves the next item alone", async ({
  page,
  owner,
}) => {
  const closedNotice = "중단된 조직이라 결정할 수 없습니다.";

  const stopped = await newOrganization(owner, page, "결정 표시 중단 E2E 조직");
  const initial = await initialApproval(page, stopped);
  await commanded(page.request, stopped.id, "stop");
  for (const path of [
    `/orgs/${stopped.id}/approvals/${initial.id}`,
    `/inbox/${stopped.id}/approval/${initial.id}`,
  ]) {
    await page.goto(path);
    const refused = page.getByRole("region", { name: "결정" });
    await expect(noticeOf(refused)).toHaveText(closedNotice);
    await refused.getByLabel(/결정 사유/).fill("사유가 있어도 막힌다");
    for (const name of ["승인", "수정 요청", "반려"])
      await expect(refused.getByRole("button", { name })).toBeDisabled();
  }

  const org = await newOrganization(owner, page, "결정 표시 작업자 E2E 조직");
  await approveInitial(owner, page, org);
  await answered(
    page.request.put(org.api("/approval-policy"), {
      data: { addWorker: true },
    }),
    200,
    organizationSchema
  );
  for (const count of [1, 2]) {
    // 두 부탁이 한 실행에 묶이면 요청이 하나만 생기므로, 앞의 부탁을 받은 실행이 끝난 뒤에 다음을 보낸다.
    await messageAnswered(
      owner,
      page.request,
      org.id,
      await toldLead(page.request, org.id, "작업자 추가: researcher")
    );
    expect(await pendingApprovals(page, org, "add_worker")).toHaveLength(count);
  }
  const requests = await pendingApprovals(page, org, "add_worker");
  const first = present(requests[0], "the first request for a Worker");
  const second = present(requests[1], "the second request for a Worker");

  // 작업자 추가 결정은 조직을 재개하지 않으므로 재개한다는 말 없이 일시정지만 알린다.
  await commanded(page.request, org.id, "pause");
  await cutOffFromEvents(page);
  await page.goto(`/inbox/${org.id}/approval/${first.id}`);
  const decision = page.getByRole("region", { name: "결정" });
  await expect(
    decision.getByText("조직이 일시정지 중입니다", { exact: true })
  ).toBeVisible();

  const held = await holdDecisionReply(
    owner,
    page,
    org.api(`/approvals/${first.id}/decision`)
  );
  await decision.getByRole("button", { name: "승인" }).click();
  await held.sent();
  await page.getByRole("button", { name: "Inbox 열기" }).click();
  await page
    .getByRole("complementary", { name: "Inbox" })
    .locator(`a[href="/inbox/${org.id}/approval/${second.id}"]`)
    .click();
  await expect(page).toHaveURL(`/inbox/${org.id}/approval/${second.id}`);
  const note = decision.getByLabel(/결정 사유/);
  await expect(note).toHaveValue("");
  await note.fill("다음 요청의 사유");
  await expect(note).toBeFocused();
  await held.deliver();
  await effectsRan(page);
  await expect(note).toBeFocused();
  await expect(note).toHaveValue("다음 요청의 사유");
  await expect(decision.getByRole("button", { name: "반려" })).toBeEnabled();
  expect(
    (
      await readState(
        page.request,
        org.api(`/approvals/${first.id}`),
        approvalSchema
      )
    ).status
  ).toBe("approved");
  expect(await stage(page, org)).toBe("paused");

  await commanded(page.request, org.id, "stop");
  await page.goto(`/orgs/${org.id}/approvals/${second.id}`);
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
  const org = await newOrganization(owner, page, "결정 표시 결과 E2E 조직");
  await approveInitial(owner, page, org);
  const first = await requestResult(owner, page, org);
  await commanded(page.request, org.id, "pause");
  const pausedNotice =
    "조직이 일시정지 중입니다 · 수정 요청하면 재개 · 최종 완료하면 연구 종료";

  const other = await context.newPage();
  await openWithLiveEvents(
    owner,
    other,
    `/inbox/${org.id}/result_submission/${first}`
  );
  const otherDecision = other.getByRole("region", { name: "결정" });
  await expect(otherDecision).toContainText(pausedNotice);
  const kept = other.getByRole("link", { name: /원래 화면에서 자세히 보기/ });
  await kept.focus();

  const path = `/orgs/${org.id}/results/${first}`;
  await openWithLiveEvents(owner, page, path);
  const decision = page.getByRole("region", { name: "결정" });
  await expect(decision).toContainText(pausedNotice);
  await decision.getByLabel(/의견/).fill("한계도 적어 주세요");
  const held = await holdDecisionReply(
    owner,
    page,
    org.api(`/results/${first}/decision`)
  );
  await decision.getByRole("button", { name: "수정 요청" }).click();
  await held.sent();
  await expect(decision).toContainText("수정 요청됨");
  await effectsRan(page);
  await expect(decision).not.toBeFocused();
  await expect(otherDecision).toContainText("수정 요청됨");
  await effectsRan(other);
  await expect(kept).toBeFocused();
  held.release();
  await expect(decision).toBeFocused();
  await expect(page).toHaveURL(path);
  await expect(kept).toBeFocused();
  // 일시정지 중의 수정 요청은 조직을 재개한다(Lead가 다시 제출하면 결과 검토로 넘어간다).
  expect(["researching", "result_review"]).toContain(await stage(page, org));

  const second = await submittedResult(owner, page, org, first);
  await commanded(page.request, org.id, "pause");

  await openWithLiveEvents(owner, other, `/orgs/${org.id}/results/${second}`);
  const evidence = other
    .getByRole("region", { name: /근거 산출물/ })
    .getByRole("link")
    .first();
  await evidence.focus();
  await expect(evidence).toBeFocused();

  // 이 화면은 다른 화면의 결정을 모른다. 뒤의 기록은 늦게 보낸 결정의 답을 받아야만 나타난다.
  const stale = await context.newPage();
  await cutOffFromEvents(stale);
  await stale.goto(`/inbox/${org.id}/result_submission/${second}`);
  const staleDecision = stale.getByRole("region", { name: "결정" });
  await expect(staleDecision).toContainText(pausedNotice);

  await decideResult(page, org, second, {
    decision: "complete",
  });
  await expect(otherDecision).toContainText("연구를 최종 완료했습니다");
  await effectsRan(other);
  await expect(evidence).toBeFocused();

  const staleHeld = await holdDecisionReply(
    owner,
    stale,
    org.api(`/results/${second}/decision`)
  );
  await staleDecision.getByLabel(/의견/).fill("늦게 보낸 수정 요청");
  await staleDecision.getByRole("button", { name: "수정 요청" }).click();
  await staleHeld.sent();
  const staleKept = stale.getByRole("link", {
    name: /원래 화면에서 자세히 보기/,
  });
  await staleKept.focus();
  await expect(staleKept).toBeFocused();
  await expect(staleDecision.getByRole("status")).toHaveText(
    "결정을 보내는 중…"
  );
  await staleHeld.deliver();
  await expect(staleDecision).toContainText("연구를 최종 완료했습니다");
  await expect(staleDecision.getByRole("button")).toHaveCount(0);
  await expect(staleDecision).not.toContainText("늦게 보낸 수정 요청");
  await effectsRan(stale);
  await expect(staleKept).toBeFocused();
  expect(await stage(page, org)).toBe("completed");
});

test("switching between result submissions on the Inbox and detail screens leaves each one's note, completion confirm and decided-here focus behind", async ({
  page,
  owner,
}) => {
  const submitResult = async (o: Org) => {
    await approveInitial(owner, page, o);
    return requestResult(owner, page, o);
  };
  const org = await newOrganization(owner, page, "결정 표시 전환 E2E 조직");
  const first = await submitResult(org);
  const otherOrg = await newOrganization(
    owner,
    page,
    "결정 표시 전환 E2E 다른 조직"
  );
  const other = await submitResult(otherOrg);

  await decideResult(page, org, first, {
    decision: "request_changes",
    note: "근거를 보완해 주세요",
  });
  const second = await submittedResult(owner, page, org, first);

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

  const third = await submittedResult(owner, page, org, second);

  // Inbox: 다른 조직의 제출을 먼저 열어 두어, 돌아올 때 불러오는 동안 화면이 비지 않고 같은 자리에서 바뀐다.
  await openWithLiveEvents(
    owner,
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
  await decideResult(page, org, third, {
    decision: "complete",
  });
  await expect(decision).toContainText("연구를 최종 완료했습니다");
  await effectsRan(page);
  await expect(page.locator("body")).toBeFocused();
});

test("a result submitted to an organization that is then stopped cannot be decided on the detail or Inbox screens", async ({
  page,
  owner,
}) => {
  const org = await newOrganization(
    owner,
    page,
    "결정 표시 결과 중단 E2E 조직"
  );
  await approveInitial(owner, page, org);
  const submission = await requestResult(owner, page, org);
  await commanded(page.request, org.id, "stop");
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
  // 실제 흐름에서는 결정 대기와 최종 완료가 함께 오지 않아, 화면의 조직 조회 응답에서 단계만 `completed`로 바꿔 화면의 판정을 본다.
  // 시험의 API 요청(`page.request`)은 `page.route`가 가로채지 않으므로 조직은 실제로 진행한다.
  const org = await newOrganization(owner, page, "결정 표시 완료 E2E 조직");
  const initial = await initialApproval(page, org);
  const routes = routeWork(owner, page, "the completed organization");
  await page.route(
    new RegExp(`/api/organizations/${org.id}$`),
    routes.handler(async (route) => {
      const response = await route.fetch();
      const detail = await answered(response, 200, organizationDetailSchema);
      await fulfillJson(
        route,
        organizationDetailSchema,
        { ...detail, stage: "completed", pausedFrom: null },
        { response }
      );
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
      `/orgs/${org.id}/approvals/${initial.id}`,
      `/inbox/${org.id}/approval/${initial.id}`,
    ],
    /결정 사유/,
    ["승인", "수정 요청", "반려"]
  );
  await approveInitial(owner, page, org);
  const submission = await requestResult(owner, page, org);
  await lockedWithoutNotice(
    [
      `/orgs/${org.id}/results/${submission}`,
      `/inbox/${org.id}/result_submission/${submission}`,
    ],
    /의견/,
    ["수정 요청", "최종 완료"]
  );
});
