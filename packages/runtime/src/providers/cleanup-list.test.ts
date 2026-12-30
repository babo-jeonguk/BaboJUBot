import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import { describe, expect, it, vi } from "vitest";
import { neverAborted, testFolders } from "@babojubot/process/testing";
import { watchDiagnostics } from "@babojubot/process/test-support";
import {
  CleanupList,
  type CleanupSubject,
  type Finding,
} from "./cleanup-list.ts";

const owner = testFolders({ tier: "quick" });

const container = (name: string) => ({
  kind: "container" as const,
  container: name,
});
/** 다시 확인할 때마다 `findings`를 차례로 답한다. */
function subject(
  key: string,
  findings: (Finding | (() => Promise<Finding>))[] = [],
  target: CleanupSubject["target"] = container(key)
) {
  const recheck = vi.fn(async (): Promise<Finding> => {
    const next = findings.shift();
    if (next === undefined)
      throw new TestEvidenceFailure({
        code: "UNEXPECTED_CALL",
        what: `one more check of ${key}`,
      });
    return typeof next === "function" ? next() : next;
  });
  return { key, target, recheck } satisfies CleanupSubject;
}
function listOf(...subjects: CleanupSubject[]) {
  const list = new CleanupList();
  for (const each of subjects) list.accept(each);
  const changed = vi.fn();
  list.subscribe(changed);
  return { list, changed };
}
/** `answer()`가 불릴 때까지 답하지 않는 다시 확인이다. */
function laterFinding(finding: () => Finding) {
  const gate = owner.gate();
  return {
    answer: () => gate.open(),
    finding: () => gate.wait(neverAborted).then(finding),
  };
}
const targets = (list: CleanupList) =>
  list.notices().map(({ id: _id, ...target }) => target);

describe("the cleanup list", () => {
  it("shows one notice for the same thing told twice, with what was told last", () => {
    const { list, changed } = listOf(subject("a"));
    const [first] = list.notices();
    list.accept(subject("a", [], container("a again")));
    expect(list.notices()).toEqual([
      { id: present(first, "the notice of a").id, ...container("a again") },
    ]);
    expect(changed).toHaveBeenCalledTimes(1);
    list.accept(subject("a", [], container("a again")));
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("drops only what a check confirmed to be resolved", async () => {
    const warned = watchDiagnostics(owner, "warn");
    const cause = Object.assign(new Error("no answer"), { code: "ENOENT" });
    const { list, changed } = listOf(
      subject("resolved", [{ kind: "resolved" }]),
      subject("left", [
        { kind: "still-left", subject: subject("left", [], container("now")) },
      ]),
      subject("unknown", [{ kind: "unconfirmed", cause }]),
      subject("thrown", [() => Promise.reject(cause)])
    );
    const [, , unknown, thrown] = list.notices();
    expect(await list.recheck()).toEqual({
      unconfirmed: [
        present(unknown, "the notice of unknown").id,
        present(thrown, "the notice of thrown").id,
      ],
    });
    expect(targets(list)).toEqual([
      container("now"),
      container("unknown"),
      container("thrown"),
    ]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(warned.seen()).toEqual(
      ["container", "container"].map((kind) => ({
        event: "cleanup.recheck-unconfirmed",
        fields: { kind },
        cause: "ENOENT",
      }))
    );
  });

  it("joins the checks asked for at the same time and starts a new one afterwards", async () => {
    const later = laterFinding(() => ({ kind: "still-left", subject: kept }));
    const kept: ReturnType<typeof subject> = subject("a", [
      later.finding,
      { kind: "resolved" },
    ]);
    const { list } = listOf(kept);
    const both = [list.recheck(), list.recheck()];
    later.answer();
    await Promise.all(both);
    expect(kept.recheck).toHaveBeenCalledTimes(1);
    await list.recheck();
    expect(kept.recheck).toHaveBeenCalledTimes(2);
    expect(list.notices()).toEqual([]);
  });

  it("checks the supervisor before what is checked with it", async () => {
    const later = laterFinding(() => ({ kind: "resolved" }));
    const supervisor = subject("supervisor", [later.finding], {
      kind: "supervisor",
      problem: "not_built",
    });
    const run = subject("run", [{ kind: "resolved" }]);
    const { list } = listOf(run, supervisor);
    const checking = list.recheck();
    expect(supervisor.recheck).toHaveBeenCalledTimes(1);
    expect(run.recheck).not.toHaveBeenCalled();
    later.answer();
    await checking;
    expect(supervisor.recheck).toHaveBeenCalledBefore(run.recheck);
    expect(list.notices()).toEqual([]);
  });

  it("checks what has no notice too, without telling that it stayed unknown", async () => {
    const quiet: CleanupSubject = {
      key: "quiet",
      recheck: vi
        .fn<CleanupSubject["recheck"]>()
        .mockResolvedValueOnce({ kind: "unconfirmed", cause: new Error("no") })
        .mockResolvedValueOnce({
          kind: "still-left",
          subject: subject("quiet"),
        }),
    };
    watchDiagnostics(owner, "warn");
    const { list, changed } = listOf(quiet);
    expect(await list.recheck()).toEqual({ unconfirmed: [] });
    expect(changed).not.toHaveBeenCalled();
    expect(list.notices()).toEqual([]);
    await list.recheck();
    expect(targets(list)).toEqual([container("quiet")]);
  });

  it("takes in what a check found while it resolved something else", async () => {
    const { list } = listOf(
      subject("folder", [{ kind: "resolved", found: [subject("record")] }])
    );
    await list.recheck();
    expect(targets(list)).toEqual([container("record")]);
  });

  it("keeps what was told during a check, not the older answer", async () => {
    const later = laterFinding(() => ({ kind: "resolved" }));
    const { list } = listOf(subject("a", [later.finding]));
    const checking = list.recheck();
    list.accept(subject("a", [], container("newer")));
    later.answer();
    await checking;
    expect(targets(list)).toEqual([container("newer")]);
  });
});
