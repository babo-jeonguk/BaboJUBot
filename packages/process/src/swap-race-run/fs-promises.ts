// `node:fs/promises`의 대역(`hooks.ts`가 잇는다). 파일 작업 앞뒤를 알리는 것 말고는 진짜 그대로다.
import * as real from "node:fs/promises";
import { reported } from "./operations.ts";

export * from "node:fs/promises";

export const link = reported("link", real.link);
export const lstat = reported("lstat", real.lstat);
export const readdir = reported("readdir", real.readdir);
export const readlink = reported("readlink", real.readlink);
export const rename = reported("rename", real.rename);
export const stat = reported("stat", real.stat);
export const unlink = reported("unlink", real.unlink);

const opened = reported("open", real.open);
export const open: typeof real.open = async (...args) => {
  const handle = await opened(...args);
  const handleStat = reported("handle.stat", handle.stat.bind(handle));
  return new Proxy(handle, {
    get(target, key) {
      if (key === "stat") return handleStat;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function"
        ? (value.bind(target) as unknown)
        : value;
    },
  });
};

export default {
  ...real,
  link,
  lstat,
  open,
  readdir,
  readlink,
  rename,
  stat,
  unlink,
};
