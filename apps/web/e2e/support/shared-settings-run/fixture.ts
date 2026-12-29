import { present } from "@babojubot/contracts/testing";
import { appendFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import { providerSettingsSchema } from "@babojubot/contracts";
import { z } from "zod";
import { openWithLiveEvents } from "../live-events.ts";
import { answered } from "../replies.ts";
import {
  holdSharedSettings,
  readSettings,
  test as base,
  type SettingsRequest,
  type SharedSettings,
} from "../shared-settings.ts";

/** 안쪽 시험이 일부러 내는 실패: 설정 저장을 붙잡은 채 본문의 실패, 되돌리기 PUT 하나(`failingPut`)의 실패. */
const intendedCheckDetailSchema = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal("MID_SAVE_BODY") }),
  z.strictObject({ code: z.literal("PUT_REFUSED"), path: z.string() }),
]);
export type IntendedCheckDetail = z.infer<typeof intendedCheckDetailSchema>;

function intendedMessage(detail: IntendedCheckDetail) {
  switch (detail.code) {
    case "MID_SAVE_BODY":
      return "mid-save body failed on purpose";
    case "PUT_REFUSED":
      return `${detail.path} PUT을 일부러 실패시켰다`;
  }
}

export class IntendedCheckFailure extends Error {
  override readonly name = "IntendedCheckFailure";
  readonly code: IntendedCheckDetail["code"];
  readonly detail: IntendedCheckDetail;
  constructor(detail: IntendedCheckDetail) {
    super(intendedMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 안쪽 실행이 바깥 시험(../shared-settings.spec.ts)에 남기는 기록 한 줄. 일어난 차례대로 적는다. */
const entrySchema = z.discriminatedUnion("step", [
  z.strictObject({ step: z.literal("api put"), path: z.string() }),
  /** 서버에 닿았으면 응답 상태, 끊겼으면 브라우저의 실패 문구. */
  z.strictObject({
    step: z.literal("late page write"),
    outcome: z.union([z.number(), z.string()]),
  }),
  z.strictObject({
    step: z.literal("late write answered"),
    status: z.number(),
    thresholdTokens: z.number().optional(),
  }),
  /** 안쪽 시험이 일부러 낸 실패. 던지는 곳이 남긴다. */
  z.strictObject({
    step: z.literal("failed on purpose"),
    detail: intendedCheckDetailSchema,
  }),
]);
export type Entry = z.infer<typeof entrySchema>;

const entriesSchema = z.array(entrySchema);

/** 기록 파일의 글에서 줄마다의 기록을 읽는다. */
export const entriesOf = (log: string) =>
  entriesSchema.parse(
    log
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line))
  );

export function record(entry: Entry) {
  appendFileSync(
    present(process.env.SHARED_SETTINGS_RUN_LOG, "SHARED_SETTINGS_RUN_LOG"),
    `${JSON.stringify(entry)}\n`
  );
}

/** 일부러 내는 실패를 기록에 남기고 돌려준다(부른 쪽이 던진다). */
export function failOnPurpose(detail: IntendedCheckDetail) {
  record({ step: "failed on purpose", detail });
  return new IntendedCheckFailure(detail);
}

type SettingsFixtures = {
  failingPut: string | undefined;
  /** 전역 설정의 시작 값을 읽고 되돌리는 요청. */
  settingsRequest: SettingsRequest;
};

// 되돌리기 PUT을 차례대로 적어, 되돌리기가 화면의 늦은 저장보다 뒤였는지 바깥 시험이 확인한다. `failingPut`을 주면 그 경로의 PUT을
// 서버에 보내지 않고 실패시킨다(되돌리기 하나가 실패하는 정리). 정리의 실패는 회차의 기록(`test-round`)으로 바깥 시험에 간다.
export const test = base.extend<SettingsFixtures>({
  failingPut: [undefined, { option: true }],
  settingsRequest: async ({ page, failingPut }, use) =>
    use({
      get: (...args) => page.request.get(...args),
      put: async (path, options) => {
        record({ step: "api put", path: String(path) });
        if (path === failingPut)
          throw failOnPurpose({ code: "PUT_REFUSED", path: failingPut });
        return page.request.put(path, options);
      },
    }),
  sharedSettings: async ({ owner, page, settingsRequest }, use) =>
    use(await holdSharedSettings(owner, page, settingsRequest)),
});

export async function leaveSettingsMidSave(
  owner: TieredOwner,
  page: Page,
  sharedSettings: SharedSettings
) {
  const changes: [string, unknown][] = [
    [
      "/api/providers/defaults",
      {
        leadDefault: { provider: "fake-2", model: "fake-2-max" },
        workerDefault: { provider: "fake-2", model: null },
        compaction: { thresholdTokens: 300000, ratio: 0.8 },
      },
    ],
    [
      "/api/providers/isolation",
      { isolated: !sharedSettings.initial.isolated },
    ],
    ["/api/providers/fake/limit", { maxConcurrentRuns: 7 }],
  ];
  for (const [path, data] of changes)
    await answered(
      page.request.put(path, { data }),
      200,
      providerSettingsSchema
    );
  // 성공 응답만으로는 저장됐는지 모르고, 저장되지 않았으면 되돌리기를 시험하지 못한다.
  expect(await readSettings(page.request), "바꾼 전역 설정").toMatchObject({
    leadDefault: { provider: "fake-2", model: "fake-2-max" },
    workerDefault: { provider: "fake-2", model: null },
    compaction: { thresholdTokens: 300000, ratio: 0.8 },
    isolated: !sharedSettings.initial.isolated,
    limits: { fake: 7 },
  });

  await openWithLiveEvents(owner, page, "/settings");
  const form = page.getByRole("form", { name: "기본 프로바이더" });
  const threshold = form.getByRole("spinbutton", { name: "압축 기준" });
  await expect(threshold).toHaveValue("300000");
  await threshold.fill("600000");
  await threshold.blur();
  const held = await sharedSettings.holdWrite(
    page,
    "**/api/providers/defaults"
  );
  await form.getByRole("button", { name: /^저장/ }).click();
  await held.arrived();
  // 붙잡힌 저장이 있는 채로 화면을 다시 열어도 정리는 멈추지 않는다.
  await page.reload();
  await expect(threshold).toHaveValue("300000");
}

/** 화면이 전역 설정 변경 하나를 보내고, 그것이 서버에 닿았는지를 기록에 남긴다. */
export async function sendFromPage(page: Page) {
  const path = "/api/providers/isolation";
  const { isolated } = await readSettings(page.request);
  const sent = page.waitForRequest(
    (r) => r.method() === "PUT" && new URL(r.url()).pathname === path
  );
  // 브라우저의 fetch 결과는 쓰지 않는다. 서버에 닿았는지는 아래에서 Playwright가 본 요청의 응답·실패로 판정한다.
  // 화면 안의 기다림에는 설정의 상한이 닿지 않아, 답이 오지 않는 요청은 여기서 끊는다(net::ERR_ABORTED로 남는다).
  const fetched = page.evaluate(
    ({ target, change, ms }) =>
      fetch(target, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(change),
        signal: AbortSignal.timeout(ms),
      }).then(
        ({ status }) => status,
        (error: unknown) => String(error)
      ),
    { target: path, change: { isolated: !isolated }, ms: stageTierMs.step }
  );
  const [request] = await Promise.all([sent, fetched]);
  const response = await request.response();
  record({
    step: "late page write",
    outcome: response
      ? response.status()
      : (request.failure()?.errorText ?? "no response"),
  });
}
