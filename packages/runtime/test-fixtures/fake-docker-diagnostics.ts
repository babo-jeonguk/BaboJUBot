import { afterOutput } from "../../../scripts/exit-after-output.ts";

/** OS 오류의 code를 진단의 cause 값으로 고른다. */
function causeOf(error: unknown): string {
  if (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
  )
    return error.code;
  return String(error);
}

/** 대역 엔진이 다루지 않는 요청임을 한 줄 JSON 진단으로 알리고 64로 끝낸다. */
export async function refuseUnsupported(
  args: readonly string[]
): Promise<never> {
  process.stderr.write(
    JSON.stringify({ code: "FAKE_DOCKER_UNSUPPORTED", args }) + "\n"
  );
  process.exit(await afterOutput(64));
}

/** 대역 엔진의 상태 읽기 실패를 한 줄 JSON 진단으로 알리고 65로 끝낸다. */
export async function refuseUnreadableState(
  entry: string,
  error: unknown
): Promise<never> {
  process.stderr.write(
    JSON.stringify({
      code: "FAKE_DOCKER_STATE_UNREADABLE",
      entry,
      cause: causeOf(error),
    }) + "\n"
  );
  process.exit(await afterOutput(65));
}
