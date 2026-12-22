import { settled } from "@babojubot/contracts";
import type { RelayGrant } from "./credential-relay.ts";
import type { OpenRelay } from "./relay.ts";

// 패키지 안에서만 읽는다. 공개 입구로 내보내면 내부 신호가 공개 결과·형에 섞인다.
const grants = new WeakMap<RelayGrant, Promise<void>>();
const relays = new WeakMap<OpenRelay, Promise<RelayEnd>>();
const runs = new WeakMap<object, Promise<void>>();

type Evidence = "confirmed" | "unknown";

/** 증거를 모두 받은 뒤, 하나라도 모르면 전체의 끝까지 기다린다. 전체의 실패는 원래 읽는 쪽이 받으므로 여기서는 끝만 본다. */
function endFromEvidence(
  whole: Promise<unknown>,
  proofs: readonly Promise<Evidence>[]
): Promise<void> {
  return Promise.all(proofs).then(async (results) => {
    if (results.every((each) => each === "confirmed")) return;
    await settled(whole);
  });
}

const relayEvidence = (relay: OpenRelay | undefined): Promise<Evidence> =>
  relay === undefined
    ? Promise.resolve("confirmed")
    : relayDrained(relay).then((end) =>
        end === "drained" ? "confirmed" : "unknown"
      );

export type ProcessUse = {
  stopped: boolean;
  outputClosed: boolean;
  frames: Promise<unknown>;
};

/**
 * 실행 시도 하나의 쓰는 쪽 끝을 단다. `finishing`은 끝맺음이 정한 증거다(트리 끄기·출력 닫힘·마지막 프레임 차례).
 * 전체(`run.done`)가 끝날 때까지 증거가 없으면 그 자리만 모름으로 본다. 중계의 증거는 따로 끝까지 본다.
 */
export function recordProcessUsers(
  run: { done: Promise<unknown> },
  relay: OpenRelay | undefined,
  finishing: Promise<ProcessUse>
): void {
  const local = Promise.race([
    finishing,
    settled(run.done).then(() => undefined),
  ]).then(async (use): Promise<Evidence> => {
    if (use === undefined) return "unknown";
    await settled(use.frames);
    return use.stopped && use.outputClosed ? "confirmed" : "unknown";
  });
  runs.set(run, endFromEvidence(run.done, [relayEvidence(relay), local]));
}

export function recordRunUsers(run: object, ended: Promise<void>) {
  runs.set(run, ended);
}

/**
 * 내부 전용: 실행 시도가 설비를 더 쓰지 않게 된 때. 중계를 닫고 그 중계가 시작한 일이 끝나고, 트리 끄기 시도가 끝나고, 출력이
 * 닫히고, 받은 프레임의 처리가 다 끝난 뒤다. 컨테이너 지우기는 기다리지 않는다. 중계의 끝을 모르면 실행 시도의 끝(`done`)과 같다.
 * 공개 결과에 섞지 않는다.
 */
export function usersEnded(run: object): Promise<void> {
  const ended = runs.get(run);
  if (!ended) throw new TypeError("not a run attempt started by startProcess");
  return ended;
}

/** `unknown`이면 끝을 알 수 없는 일이 남았을 수 있어, 그 중계를 쓴 쪽은 끝남을 앞당기지 않는다. */
export type RelayEnd = "drained" | "unknown";

export function recordGrantDrained(grant: RelayGrant, drained: Promise<void>) {
  grants.set(grant, drained);
}

export function recordRelayDrained(relay: OpenRelay, end: Promise<RelayEnd>) {
  relays.set(relay, end);
}

/** 거둔 권한으로 시작된 요청의 일(원본 읽기·상류 답 넘기기)이 다 끝난 때. 거두기 전에는 끝나지 않는다. */
export function grantDrained(grant: RelayGrant): Promise<void> {
  const drained = grants.get(grant);
  if (!drained) throw new TypeError("not a grant issued by a credential relay");
  return drained;
}

/** 닫기가 끝난 뒤, 중계가 시작한 조회와 도구 요청의 일까지 끝난 때. 닫기 전에는 끝나지 않는다. */
export function relayDrained(relay: OpenRelay): Promise<RelayEnd> {
  const end = relays.get(relay);
  if (!end) throw new TypeError("not a relay opened by a relay hub");
  return end;
}

