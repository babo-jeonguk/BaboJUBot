import { randomUUID } from "node:crypto";
import {
  storedEventIds,
  storedRows,
  type StoredRows,
} from "@babojubot/db/testing";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { expect } from "vitest";
import { z } from "zod";
import type { ServedTest } from "./support.ts";

// 진입점마다 거부를 보는 표(`tool-refusals.test.ts`)가 함께 쓰는 것: 표본 입력에서 ID 자리를 하나씩 바꾸기, 거부 앞뒤의 저장, 알린 Event.

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 거부 앞뒤의 저장을 한 번 읽기까지. */
    REFUSALS_STORAGE_READ: Record<string, never>;
  }
}

/** 표본 입력에서 조직의 기록을 가리키는 자리. `name`은 그 조직에 준비한 기록의 이름이다. */
export class RecordRef<N extends string> {
  readonly name: N;
  constructor(name: N) {
    this.name = name;
  }
}

/** 입력 `T`의 표본. 글 자리에는 값 대신 조직의 기록을 적을 수 있다. */
export type Sample<T, N extends string> = T extends string
  ? T | RecordRef<N>
  : T extends readonly (infer I)[]
    ? readonly Sample<I, N>[]
    : T extends object
      ? { [K in keyof T]: Sample<T[K], N> }
      : T;

type Ref<N extends string> = { at: string; name: N };

const inside = (at: string, key: string) => (at ? `${at}.${key}` : key);

/** 표본에서 기록을 가리키는 자리들. 자리는 점으로 이은 칸 이름이고 배열의 원소는 그 번호다. */
export function refsIn<N extends string>(sample: unknown, at = ""): Ref<N>[] {
  if (sample instanceof RecordRef) return [{ at, name: sample.name as N }];
  if (typeof sample !== "object" || sample === null) return [];
  return Object.entries(sample).flatMap(([key, value]) =>
    refsIn<N>(value, inside(at, key))
  );
}

/** 표본의 기록 자리마다 `idAt`이 준 ID를 넣은 실제 입력. */
export function filled<N extends string>(
  sample: unknown,
  idAt: (ref: Ref<N>) => string,
  at = ""
): unknown {
  if (sample instanceof RecordRef) return idAt({ at, name: sample.name as N });
  if (Array.isArray(sample))
    return sample.map((value, i) => filled(value, idAt, inside(at, String(i))));
  if (typeof sample !== "object" || sample === null) return sample;
  return Object.fromEntries(
    Object.entries(sample).map(([key, value]) => [
      key,
      filled(value, idAt, inside(at, key)),
    ])
  );
}

/** 배열 원소의 번호를 뗀 자리. 계약의 자리(`idFieldsOf`)와 견준다. */
export const fieldOf = (at: string) => at.replace(/\.\d+(?=\.|$)/g, ".[]");

type JsonSchema = {
  format?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
};

/** 계약이 UUID만 받는 칸들. 배열의 원소는 `[]`다. */
export function idFieldsOf(schema: z.ZodType): string[] {
  const walk = (node: JsonSchema, at: string): string[] => [
    ...(node.format === "uuid" ? [at] : []),
    ...Object.entries(node.properties ?? {}).flatMap(([key, value]) =>
      walk(value, inside(at, key))
    ),
    ...(node.items ? walk(node.items, inside(at, "[]")) : []),
    ...[
      ...(node.anyOf ?? []),
      ...(node.oneOf ?? []),
      ...(node.allOf ?? []),
    ].flatMap((option) => walk(option, at)),
  ];
  const root = z.toJSONSchema(schema, {
    io: "input",
    reused: "inline",
  }) as JsonSchema;
  return [...new Set(walk(root, ""))];
}

/** 한 자리만 바꾼 요청 둘: 다른 조직의 같은 이름 기록과 없는 기록. 다른 자리는 모두 부른 조직의 기록이다. */
export function strangers<N extends string>(
  sample: unknown,
  own: Record<N, string>,
  foreign: Record<N, string>
): { what: string; input: unknown }[] {
  return refsIn<N>(sample).flatMap(({ at, name }) =>
    [
      { what: `another organization's ${at}`, id: foreign[name] },
      { what: `an unknown ${at}`, id: randomUUID() },
    ].map(({ what, id }) => ({
      what,
      input: filled<N>(sample, (ref) => (ref.at === at ? id : own[ref.name])),
    }))
  );
}

type RefusalOwner = Pick<TieredOwner, "step">;

export const readStored = (
  owner: RefusalOwner,
  t: ServedTest
): Promise<StoredRows> =>
  owner.step("REFUSALS_STORAGE_READ", () => storedRows(t.db));

/**
 * 모든 조직의 Event를 구독한다. `expectAnnounced`는 그 뒤 저장된 Event가 빠짐과 덤 없이 한 번씩 왔는지 본다. 두 때 모두 서버가 하는 일이
 * 없어야 한다.
 */
export async function announcedEvents(owner: RefusalOwner, t: ServedTest) {
  const ids = () =>
    owner.step("REFUSALS_STORAGE_READ", () => storedEventIds(t.db));
  const stream = await t.subscribe({ kind: "all" });
  const before = new Set(await ids());
  return {
    expectAnnounced: async () => {
      const stored = (await ids()).filter((id) => !before.has(id));
      const { events } = await stream.received();
      expect(events.map(({ id }) => id).sort((a, b) => a - b)).toEqual(stored);
    },
  };
}
