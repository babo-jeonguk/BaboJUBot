import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CleanupNotice } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;

/** 남은 것 하나를 다시 확인한 답. */
export type Finding =
  /** 풀림을 확인했다. `found`는 그러면서 새로 알게 된 것이다. */
  | { kind: "resolved"; found?: readonly CleanupSubject[] }
  /** 아직 남아 있음을 확인했다. */
  | { kind: "still-left"; subject: CleanupSubject }
  | { kind: "unconfirmed"; cause: unknown };

export type CleanupSubject = {
  /** 같은 것은 어느 길로 알려져도 같은 값이다. 화면에 내보내지 않는다. */
  key: string;
  /** 없으면 화면에 낼 할 일이 없다. 다시 확인은 함께 한다. */
  target?: WithoutId<CleanupNotice>;
  recheck: () => Promise<Finding>;
};

/** 메모리에만 있다. 들어오는 길은 `accept`, 나가는 길은 다시 확인이 풀림을 확인한 것뿐이다. */
export class CleanupList {
  readonly #entries = new Map<
    string,
    { id: string; subject: CleanupSubject }
  >();
  readonly #listeners = new Set<() => void>();
  #checking: Promise<{ unconfirmed: string[] }> | undefined;

  notices(): CleanupNotice[] {
    return [...this.#entries.values()].flatMap(({ id, subject }) =>
      subject.target ? [{ id, ...subject.target }] : []
    );
  }

  /** 화면에 낼 것이 바뀔 때마다 부른다. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  accept(subject: CleanupSubject): void {
    this.#change(() => this.#put(subject));
  }

  /** 도는 다시 확인이 있으면 그 답을 함께 받는다. `unconfirmed`는 확인하지 못해 그대로 둔 안내다. */
  recheck(): Promise<{ unconfirmed: string[] }> {
    this.#checking ??= this.#recheckAll().finally(() => {
      this.#checking = undefined;
    });
    return this.#checking;
  }

  async #recheckAll() {
    const isSupervisor = ({ target }: CleanupSubject) =>
      target?.kind === "supervisor";
    const all = [...this.#entries.values()].map(({ subject }) => subject);
    // 실행이 남긴 것은 감독 실행기로 확인한다.
    const unconfirmed = [
      ...(await this.#recheckEach(all.filter(isSupervisor))),
      ...(await this.#recheckEach(all.filter((each) => !isSupervisor(each)))),
    ];
    return { unconfirmed };
  }

  async #recheckEach(subjects: readonly CleanupSubject[]) {
    const found = await Promise.all(
      subjects.map(async (subject) => ({
        subject,
        finding: await subject
          .recheck()
          .catch((cause: unknown): Finding => ({ kind: "unconfirmed", cause })),
      }))
    );
    const unconfirmed: string[] = [];
    this.#change(() => {
      for (const { subject, finding } of found) {
        const entry = this.#entries.get(subject.key);
        // 확인하는 사이에 새로 알려진 것이 이 답보다 새롭다.
        if (entry?.subject !== subject) continue;
        switch (finding.kind) {
          case "resolved":
            this.#entries.delete(subject.key);
            for (const each of finding.found ?? []) this.#put(each);
            break;
          case "still-left":
            this.#put(finding.subject);
            break;
          case "unconfirmed":
            if (subject.target) unconfirmed.push(entry.id);
            diagnostic(
              "warn",
              "cleanup.recheck-unconfirmed",
              "whether something a run left is gone could not be confirmed; it stays listed",
              {
                fields: { kind: subject.target?.kind },
                cause: finding.cause,
              }
            );
            break;
        }
      }
    });
    return unconfirmed;
  }

  #put(subject: CleanupSubject) {
    const id = this.#entries.get(subject.key)?.id ?? randomUUID();
    this.#entries.set(subject.key, { id, subject });
  }

  #change(change: () => void) {
    const before = this.notices();
    change();
    if (isDeepStrictEqual(before, this.notices())) return;
    for (const listener of this.#listeners) listener();
  }
}

/** 실행이 남긴 것은 이 컴퓨터의 것이라 서버 프로세스에 하나다. */
export const cleanupList = new CleanupList();
