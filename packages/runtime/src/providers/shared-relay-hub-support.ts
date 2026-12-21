import { afterAll, beforeAll, beforeEach } from "vitest";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { runSuiteSetup } from "@babojubot/process/testing";
import type { OpenRelay, RelayHub } from "./relay.ts";
import { attachedRelayHub, type FixedToolsEnd } from "./test-support.ts";
import { recordRelayDrained, relayDrained } from "./users-ended.ts";

type SharedRelayHubCode =
  | "NOT_PREPARED"
  | "OUTSIDE_TEST"
  | "FIXED_POLICY"
  | "LEFT_OPEN"
  | "EARLIER_TEST_LEFT_OPEN";

function sharedRelayHubMessage(code: SharedRelayHubCode, open: number) {
  switch (code) {
    case "NOT_PREPARED":
      return "the shared relay hub is not prepared yet";
    case "OUTSIDE_TEST":
      return "a relay of the shared hub is opened only inside a test that borrowed it";
    case "FIXED_POLICY":
      return "the shared relay hub keeps its fixed policy and is closed only at the end of its file";
    case "LEFT_OPEN":
      return `the test left ${open} relay(s) of the shared hub open`;
    case "EARLIER_TEST_LEFT_OPEN":
      return "an earlier test left a relay of the shared hub open, so no later test borrows it";
  }
}

export class SharedRelayHubFailure extends Error {
  readonly code: SharedRelayHubCode;
  readonly open: number | undefined;
  constructor(code: SharedRelayHubCode, open?: number) {
    super(sharedRelayHubMessage(code, open ?? 0));
    this.name = "SharedRelayHubFailure";
    this.code = code;
    this.open = open;
  }
}

/**
 * 고정 정책(연구 목적지 없음·조직 도구 404)의 hub 하나를 여러 시험이 빌린다. 시험마다 연 중계를 세고, 시험의 정리 끝에 그 중계가
 * 모두 닫혔는지 그 자리에서 본다(정리 길이에 더하지 않는다). 하나라도 남으면 그 시험이 실패하고 뒤 시험은 hub를 빌리지 못한다.
 */
export function relayHubShare(toolsEnd: FixedToolsEnd = "promise") {
  let real: RelayHub | undefined;
  let lent: Set<{ closed: boolean }> | undefined;
  let dirty = false;
  const fixed = () => new SharedRelayHubFailure("FIXED_POLICY");
  const hub: RelayHub = {
    attach: () => {
      throw fixed();
    },
    revalidate: () => Promise.reject(fixed()),
    close: () => Promise.reject(fixed()),
    open: (input): OpenRelay => {
      if (!real) throw new SharedRelayHubFailure("NOT_PREPARED");
      if (!lent) throw new SharedRelayHubFailure("OUTSIDE_TEST");
      const relay = real.open(input);
      const opened = { closed: false };
      lent.add(opened);
      const lentRelay: OpenRelay = {
        ...relay,
        close: () =>
          relay.close().then(() => {
            opened.closed = true;
          }),
      };
      // 빌려준 중계는 실제 중계와 같은 끝을 알린다.
      recordRelayDrained(lentRelay, relayDrained(relay));
      return lentRelay;
    },
  };
  return {
    hub,
    /** 실제 hub를 그 소유자가 쥔다: 소유자의 정리가 hub를 닫아 그 끝을 확인한다. */
    prepare: async (owner: Pick<TieredOwner, "acquire" | "within">) => {
      real = attachedRelayHub(owner, toolsEnd);
    },
    /** 시험의 소유자에 맨 먼저 맡겨, 그 시험의 다른 정리가 다 끝난 뒤 남은 중계를 본다. */
    begin: (owner: Pick<TieredOwner, "restore">) => {
      if (dirty) throw new SharedRelayHubFailure("EARLIER_TEST_LEFT_OPEN");
      const mine = new Set<{ closed: boolean }>();
      lent = mine;
      owner.restore(() => {
        lent = undefined;
        const open = [...mine].filter(({ closed }) => !closed).length;
        if (open === 0) return;
        dirty = true;
        throw new SharedRelayHubFailure("LEFT_OPEN", open);
      }, "the check of the shared relay hub");
    },
  };
}

function borrowedHub(
  folders: Pick<TieredOwner, "restore">,
  toolsEnd: FixedToolsEnd
) {
  const share = relayHubShare(toolsEnd);
  let close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    close = await runSuiteSetup((owner) => share.prepare(owner));
  });
  beforeEach(() => {
    share.begin(folders);
  });
  afterAll(async () => {
    await close?.();
  });
  return share.hub;
}

/**
 * 이 파일의 시험이 함께 빌리는 relay hub. 파일 준비에서 얻어 파일 끝에 닫고, 시험마다 그 시험이 연 중계가 다 닫혔는지 본다.
 * 시험의 티어 소유자(`testFolders({ tier })`)를 만든 뒤에 부른다: 시험마다의 확인이 그 소유자의 회차에 맡겨진다.
 */
export function sharedRelayHub(folders: Pick<TieredOwner, "restore">) {
  return borrowedHub(folders, "promise");
}

/** 도구 hook이 Promise를 돌려주지 않아(서버의 express 앱처럼) 중계가 쓴 쪽의 끝을 모르는 길을 시험할 때만 쓴다. */
export function sharedRelayHubWithoutToolsEnd(
  folders: Pick<TieredOwner, "restore">
) {
  return borrowedHub(folders, "none");
}
