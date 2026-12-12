import { settled } from "@babojubot/contracts";

/** 한 서버 프로세스 안의 차례다: 제품 폴더(`BABOJUBOT_HOME`)는 서버 하나가 쓴다. */
const turns = new Map<string, Promise<unknown>>();
export function oneAtATime<T>(key: string, task: () => Promise<T>): Promise<T> {
  const next: Promise<T> = settled(turns.get(key) ?? Promise.resolve())
    .then(task)
    .finally(() => {
      if (turns.get(key) === next) turns.delete(key);
    });
  turns.set(key, next);
  return next;
}
