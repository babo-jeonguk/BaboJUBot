import { continueAfterFailure, isThenable } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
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
        report(() =>
          diagnostic(
            "error",
            "workspace.preparation-failed",
            "an organization folder could not be prepared; the next run assembly tries again",
            { fields: { organizationId: id }, cause: error }
          )
        );
      }
  if (events.length)
    void bestEffort(
      () => hub.publish(...events),
      (error) =>
        diagnostic(
          "error",
          "after-commit.publish-failed",
          "publishing events failed; the saved result stands",
          { fields: { eventIds: events.map((e) => e.id) }, cause: error }
        )
    );
  if (settingsChanged)
    void bestEffort(
      () => hub.publishSettingsChanged(),
      (error) =>
        diagnostic(
          "error",
          "after-commit.settings-signal-failed",
          "signalling a settings change failed; the saved result stands",
          { cause: error }
        )
    );
  if (cancellation)
    void bestEffort(
      () => dispatcher.cancel(cancellation),
      (error) =>
        diagnostic(
          "error",
          "after-commit.cancel-failed",
          "cancelling runs failed; the saved result stands",
          { fields: { runIds: cancellation.runIds }, cause: error }
        )
    );
  if (resumedOrganizationId)
    await bestEffort(
      () => dispatcher.kickOrganization(resumedOrganizationId),
      kickFailed({ organizationId: resumedOrganizationId })
    );
  for (const agentId of woken ?? [])
    void bestEffort(() => dispatcher.kick(agentId), kickFailed({ agentId }));
  for (const provider of providersFreed ?? [])
    await bestEffort(
      () => dispatcher.kickProvider(provider),
      kickFailed({ provider })
    );
}

const kickFailed =
  (
    waiting:
      { organizationId: string } | { agentId: string } | { provider: string }
  ) =>
  (error: unknown) =>
    diagnostic(
      "error",
      "after-commit.kick-failed",
      "waking waiting agents failed; the saved result stands",
      { fields: waiting, cause: error }
    );

/** 저장은 이미 끝났으므로 실패를 호출자에게 넘기지 않는다. */
function bestEffort(
  effect: () => void | Promise<void>,
  onFailure: (error: unknown) => void
): void | Promise<void> {
  const failed = (error: unknown) => report(() => onFailure(error));
  try {
    const pending = effect();
    if (isThenable(pending))
      return Promise.resolve(pending).then(undefined, failed);
  } catch (error) {
    failed(error);
  }
}

function report(write: () => void): void {
  continueAfterFailure(
    () => write(),
    (error) => {
      diagnostic(
        "warn",
        "after-commit.report-failed",
        "a diagnostic could not be written",
        { cause: error }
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
