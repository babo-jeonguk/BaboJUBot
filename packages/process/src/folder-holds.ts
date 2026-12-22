import path from "node:path";

/**
 * 놓인 곳(`place`)이 폴더 자체이거나 그 안인가. 위로 나가는 칸은 `..` 하나이거나 `..`와 구분자로 시작하고, 이름이 `..`로
 * 시작하는 칸(`..cache`)은 안이다. 다른 드라이브는 `relative`가 절대 경로로 답한다.
 */
export function folderHolds(
  folder: string,
  place: string,
  paths: path.PlatformPath = path
): boolean {
  const relative = paths.relative(folder, place);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${paths.sep}`) &&
      !paths.isAbsolute(relative))
  );
}
