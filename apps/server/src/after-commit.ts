import {
  continueAfterFailure,
  failureCode,
  isThenable,
} from "@babojubot/contracts";
import type { AfterCommit, Stored } from "@babojubot/db";
import type { RunDispatcher } from "./dispatcher.ts";
import type { EventHub } from "./event-hub.ts";

export type AfterCommitDeps = {
  ensureWorkspace?: (organizationId: string) => Promise<unknown>;
  hub: Pick<EventHub, "publish" | "publishSettingsChanged">;
  dispatcher: Pick<
    RunDispatcher,
    "cancel" | "kickOrganization" | "kick" | "kickProvider"
  >;
};

/** 촉진은 첫 조회까지만 기다린다. 촉진된 실행 시도까지 기다리면 실행 시도 종료 경로가 자기 처리를 기다리며 막힌다. */
export async function applyAfterCommit(
  { hub, dispatcher, ensureWorkspace }: AfterCommitDeps,
  {
    events,
    cancellation,
    resumedOrganizationId,
    woken,
    settingsChanged,
    providersFreed,
  }: AfterCommit
): Promise<void> {
  if (ensureWorkspace)
    for (const id of new Set(
      events
        .filter((e) =>
          ["organization.created", "worker.added", "approval.decided"].includes(
            e.type
          )
        )
        .map((e) => e.organizationId)
    ))
      try {
        await ensureWorkspace(id);
      } catch (error) {
        report(
          `[workspace] folder preparation failed for organization ${id}; the next run assembly will retry (${failureCode(error)})`
        );
      }
  if (events.length)
    void bestEffort(`publishing events ${events.map((e) => e.id)}`, () =>
      hub.publish(...events)
    );
  if (settingsChanged)
    void bestEffort("signalling a settings change", () =>
      hub.publishSettingsChanged()
    );
  if (cancellation)
    void bestEffort(`cancelling runs ${cancellation.runIds}`, () =>
      dispatcher.cancel(cancellation)
    );
  if (resumedOrganizationId)
    await bestEffort(
      `kicking resumed organization ${resumedOrganizationId}`,
      () => dispatcher.kickOrganization(resumedOrganizationId)
    );
  for (const agentId of woken ?? [])
    void bestEffort(`kicking agent ${agentId}`, () => dispatcher.kick(agentId));
  for (const provider of providersFreed ?? [])
    await bestEffort(`kicking agents waiting for provider ${provider}`, () =>
      dispatcher.kickProvider(provider)
    );
}

/** 저장은 이미 끝났으므로 실패를 호출자에게 넘기지 않는다. */
function bestEffort(
  what: string,
  effect: () => void | Promise<void>
): void | Promise<void> {
  const failed = (error: unknown) =>
    report(
      `[after-commit] ${what} failed; the saved result stands (${failureCode(error)})`
    );
  try {
    const pending = effect();
    if (isThenable(pending))
      return Promise.resolve(pending).then(undefined, failed);
  } catch (error) {
    failed(error);
  }
}

function report(line: string): void {
  continueAfterFailure(
    () => console.error(line),
    (error) => {
      process.stderr.write(
        `[after-commit] a diagnostic could not be written (${failureCode(error)})\n`
      );
    }
  );
}

export type Outcome<T, R extends string> =
  { kind: "ok"; value: T } | { kind: "refused"; reason: R };

export async function completeStored<T, R extends string>(
  deps: AfterCommitDeps,
  result: Stored<T, R>
): Promise<Outcome<T, R>> {
  if (result.kind === "refused") return result;
  await applyAfterCommit(deps, result.after);
  return { kind: "ok", value: result.value };
}
