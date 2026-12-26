import type { Readable } from "node:stream";

/** 출력을 상한까지만 모은다. 정확히 상한이면 넘은 것이 아니다. 넘은 뒤도 계속 읽어 버려 프로그램이 막히지 않는다. */
export function collectOutput(
  stream: Readable,
  maxBytes: number,
  onExcess: () => void = () => {}
) {
  const chunks: Buffer[] = [];
  let size = 0;
  let excess = false;
  stream.on("data", (chunk: Buffer) => {
    const room = maxBytes - size;
    if (chunk.length > room) {
      if (room > 0) chunks.push(chunk.subarray(0, room));
      size = maxBytes;
      excess = true;
      onExcess();
      return;
    }
    chunks.push(chunk);
    size += chunk.length;
  });
  const closed = new Promise<void>((resolve) => stream.once("close", resolve));
  return {
    closed,
    bytes: () => Buffer.concat(chunks),
    excess: () => excess,
  };
}
