import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  artifactSchema,
  artifactSummarySchema,
  type Artifact,
  type ArtifactFile,
} from "@babojubot/contracts";
import { expect, type Page } from "@playwright/test";
import { expectNoHorizontalOverflow } from "./support/layout.ts";
import { createdOrganization } from "./support/organization.ts";
import { test } from "./support/owner.ts";
import { fulfillJson, fulfillFailure } from "./support/replies.ts";

type Owner = Pick<TieredOwner, "step">;

async function openArtifactsFixture(
  owner: Owner,
  page: Page,
  extraArtifacts: { id: string; name: string }[] = []
) {
  const orgId = "11111111-1111-4111-8111-111111111111";
  const taskId = "22222222-2222-4222-8222-222222222222";
  const agentId = "33333333-3333-4333-8333-333333333333";
  const runId = "44444444-4444-4444-8444-444444444444";
  const drafts: (Pick<Artifact, "id" | "title" | "format" | "content"> & {
    file: ArtifactFile;
  })[] = [
    {
      id: "55555555-5555-4555-8555-555555555555",
      title: "보존 보고서",
      format: "markdown",
      content: "# 등록 시점 보고서\n\n변경 전 근거",
      file: {
        name: "한글로_작성한_아주_긴_실험결과_정리_최종_보고서_2026.md",
        path: "reports/보고서.md",
        mediaType: "text/markdown",
        size: 42,
      },
    },
    {
      id: "66666666-6666-4666-8666-666666666666",
      title: "실험 이미지",
      format: "binary",
      content: "",
      file: {
        name: "figure.png",
        path: "results/figure.png",
        mediaType: "image/png",
        size: 2048,
      },
    },
    ...extraArtifacts.map(({ id, name }) => ({
      id,
      title: name,
      format: "binary" as const,
      content: "",
      file: {
        name,
        path: `results/${name}`,
        mediaType: "application/octet-stream",
        size: 1024,
      },
    })),
  ];
  const artifacts = drafts.map((a) => ({
    ...a,
    organizationId: orgId,
    taskId,
    createdByAgentId: agentId,
    createdByRunId: runId,
    createdAt: "2026-11-01T00:00:00.000Z",
  }));
  const org = await createdOrganization(owner, page.request, {
    name: "파일 화면",
    goal: "파일 검증",
    completionCriteria: undefined,
  });
  const actual = artifacts.map((a) => ({ ...a, organizationId: org.id }));
  await page.route(`**/api/organizations/${org.id}/artifacts`, (route) =>
    route.request().method() === "GET"
      ? fulfillJson(
          route,
          artifactSummarySchema.array(),
          actual.map(({ content: _content, ...a }) => a)
        )
      : route.fallback()
  );
  await page.route(`**/api/organizations/${org.id}/artifacts/*`, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const id = new URL(route.request().url()).pathname.split("/").pop();
    const artifact = actual.find((a) => a.id === id);
    return artifact
      ? fulfillJson(route, artifactSchema, artifact)
      : fulfillFailure(route, 404, "not_found");
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/orgs/${org.id}/artifacts`);
  const row = page.getByRole("link", {
    name: new RegExp(actual[0]!.file.name),
  });
  return { org, actual, row };
}

// The HTTP integration tests cover registration and persistence; this browser fixture exercises both file displays and routing.
test("file artifact rows retain their suffix at 390px and open preserved text or file metadata", async ({
  page,
  owner,
}) => {
  const { org, actual, row } = await openArtifactsFixture(owner, page);
  await expect(row).toBeVisible();
  await expectNoHorizontalOverflow(page, [{ at: row, text: /42 B/ }]);
  await row.focus();
  await expect(page.getByRole("tooltip")).toContainText(actual[0]!.file.name);
  await row.blur();
  await row.hover();
  await expect(page.getByRole("tooltip")).toContainText(actual[0]!.file.name);
  await row.click();
  await expect(page.getByTestId("artifact-content")).toContainText(
    "등록 시점 보고서"
  );
  await page.goto(`/orgs/${org.id}/artifacts/${actual[1]!.id}`);
  await expect(page.getByLabel("파일 정보")).toContainText("image/png");
  await expect(page.getByLabel("파일 정보")).toContainText("2.0 KB");
  await expect(page.getByLabel("파일 정보")).toContainText(
    "results/figure.png"
  );
  await expect(page.getByTestId("artifact-content")).toHaveCount(0);
});

test("a file name tooltip opens again on hover right after closing, even when its open animation was not observed", async ({
  page,
  owner,
}) => {
  // Presence records the animation name from an animationstart listener on the content node.
  // Hide the event from it so the closed content keeps its animation and lingers, as on a slow CI runner.
  await page.addInitScript(() => {
    window.addEventListener(
      "animationstart",
      (event) => {
        const target = event.target;
        if (
          target instanceof Element &&
          target.getAttribute("role") === "tooltip"
        ) {
          event.stopImmediatePropagation();
        }
      },
      true
    );
  });
  const { actual, row } = await openArtifactsFixture(owner, page);
  const tooltip = page.getByRole("tooltip");
  await row.focus();
  await expect(tooltip).toContainText(actual[0]!.file.name);
  await expect(tooltip).toHaveAttribute("data-state", /(delayed|instant)-open/);
  await row.blur();
  await row.hover();
  await expect(tooltip).toContainText(actual[0]!.file.name);
  await expect(tooltip).toHaveAttribute("data-state", /(delayed|instant)-open/);
});

test("a keyboard-focused file name tooltip stays open while focusing scrolls the list, and closes on Escape or blur", async ({
  page,
  owner,
}) => {
  const targetName =
    "아래쪽에서_키보드로_포커스하는_아주_긴_실험결과_파일_이름_2026.md";
  await openArtifactsFixture(owner, page, [
    { id: "77777777-7777-4777-8777-777777777777", name: "채우기_파일_1.bin" },
    { id: "88888888-8888-4888-8888-888888888888", name: targetName },
    { id: "99999999-9999-4999-8999-999999999999", name: "채우기_파일_2.bin" },
  ]);
  // The helper sets a tall viewport; shrink it so the extra rows fall below the fold.
  await page.setViewportSize({ width: 390, height: 300 });
  const target = page.getByRole("link", { name: new RegExp(targetName) });
  // 스크롤은 포커스 뒤 다음 그리기에서 알려진다. 그 사건이 지나간 뒤에 본다.
  const scrolling = await page.evaluateHandle(() => {
    const main = document.querySelector("main")!;
    main.scrollTop = 0;
    const top = main.scrollTop;
    const seen = { scrolled: false };
    main.addEventListener("scroll", () => {
      if (main.scrollTop !== top) seen.scrolled = true;
    });
    return seen;
  });
  await target.focus();
  await expect
    .poll(() => scrolling.evaluate(({ scrolled }) => scrolled))
    .toBe(true);
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toContainText(targetName);
  await expect(tooltip).toHaveAttribute("data-state", /(delayed|instant)-open/);

  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);

  await target.blur();
  await target.focus();
  await expect(tooltip).toContainText(targetName);
  await target.blur();
  await expect(tooltip).toHaveCount(0);
});
