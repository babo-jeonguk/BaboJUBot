import { expect } from "@playwright/test";
import { firstApprovalId, goalInput } from "./support/organization.ts";
import { openWithLiveEvents } from "./support/live-events.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { test } from "./support/owner.ts";

test("the owner watches tasks appear and complete live, reads the self-report and artifact, and comments to wake the worker", async ({
  page,
  owner,
}) => {
  const created = await page.request.post("/api/organizations", {
    data: { name: "작업 E2E 조직", ...goalInput },
  });
  const org = (await created.json()) as { id: string };
  const approvalId = await firstApprovalId(owner, page.request, org.id);

  await openWithLiveEvents(owner, page, `/orgs/${org.id}/tasks`);
  await expect(page.getByRole("main")).toContainText("아직 작업이 없습니다");

  await page.request.post(
    `/api/organizations/${org.id}/approvals/${approvalId}/decision`,
    { data: { decision: "approve" } }
  );
  const list = page.getByRole("list", { name: "작업 목록" });
  const rows = list.getByRole("link");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("연구 문제 정리 1");
  await expect(rows.nth(0)).toContainText("담당 연구원 1");
  await expect(rows.nth(1)).toContainText("담당 연구원 2");
  await expect(rows.nth(0).getByTestId("task-status")).toHaveText("완료");

  await rows.nth(0).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
  const taskUrl = page.url();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "연구 문제 정리 1"
  );
  await expect(page.getByTestId("task-assignee")).toHaveText("연구원 1");
  const report = page.getByRole("region", { name: "자기 보고" });
  await expect(report.getByTestId("task-report")).toContainText(
    "메모를 산출물로 남겼습니다"
  );
  await expect(
    page.getByRole("region", { name: "연결된 연구 노드" })
  ).toContainText("연구 문제 · 제안됨");

  const comments = page.getByRole("region", { name: "댓글" });
  await comments.getByLabel("작업 댓글").fill("근거를 보강해 주세요");
  await comments.getByRole("button", { name: "댓글 달기" }).click();
  const thread = comments.getByRole("list", { name: "댓글 thread" });
  await expect(thread.locator('[data-author="owner"]')).toContainText(
    "근거를 보강해 주세요"
  );
  await expect(thread.locator('[data-author="agent"]')).toContainText(
    "댓글을 받았습니다"
  );
  await expect(thread.locator('[data-author="owner"]')).toContainText(
    "✓ 전달됨"
  );
  await expect(comments.getByLabel("작업 댓글")).toHaveValue("");
  await expect(page.getByRole("main").getByTestId("task-status")).toHaveText(
    "완료"
  );

  const taskId = new URL(taskUrl).pathname.split("/").pop()!;
  await page.route(
    (url) =>
      url.pathname === `/api/organizations/${org.id}/tasks/${taskId}/comments`,
    (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 500, body: "{}" })
        : route.fallback()
  );
  await comments.getByLabel("작업 댓글").fill("저장 안 될 댓글");
  await comments.getByRole("button", { name: "댓글 달기" }).click();
  await expect(comments.getByRole("alert")).toContainText(
    "확인하지 못했습니다"
  );
  await expect(comments.getByLabel("작업 댓글")).toHaveValue("저장 안 될 댓글");
  await page.unrouteAll({ behavior: "wait" });

  const artifacts = page.getByRole("region", { name: "산출물" });
  await artifacts.getByRole("link", { name: /연구 문제 정리 1 메모/ }).click();
  await expect(page).toHaveURL(/\/artifacts\/[0-9a-f-]{36}$/);
  const content = page.getByTestId("artifact-content");
  await expect(
    content.getByRole("heading", { name: "연구 문제 정리 1 메모" })
  ).toBeVisible();
  await expect(content.getByRole("listitem")).toHaveCount(2);
  await expect(content).not.toContainText("#");
  await page.reload();
  await expect(page.getByTestId("artifact-content")).toContainText(
    "검증된 결과가 아닙니다"
  );
  await page
    .getByLabel("출처")
    .getByRole("link", { name: "연구 문제 정리 1" })
    .click();
  await expect(page).toHaveURL(taskUrl);

  await page.setViewportSize({ width: 390, height: 844 });
  await comments.getByLabel("작업 댓글").scrollIntoViewIfNeeded();
  await expect(comments.getByLabel("작업 댓글")).toBeInViewport();
  await expect(
    comments.getByRole("button", { name: "댓글 달기" })
  ).toBeVisible();
});

test("shows a missing task or artifact as not found", async ({ page }) => {
  const created = await page.request.post("/api/organizations", {
    data: { name: "없는 작업 조직", ...goalInput },
  });
  const org = (await created.json()) as { id: string };
  const notFound = async (kind: "tasks" | "artifacts", text: string) => {
    const id = crypto.randomUUID();
    const answered = awaitedLater(
      page.waitForResponse(
        (res) =>
          res.request().method() === "GET" &&
          new URL(res.url()).pathname ===
            `/api/organizations/${org.id}/${kind}/${id}`
      )
    );
    await page.goto(`/orgs/${org.id}/${kind}/${id}`);
    expect((await answered).status()).toBe(404);
    await expect(page.getByRole("main").getByText(text)).toBeVisible();
  };
  await notFound("tasks", "찾을 수 없는 작업");
  await notFound("artifacts", "찾을 수 없는 산출물");
});
