import type { CleanupNotice } from "@babojubot/contracts";
import type { ReactNode } from "react";
import { useRecheckCleanup } from "./api.ts";

export const cleanupCountText = (count: number) =>
  `해결이 필요한 항목 ${count}개`;

/** 항목은 다시 확인이 풀림을 확인할 때만 사라진다. 사람이 닫는 단추는 두지 않는다. */
export function CleanupNotices({ notices }: { notices: CleanupNotice[] }) {
  const recheck = useRecheckCleanup();
  if (notices.length === 0 && !recheck.isSuccess) return null;
  const outcome = (id: string) =>
    // 확인하는 사이에 새로 생긴 항목에는 답이 없다.
    recheck.isSuccess && recheck.variables.includes(id)
      ? recheck.data.unconfirmed.includes(id)
        ? "확인하지 못했습니다. 잠시 뒤 다시 확인하세요."
        : "확인했지만 아직 해결되지 않았습니다."
      : undefined;
  return (
    <li className="py-2.5">
      <section aria-labelledby="cleanup-notices-title">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h3 id="cleanup-notices-title" className="flex-1 font-medium">
            해결이 필요한 항목
          </h3>
          <span role="status" className="text-xs text-slate-500">
            {recheck.isPending
              ? "확인하는 중…"
              : notices.length === 0
                ? "모두 해결되었습니다."
                : ""}
          </span>
          {notices.length > 0 && (
            <button
              type="button"
              className="btn-soft px-3 py-1.5 text-xs aria-disabled:opacity-60"
              // disabled가 되면 키보드 포커스가 단추에서 빠진다.
              aria-disabled={recheck.isPending || undefined}
              onClick={() => {
                if (!recheck.isPending)
                  recheck.mutate(notices.map(({ id }) => id));
              }}
            >
              다시 확인
            </button>
          )}
        </div>
        {notices.length > 0 && (
          <p className="mt-1 text-xs text-slate-500">
            안내대로 처리한 뒤 ‘다시 확인’을 누르면 해결된 항목이 사라집니다.
          </p>
        )}
        {recheck.isError && (
          <p role="alert" className="mt-1 text-xs text-rose-600">
            다시 확인하지 못했습니다. 잠시 뒤 다시 시도하세요.
          </p>
        )}
        {notices.length > 0 && (
          <ul className="mt-2 space-y-2">
            {notices.map((notice) => (
              <Notice
                key={notice.id}
                {...noticeText(notice)}
                outcome={outcome(notice.id)}
              />
            ))}
          </ul>
        )}
      </section>
    </li>
  );
}

type NoticeText = {
  what: string;
  programs?: string;
  /** 그대로 옮겨 쓰는 자리나 번호. */
  target?: string;
  todo: string;
  command?: string;
};

function Notice({
  what,
  programs,
  target,
  todo,
  command,
  outcome,
}: NoticeText & { outcome: string | undefined }) {
  return (
    <li className="rounded-xl bg-amber-50 px-3 py-2.5 ring-1 ring-amber-200">
      <p className="font-medium text-slate-900">{what}</p>
      {programs !== undefined && (
        <p className="mt-1 wrap-anywhere text-slate-700">{programs}</p>
      )}
      {target !== undefined && <Code>{target}</Code>}
      <p className="mt-1 text-slate-700">{todo}</p>
      {command !== undefined && <Code>{command}</Code>}
      {outcome !== undefined && (
        <p className="mt-1 text-xs text-amber-900">{outcome}</p>
      )}
    </li>
  );
}

const Code = ({ children }: { children: ReactNode }) => (
  <p className="mt-1 font-mono text-xs break-all text-slate-700">{children}</p>
);

const buildCommand = "pnpm --filter @babojubot/process run build";

function noticeText(notice: CleanupNotice): NoticeText {
  switch (notice.kind) {
    case "programs":
      return {
        what: "작업이 끝났는데 아직 실행 중인 프로그램이 있습니다.",
        programs: programsText(notice),
        todo: "이 프로그램을 직접 끄거나 컴퓨터를 다시 시작하세요.",
      };
    case "supervisor":
      return supervisorText(notice.problem);
    case "record":
      return { target: notice.path, ...recordText(notice.problem) };
    case "container":
      return {
        what: "이전 작업에서 쓰던 Docker 컨테이너를 지우지 못했습니다.",
        target: notice.container,
        todo: "Docker에서 이 컨테이너를 지우세요.",
      };
  }
}

function programsText({
  programs,
  total,
}: Extract<CleanupNotice, { kind: "programs" }>) {
  const listed = programs.map(
    ({ pid, name }) => `${name ?? "이름을 알 수 없는 프로그램"}(${pid})`
  );
  return [
    ...(listed.length > 0 ? [listed.join(", ")] : []),
    ...(total > listed.length ? [`모두 ${total}개`] : []),
  ].join(" · ");
}

function supervisorText(
  problem: Extract<CleanupNotice, { kind: "supervisor" }>["problem"]
): NoticeText {
  const what = "AI 작업을 시작할 수 없습니다.";
  switch (problem) {
    case "not_built":
      return {
        what,
        todo: "작업을 실행하는 데 필요한 프로그램이 없습니다. 터미널에서 이 명령으로 빌드하세요.",
        command: buildCommand,
      };
    case "unsupported":
      return {
        what,
        todo: "이 컴퓨터의 운영체제나 프로세서는 지원하지 않습니다. 지원하는 컴퓨터에서 서버를 실행하세요.",
      };
    case "not_working":
      return {
        what,
        todo: "작업을 실행하는 데 필요한 프로그램이 제대로 돌지 않습니다. 보안 프로그램이 막고 있지 않은지 확인하고, 터미널에서 이 명령으로 다시 빌드하세요.",
        command: buildCommand,
      };
  }
}

function recordText(
  problem: Extract<CleanupNotice, { kind: "record" }>["problem"]
): NoticeText {
  switch (problem) {
    case "inaccessible":
      return {
        what: "이전 작업의 기록을 읽거나 지울 수 없습니다.",
        todo: "이 위치의 접근 권한을 확인하세요.",
      };
    case "invalid":
      return {
        what: "이전 작업의 기록이 온전하지 않아 남은 프로그램이 있는지 확인할 수 없습니다.",
        todo: "컴퓨터를 다시 시작한 뒤 이 기록 파일을 지우세요.",
      };
  }
}