/** 호출 하나의 쓰는 쪽. 시작할 수 있는 마지막 실행 시도·권한을 단 뒤 `close`한다. 닫은 뒤에는 달지 않는다. */
export type CallUsers = {
  add(ended: Promise<unknown>): void;
  close(): void;
};

type CallRecord = {
  users: CallUsers;
  added: Promise<unknown>[];
  closed: Promise<void>;
  ended?: Promise<void>;
};
const calls = new WeakMap<object, CallRecord>();

/** 제품 쪽: 그 호출의 제어 객체에 쓰는 쪽을 단다. 같은 제어 객체면 같은 기록이다. */
export function callUsers(control: object): CallUsers {
  const known = calls.get(control);
  if (known) return known.users;
  const added: Promise<unknown>[] = [];
  const closed = Promise.withResolvers<void>();
  let open = true;
  const users: CallUsers = {
    add(ended) {
      if (!open)
        throw new TypeError("a user was added after its call was closed");
      added.push(ended);
    },
    close() {
      if (!open) return;
      open = false;
      closed.resolve();
    },
  };
  calls.set(control, { users, added, closed: closed.promise });
  return users;
}

/**
 * 제품 쪽: 호출을 시작하자마자(첫 기다림 전에) 기록을 만들고, 어느 길로 끝나든 닫는다. 시작할 수 있는 마지막 실행 시도를 단 곳에서는
 * 더 일찍 닫는다.
 */
export async function gatheringUsers<T>(
  control: object,
  run: (users: CallUsers) => Promise<T>
): Promise<T> {
  const users = callUsers(control);
  try {
    return await run(users);
  } finally {
    users.close();
  }
}

/**
 * 도움 쪽: 닫혔고 단 것이 모두 끝난 때. 단 신호가 거절되면 그 원인으로 거절한다. 기록이 없으면 없다.
 * 읽는 쪽이 있을 때만 만든다: 아무도 읽지 않는 제품 실행에 받을 이 없는 거절을 남기지 않는다.
 */
export function callUsersEnded(control: object): Promise<void> | undefined {
  const record = calls.get(control);
  if (!record) return undefined;
  // 닫힌 뒤에는 더 달리지 않으므로 그때 단 것만 기다리면 된다.
  record.ended ??= record.closed.then(async () => {
    await Promise.all(record.added);
  });
  return record.ended;
}

const callEnds = new WeakMap<Promise<unknown>, Promise<void>>();

/**
 * 격리 검사 하나를 시작하고 그 쓰는 쪽 끝을 돌려받은 Promise에 단다. `opened`는 중계를 연 자리에서 한 번만 부른다.
 * 부르기 전에 검사가 끝났으면 검사의 끝만 본다. 두 번 부르거나 끝난 뒤 부르면 오용이다.
 */
export function trackProbeUsers<T>(
  start: (
    opened: (relay: OpenRelay, clientStopped: Promise<boolean>) => void
  ) => Promise<T>
): Promise<T> {
  const slot = Promise.withResolvers<
    { relay: OpenRelay; clientStopped: Promise<boolean> } | undefined
  >();
  let state: "open" | "published" | "sealed" = "open";
  const opened = (relay: OpenRelay, clientStopped: Promise<boolean>) => {
    if (state !== "open")
      throw new TypeError(
        "the probe's relay was published twice or after the probe ended"
      );
    state = "published";
    slot.resolve({ relay, clientStopped });
  };
  const running = start(opened);
  void settled(running).then(() => {
    if (state === "open") {
      state = "sealed";
      slot.resolve(undefined);
    }
  });
  callEnds.set(
    running,
    slot.promise.then((use) =>
      use === undefined
        ? settled(running)
        : endFromEvidence(running, [
            relayEvidence(use.relay),
            use.clientStopped.then((stopped): Evidence =>
              stopped ? "confirmed" : "unknown"
            ),
          ])
    )
  );
  return running;
}

/** 제품 쪽: 제어 객체가 없는 호출은 그 호출이 돌려준 Promise에 쓰는 쪽의 끝을 단다. */
export function recordCallUsers(
  call: Promise<unknown>,
  ended: Promise<void>
): void {
  callEnds.set(call, ended);
}

/** 도움 쪽: 호출이 돌려준 Promise에 단 쓰는 쪽의 끝. 달지 않았으면 없다. */
export function usersEndedOf(
  call: Promise<unknown>
): Promise<void> | undefined {
  return callEnds.get(call);
}
