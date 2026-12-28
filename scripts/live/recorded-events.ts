import { LiveCheckFailure } from "./live-check-failure.ts";

/** 녹음한 SSE 흐름의 이벤트. 끝나지 않은 마지막 조각은 녹음이 멈춘 자리라 버리고, 끝난 이벤트를 읽지 못하면 거절한다. */
export function recordedEvents(recording: string, text: string): unknown[] {
  return text
    .split("\n\n")
    .slice(0, -1)
    .flatMap((block, event) => {
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data) return [];
      try {
        const parsed: unknown = JSON.parse(data);
        return [parsed];
      } catch (error) {
        throw new LiveCheckFailure(
          { code: "RECORDED_EVENT_UNREADABLE", recording, event },
          { cause: error }
        );
      }
    });
}
