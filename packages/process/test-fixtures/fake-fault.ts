// 가짜 프로그램과 그것을 지켜보는 모듈이 함께 쓴다. 모든 가짜보다 먼저 불리므로 다른 모듈을 가져오지 않는다.
type FakeFaultDetail =
  | { code: "BAD_USAGE"; usage: string }
  | { code: "SETTING_MISSING"; setting: string }
  | { code: "SCENE_INVALID"; scene: string }
  | { code: "UNEXPECTED_REQUEST"; request: string }
  | { code: "TOOL_REFUSED"; status: number };

function faultMessage(detail: FakeFaultDetail): string {
  switch (detail.code) {
    case "BAD_USAGE":
      return `usage: ${detail.usage}`;
    case "SETTING_MISSING":
      return `the test did not give ${detail.setting}`;
    case "SCENE_INVALID":
      return `the scene cannot be acted: ${detail.scene}`;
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
  constructor(detail: FakeFaultDetail) {
    super(faultMessage(detail));
    this.code = detail.code;
  }
}
