import { randomUUID } from "node:crypto";
import { present } from "@babojubot/contracts/testing";
import {
  storedEventIds,
  storedRows,
  type StoredRows,
} from "@babojubot/db/testing";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { expect } from "vitest";
import { z } from "zod";
import type { ServedTest } from "./support.ts";

// 진입점마다 거부를 보는 표(`tool-refusals.test.ts`, `owner-refusals.test.ts`)가 함께 쓰는 것: 표본 입력의 ID 자리를 바꾸기, 답이 담은 기록, 거부 앞뒤의 저장, 알린 Event.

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

/** 표본에서 기록을 가리키는 자리와 그 기록의 이름. 이름이 준비한 기록의 것인지는 찾을 때(`idOf`) 본다. */
type Ref = { at: string; name: string };

const inside = (at: string, key: string) => (at ? `${at}.${key}` : key);

/** 값의 끝들. 자리는 점으로 이은 칸 이름이고 배열의 원소는 그 번호다. */
function leavesOf(value: unknown, at = ""): { at: string; leaf: unknown }[] {
  if (value instanceof RecordRef || typeof value !== "object" || value === null)
    return [{ at, leaf: value }];
  return Object.entries(value).flatMap(([key, inner]) =>
    leavesOf(inner, inside(at, key))
  );
}

/** 표본에서 기록을 가리키는 자리들. */
export const refsIn = (sample: unknown): Ref[] =>
  leavesOf(sample).flatMap(({ at, leaf }) =>
    leaf instanceof RecordRef ? [{ at, name: String(leaf.name) }] : []
  );

/** 표본에 기록이 아니라 글로 적은 ID의 자리들. 이 자리는 다른 조직의 기록으로 바꿔 부르지 못하므로 없어야 한다. */
export const plainIdsIn = (sample: unknown): string[] =>
  leavesOf(sample).flatMap(({ at, leaf }) =>
    z.guid().safeParse(leaf).success ? [at] : []
  );

/** 표본의 기록 자리마다 `idAt`이 준 ID를 넣은 실제 입력. */
export function filled(
  sample: unknown,
  idAt: (ref: Ref) => string,
  at = ""
): unknown {
  if (sample instanceof RecordRef)
    return idAt({ at, name: String(sample.name) });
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

type Inner = z.core.JSONSchema.JSONSchema | boolean;

/** 계약이 UUID만 받는 칸들. 배열의 원소는 `[]`다. */
export function idFieldsOf(schema: z.ZodType): string[] {
  const walk = (node: Inner, at: string): string[] =>
    typeof node === "boolean"
      ? []
      : [
          ...(node.format === "uuid" ? [at] : []),
          ...Object.entries(node.properties ?? {}).flatMap(([key, value]) =>
            walk(value, inside(at, key))
          ),
          ...[node.items ?? []]
            .flat()
            .flatMap((item) => walk(item, inside(at, "[]"))),
          ...[
            ...(node.anyOf ?? []),
            ...(node.oneOf ?? []),
            ...(node.allOf ?? []),
          ].flatMap((option) => walk(option, at)),
        ];
  const root = z.toJSONSchema(schema, { io: "input", reused: "inline" });
  return [...new Set(walk(root, ""))];
}

/** 준비한 기록 가운데 그 이름의 ID. */
const idOf = (records: Readonly<Record<string, string>>, name: string) =>
  present(records[name], `the prepared record ${name}`);

/**
 * 이 조직에 없는 기록을 가리키는 요청들. 자리마다 그 자리만 다른 조직의 같은 이름 기록이나 없는 기록으로 바꾼다. 기록이 둘 이상이면 모두 같은 다른
 * 조직의 것인 요청도 있다: 서로 맞는 기록이라 조직을 견주어야만 거절된다. `address`는 부르는 조직을 가리키는 이름이다.
 */
export function strangers<N extends string>(
  sample: unknown,
  own: Record<N, string>,
  foreign: Record<N, string>,
  address?: N
): { what: string; input: unknown }[] {
  const refs = refsIn(sample);
  const together = refs.filter(({ name }) => name !== address).length > 1;
  return [
    ...refs.flatMap(({ at, name }) =>
      [
        { what: `another organization's ${at}`, id: idOf(foreign, name) },
        { what: `an unknown ${at}`, id: randomUUID() },
      ].map(({ what, id }) => ({
        what,
        input: filled(sample, (ref) =>
          ref.at === at ? id : idOf(own, ref.name)
        ),
      }))
    ),
    ...(together
      ? [
          {
            what: "only another organization's records",
            input: filled(sample, ({ name }) =>
              idOf(name === address ? own : foreign, name)
            ),
          },
        ]
      : []),
  ];
}

/** 답의 계약에 기록의 ID가 없다. */
export const namesNoRecord = "names no record";
/** 읽기의 답에 반드시 있어야 하는 자기 기록. */
export type Shown<N extends string> =
  readonly [N, ...N[]] | typeof namesNoRecord;

/** 답이 `shows`의 자기 기록을 모두 담고, 다른 조직의 것(`foreign`: 기록의 ID와 그 조직만의 글)은 글 속에도 담지 않는다. */
export function expectShown<N extends string>(
  what: string,
  answer: unknown,
  shows: Shown<N> | readonly [],
  own: Record<N, string>,
  foreign: readonly string[]
) {
  const values = new Set(leavesOf(answer).map(({ leaf }) => leaf));
  const text = JSON.stringify(answer);
  expect({
    what,
    missing:
      shows === namesNoRecord
        ? []
        : shows.filter((name) => !values.has(own[name])),
    foreign: foreign.filter((part) => text.includes(part)),
  }).toEqual({ what, missing: [], foreign: [] });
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
