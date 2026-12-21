// 파일 대역(`vi.mock("node:fs/promises")`) factory가 불러오는 도움이라 node:fs/promises에 닿는 모듈을 값으로 불러오지 않는다.
import { readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

/** 제품은 확인한 폴더 handle을 거친 경로(`/proc/self/fd/<n>/…`)로도 다루므로 그 경로는 handle이 붙든 폴더의 경로로 바꿔 본다. `folder`는 `realpath`로 준다. */
export function insideFolder(folder: string, file: string): boolean {
  const handle = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(file);
  const spelled = handle
    ? readlinkSync(`/proc/self/fd/${handle[1]}`) + (handle[2] ?? "")
    : file;
  const relative = path.relative(folder, spelled);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

/** 대역이 받은 경로가 handle을 거친 경로나 링크 뒤 임시 폴더(macOS `/var` → `/private/var`)여도 handle이 닫힌 뒤 시험의 폴더와 견줄 수 있게 남긴다. 폴더가 있어야 한다. */
export function realPlace(file: string): string {
  return path.join(realpathSync(path.dirname(file)), path.basename(file));
}
