// 서버(workspace.ts)와 고정한 폴더에서 읽는 별도 프로세스(workspace-reader.ts)가 함께 쓰는 값. 읽는 프로세스는 이 파일과
// @babojubot/files, 끝내는 도움(@babojubot/process/after-output)만 가져온다(서버의 DB·실행 모듈을 싣지 않는다).
import { fileURLToPath } from "node:url";

export const identityFile = "workspace-identity.json";
export const identityMaxBytes = 4096;

export const readerExit = {
  changed: 3,
  notFile: 4,
  tooLarge: 5,
  hardLink: 6,
  identity: 7,
  notFound: 8,
  unreadable: 9,
  linkLoop: 10,
  failed: 11,
  outside: 12,
} as const;

/** 서버가 `node <이 파일> <인수 JSON>`으로 띄운다. */
export const pinnedReaderFile = fileURLToPath(
  new URL("./workspace-reader.ts", import.meta.url)
);
