import type { ModelOption } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { ProtocolRejection } from "./json-rpc-connection.ts";
import { ModelListFailure } from "./model-list-failure.ts";

type Program = {
  close: () => void;
  done: Promise<{
    ended: boolean;
    leftOutside?: true;
    causes: readonly string[];
  }>;
};

const cancelled = (name: string) =>
  new ModelListFailure({ code: "ABORTED" }, `${name} model probe aborted`);

export function refuseCancelled(name: string, signal: AbortSignal) {
  if (signal.aborted) throw cancelled(name);
}

const withoutPeerText = (name: string, error: unknown) =>
  error instanceof ProtocolRejection
    ? new ModelListFailure(
        { code: "REJECTED", rpcCode: error.rpcCode },
        `${name} model probe rejected (code ${error.rpcCode ?? "unknown"})`
      )
    : error;

/**
 * 띄운 프로그램 하나에 모델 목록을 묻고, 답과 정리를 따로 판정한다. 첫 실패는 난 순간에 정해지고 뒤의 일이 덮지 않는다.
 * `ask`가 돌려준 함수는 프로그램의 출력이 끝난 뒤에 부른다.
 */
export async function readModelList<P extends Program>(
  name: string,
  signal: AbortSignal,
  open: () => P,
  ask: (program: P) => Promise<() => ModelOption[]>
): Promise<ModelOption[]> {
  refuseCancelled(name, signal);
  const program = open();
  const stopped = Promise.withResolvers<never>();
  const cancel = () => {
    // 닫기가 답을 끝내기 전에 까닭을 먼저 정한다.
    stopped.reject(cancelled(name));
    program.close();
  };
  signal.addEventListener("abort", cancel, { once: true });
  const list = async () => {
    let read: () => ModelOption[];
    try {
      read = await Promise.race([stopped.promise, ask(program)]);
    } finally {
      program.close();
      await program.done;
      signal.removeEventListener("abort", cancel);
    }
    refuseCancelled(name, signal);
    return read();
  };
  const [listed] = await Promise.allSettled([list()]);
  const { ended, leftOutside, causes } = await program.done;
  const left = ended
    ? undefined
    : new ModelListFailure(
        { code: "CLEANUP_FAILED", causes },
        `${name} model probe cleanup failed (${causes.join(", ") || "cleanup_unconfirmed"})`
      );
  switch (listed.status) {
    case "fulfilled":
      // 실행이 이미 남은 것을 알리고 접수했다.
      if (left && !leftOutside) throw left;
      return listed.value;
    case "rejected":
      if (left)
        diagnostic(
          "warn",
          "provider.model-probe-not-ended",
          "the program of a model list probe was not confirmed ended",
          { fields: { provider: name, causes }, cause: left }
        );
      throw withoutPeerText(name, listed.reason);
  }
}
