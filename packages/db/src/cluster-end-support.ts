// Playwright와 node:test도 쓰므로 vitest를 가져오지 않는다.
import fs from "node:fs";
import path from "node:path";
import { openedPipeWriters, openPipeReader } from "@babojubot/files";
import {
  endSeen,
  logName,
  lookAtLog,
  pipeOf,
  type ClusterEnd,
} from "./cluster-end.ts";

/** 폴더가 지워져도 보는 끝. `close`로 놓는다. */
export type OpenClusterEnd = { look: () => ClusterEnd; close: () => void };

/**
 * cluster가 있는 동안 그 증거를 연다. 없으면 던진다. Windows는 로그를 열어 두면 폴더를 지우지 못하게 되므로 볼 때마다 보며, 쥔 로그는
 * 지워지지 않으므로 지워진 폴더는 끝난 것이다.
 */
export function openClusterEnd(dataDir: string): OpenClusterEnd {
  if (process.platform === "win32") {
    fs.statSync(path.join(dataDir, logName));
    return { look: () => lookAtLog(dataDir), close: () => {} };
  }
  const opened = openPipeReader(pipeOf(dataDir));
  return {
    look: () => endSeen(openedPipeWriters(opened), dataDir),
    close: () => fs.closeSync(opened),
  };
}
