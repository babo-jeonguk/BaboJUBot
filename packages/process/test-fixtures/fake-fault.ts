// 가짜 프로그램과 그것을 지켜보는 모듈, 기록을 읽는 시험의 소유자가 함께 쓴다. 모든 가짜보다 먼저 불리므로 다른 모듈을 가져오지 않는다.
export type FakeFaultDetail =
  | { code: "BAD_USAGE"; usage: string }
  | { code: "SETTING_MISSING"; setting: string }
  | { code: "SCENE_INVALID"; scene: string }
  | { code: "STATE_UNREADABLE"; entry: string }
  | { code: "UNEXPECTED_REQUEST"; request: string }
  | { code: "TOOL_REFUSED"; status: number };

/** code마다 함께 오는 값 하나의 이름과 형. */
const valueOf = {
  BAD_USAGE: ["usage", "string"],
  SETTING_MISSING: ["setting", "string"],
  SCENE_INVALID: ["scene", "string"],
  STATE_UNREADABLE: ["entry", "string"],
  UNEXPECTED_REQUEST: ["request", "string"],
  TOOL_REFUSED: ["status", "number"],
} as const satisfies Record<
  FakeFaultDetail["code"],
  readonly [string, "string" | "number"]
>;

export function isFakeFaultDetail(value: unknown): value is FakeFaultDetail {
  if (typeof value !== "object" || value === null) return false;
  const given: Record<string, unknown> = { ...value };
  return Object.entries(valueOf).some(
    ([code, [field, type]]) =>
      given.code === code && typeof given[field] === type
  );
}

function faultMessage(detail: FakeFaultDetail): string {
  switch (detail.code) {
    case "BAD_USAGE":
      return `usage: ${detail.usage}`;
    case "SETTING_MISSING":
      return `the test did not give ${detail.setting}`;
    case "SCENE_INVALID":
      return `the scene cannot be acted: ${detail.scene}`;
    case "STATE_UNREADABLE":
      return `the state ${detail.entry} cannot be read`;
    case "UNEXPECTED_REQUEST":
      return `the program was not expected to get ${detail.request}`;
    case "TOOL_REFUSED":
      return `the organization tool answered ${detail.status}`;
  }
}

/** 가짜가 맡은 장면을 더 연기할 수 없다. 받지 않고 던져 가짜의 고장으로 드러낸다. */
export class FakeFault extends Error {
  override readonly name = "FakeFault";
  readonly code: FakeFaultDetail["code"];
  readonly detail: FakeFaultDetail;
  constructor(detail: FakeFaultDetail, options?: ErrorOptions) {
    super(faultMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}
