// 도메인 결정(승인·반려·수정 요청·최종 완료)은 항목 상세에서 하고, 행에는 결정 버튼을 두지 않는다.
import {
  awaitsDecision,
  canArchiveInboxItem,
  inboxDetailPath,
  inboxFilters,
  inboxItemTime,
  inboxOrganizationId,
  inboxSourceId,
  needsAttention,
  type InboxFilter,
  type InboxItem,
} from "@babojubot/contracts";
import * as Dialog from "@radix-ui/react-dialog";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Link, Navigate, useMatch } from "react-router";
import {
  useInbox,
  useMarkInboxItemsRead,
  useUpdateInboxItem,
  type InboxItemRef,
} from "./api.ts";
import {
  abbr,
  approvalKindLabel,
  ApprovalStatusBadge,
  avatarStyle,
  focusLost,
  formatTime,
  Loading,
  LoadError,
  ResultStatusBadge,
} from "./ui.tsx";

type Scope = "all" | "organization";
export const inboxPanelId = "inbox-panel";
type Panel = {
  open: boolean;
  scope: Scope;
  /** 조직을 주면 그 조직 범위로 연다. `trigger`가 없으면 붙은 패널을 닫을 때 그때 포커스가 있던 요소로 돌린다. */
  show: (organizationId?: string, trigger?: HTMLElement) => void;
  toggle: (trigger?: HTMLElement) => void;
  close: () => void;
  setScope: (scope: Scope) => void;
  opener: () => HTMLElement | null;
};
const PanelContext = createContext<Panel | null>(null);

export function InboxPanelProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<Scope>("all");
  const opener = useRef<HTMLElement | null>(null);
  // 여닫는 함수는 바뀌지 않는다. 열기 효과(`InboxRedirect`)가 상태 변화마다 다시 돌지 않게 한다.
  const actions = useMemo(() => {
    const remember = (trigger?: HTMLElement) => {
      const active = document.activeElement;
      opener.current =
        trigger ??
        (active instanceof HTMLElement && active !== document.body
          ? active
          : null);
    };
    return {
      show: (organizationId?: string, trigger?: HTMLElement) => {
        remember(trigger);
        setScope(organizationId ? "organization" : "all");
        setOpen(true);
      },
      toggle: (trigger?: HTMLElement) => {
        remember(trigger);
        setOpen((o) => !o);
      },
      close: () => setOpen(false),
      setScope,
      opener: () => opener.current,
    };
  }, []);
  const panel = useMemo<Panel>(
    () => ({ open, scope, ...actions }),
    [open, scope, actions]
  );
  return (
    <PanelContext.Provider value={panel}>{children}</PanelContext.Provider>
  );
}

export function useInboxPanel() {
  const panel = useContext(PanelContext);
  if (!panel) throw new Error("InboxPanelProvider가 없습니다");
  return panel;
}

/** `data-inbox-trigger` 표시는 닫혀 있어도 남아, 연 버튼이 사라졌을 때 다른 보이는 Inbox 버튼을 찾는 데 쓴다. */
export function useInboxTrigger({
  organizationId,
  toggle = false,
}: { organizationId?: string; toggle?: boolean } = {}) {
  const panel = useInboxPanel();
  return {
    onClick: (e: MouseEvent<HTMLElement>) =>
      toggle
        ? panel.toggle(e.currentTarget)
        : panel.show(organizationId, e.currentTarget),
    "aria-expanded": panel.open,
    "aria-controls": panel.open ? inboxPanelId : undefined,
    "data-inbox-trigger": "",
  };
}

export function InboxRedirect() {
  const { show } = useInboxPanel();
  useEffect(() => show(), [show]);
  return <Navigate to="/" replace />;
}

const docked = "(min-width: 1280px)";
function useDocked() {
  return useSyncExternalStore(
    (onChange) => {
      const query = matchMedia(docked);
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => matchMedia(docked).matches
  );
}

/** 불러오는 중·오류는 0이 아니라 `undefined`다. */
export function useAttention(organizationId?: string) {
  const inbox = useInbox();
  const count = inbox.data?.filter(
    (item) =>
      needsAttention(item) &&
      (!organizationId || inboxOrganizationId(item) === organizationId)
  ).length;
  return { count, isError: inbox.isError };
}

const itemKey = (item: InboxItem) => `${item.kind}:${inboxSourceId(item)}`;
const refOf = (item: InboxItem): InboxItemRef => ({
  organizationId: inboxOrganizationId(item),
  kind: item.kind,
  sourceId: inboxSourceId(item),
});

const filterLabel: Record<InboxFilter, string> = {
  attention: "주의 필요",
  all: "전체",
  unread: "읽지 않음",
  archived: "보관됨",
};
const filterOrder = ["attention", "all", "unread", "archived"] as const;
const emptyText: Record<InboxFilter, string> = {
  attention: "주의가 필요한 항목이 없습니다.",
  unread: "읽지 않은 항목이 없습니다.",
  all: "항목이 없습니다.",
  archived: "보관한 항목이 없습니다.",
};

export function InboxPanel() {
  const panel = useInboxPanel();
  const isDocked = useDocked();
  // 붙어 있던 패널은 창이 좁아져도 본문을 가리는 drawer로 바뀌지 않고 닫힌다.
  const wasDocked = useRef(isDocked);
  const { close } = panel;
  useEffect(() => {
    if (wasDocked.current && !isDocked) close();
    wasDocked.current = isDocked;
  }, [isDocked, close]);
  if (isDocked) return panel.open ? <DockedInbox /> : null;
  return (
    <Dialog.Root
      open={panel.open}
      onOpenChange={(open) => (open ? panel.show() : panel.close())}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-slate-950/30 backdrop-blur-[2px] data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in" />
        <Dialog.Content
          id={inboxPanelId}
          aria-describedby={undefined}
          // Radix는 닫을 때 Dialog.Trigger로 포커스를 돌리는데 여는 버튼이 여럿이라 Trigger를 쓰지 않는다. 그래서 연 버튼으로
          // 직접 돌린다. 고른 항목이 다른 화면으로 옮겼으면 새 화면 제목이 이미 포커스를 받았으므로 건드리지 않는다.
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (focusLost()) focusOpener(panel.opener());
          }}
          className="fixed inset-y-0 right-0 z-50 flex w-[340px] max-w-full flex-col bg-white shadow-pop data-[state=closed]:animate-slide-out-right data-[state=open]:animate-slide-in-right"
        >
          <InboxContent onPick={panel.close} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function focusOpener(opener: HTMLElement | null) {
  [opener, ...document.querySelectorAll<HTMLElement>("[data-inbox-trigger]")]
    .find((el) => el?.isConnected && el.checkVisibility())
    ?.focus();
}

/** 열면 패널 제목으로 포커스를 옮긴다. 본문 뒤 DOM이라 Tab으로는 멀다. */
function DockedInbox() {
  const { opener } = useInboxPanel();
  const aside = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  // 패널이 DOM에서 빠지기 전에 포커스 위치를 본다(layout effect 정리는 DOM 제거보다 먼저 돈다).
  useLayoutEffect(() => {
    const panel = aside.current!;
    return () => {
      if (!focusLost() && !panel.contains(document.activeElement)) return;
      focusOpener(opener());
    };
  }, [opener]);
  return (
    <aside
      ref={aside}
      id={inboxPanelId}
      aria-label="Inbox"
      className="animate-slide-in-right flex w-[340px] shrink-0 flex-col border-l border-slate-200/70 bg-white/80 backdrop-blur"
    >
      <InboxContent onPick={() => {}} heading={heading} />
    </aside>
  );
}

function InboxContent({
  onPick,
  heading,
}: {
  onPick: () => void;
  /** 없으면 drawer라서 dialog 제목을 쓴다. */
  heading?: RefObject<HTMLHeadingElement | null>;
}) {
  const inDialog = !heading;
  const panel = useInboxPanel();
  const inbox = useInbox();
  const orgPageOrg = useMatch("/orgs/:orgId/*")?.params.orgId;
  const inboxDetailOrg = useMatch("/inbox/:orgId/*")?.params.orgId;
  const currentOrg = orgPageOrg ?? inboxDetailOrg;
  const [filter, setFilter] = useState<InboxFilter>("attention");
  const scoped = panel.scope === "organization" && currentOrg;
  const inScope = (inbox.data ?? []).filter(
    (item) => !scoped || inboxOrganizationId(item) === currentOrg
  );
  const shown = inScope
    .filter(inboxFilters[filter])
    .sort((a, b) => inboxItemTime(b).localeCompare(inboxItemTime(a)));
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const checkedShown = shown.filter((item) => checked.has(itemKey(item)));
  const selecting = checkedShown.length > 0;
  const toggle = (item: InboxItem) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (!next.delete(itemKey(item))) next.add(itemKey(item));
      return next;
    });
  const markRead = useMarkInboxItemsRead();
  return (
    <>
      <div className="flex items-center gap-2 border-b border-slate-200/70 px-4 py-3">
        {inDialog ? (
          <Dialog.Title className="flex-1 text-base font-semibold">
            Inbox
          </Dialog.Title>
        ) : (
          <h2
            ref={heading}
            tabIndex={-1}
            className="flex-1 text-base font-semibold outline-none"
          >
            Inbox
          </h2>
        )}
        <button
          onClick={panel.close}
          aria-label="Inbox 닫기"
          className="btn-ghost px-2"
        >
          ✕
        </button>
      </div>
      <div className="space-y-2 border-b border-slate-200/70 px-4 py-3">
        <div
          className="flex rounded-xl bg-slate-100 p-0.5 text-xs"
          role="group"
          aria-label="범위"
        >
          {(["all", "organization"] as const).map((s) => (
            <button
              key={s}
              disabled={s === "organization" && !currentOrg}
              aria-pressed={(s === "organization") === !!scoped}
              onClick={() => panel.setScope(s)}
              className={`flex-1 rounded-lg px-2 py-1 transition disabled:opacity-40 ${(s === "organization") === !!scoped ? "bg-white font-semibold shadow-sm" : "text-slate-500"}`}
            >
              {s === "all" ? "전체 조직" : "현재 조직"}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-1" role="group" aria-label="필터">
          {filterOrder.map((f) => {
            const count = inbox.data
              ? inScope.filter(inboxFilters[f]).length
              : null;
            return (
              <button
                key={f}
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
                className={`rounded-full px-2.5 py-1 text-xs transition ${filter === f ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}
              >
                {filterLabel[f]}{" "}
                <span className="tabular-nums">{count ?? "…"}</span>
              </button>
            );
          })}
        </div>
      </div>
      {checkedShown.length > 0 && (
        <div
          className="flex items-center gap-2 border-b border-slate-200/70 bg-slate-50 px-4 py-2 text-xs"
          role="group"
          aria-label="선택한 항목"
        >
          <span className="flex-1 text-slate-600">
            {checkedShown.length}개 선택
          </span>
          <button
            className="btn-soft px-2 py-1 text-xs"
            disabled={markRead.isPending}
            onClick={() =>
              markRead.mutate(
                checkedShown.filter((item) => !item.read).map(refOf),
                { onSuccess: () => setChecked(new Set()) }
              )
            }
          >
            모두 읽음
          </button>
          <button
            className="btn-ghost px-2 py-1 text-xs"
            onClick={() => setChecked(new Set())}
          >
            선택 해제
          </button>
        </div>
      )}
      {markRead.isError && (
        <p role="alert" className="px-4 py-2 text-xs text-rose-700">
          일부 항목을 읽음으로 바꾸지 못했습니다. 다시 시도하세요.
        </p>
      )}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        {inbox.isPending ? (
          <Loading />
        ) : inbox.isError ? (
          <LoadError what="Inbox" onRetry={() => void inbox.refetch()} />
        ) : !shown.length ? (
          <p className="p-4 text-sm text-slate-500">{emptyText[filter]}</p>
        ) : (
          <ul
            className="divide-y divide-slate-100"
            aria-label={filterLabel[filter]}
          >
            {shown.map((item) => (
              <li key={itemKey(item)}>
                <InboxRow
                  item={item}
                  selecting={selecting}
                  checked={checked.has(itemKey(item))}
                  onCheck={() => toggle(item)}
                  onPick={onPick}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

function describe(item: InboxItem) {
  if (item.kind === "approval")
    return {
      title: approvalKindLabel[item.approval.kind],
      detail: item.approval.previousApprovalId ? "다시 제출됨" : null,
    };
  if (item.kind === "result_submission")
    return {
      title: "결과 제출",
      detail: item.submission.previousSubmissionId ? "다시 제출됨" : null,
    };
  return {
    title: "실행 시도 실패",
    detail: `${item.agentName}${item.run.error ? ` · ${item.run.error}` : ""}`,
  };
}

function DecidedBadge({ item }: { item: InboxItem }) {
  if (awaitsDecision(item)) return null;
  switch (item.kind) {
    case "approval":
      return <ApprovalStatusBadge status={item.approval.status} />;
    case "result_submission":
      return <ResultStatusBadge status={item.submission.status} />;
    case "run_failure":
      return null;
  }
}

function SelectToggle({
  label,
  organizationId,
  organizationName,
  checked,
  selecting,
  onCheck,
}: {
  label: string;
  organizationId: string;
  organizationName: string;
  checked: boolean;
  selecting: boolean;
  onCheck: () => void;
}) {
  const box = (
    <span
      aria-hidden
      className={`flex h-8 w-8 items-center justify-center rounded-lg border-2 text-sm font-bold transition ${checked ? "border-brand-600 bg-brand-600 text-white" : "border-slate-300 bg-white text-transparent"}`}
    >
      ✓
    </span>
  );
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      onClick={onCheck}
      className="group mt-1 h-8 w-8 shrink-0 rounded-lg focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2 focus-visible:outline-none"
    >
      {selecting ? (
        box
      ) : (
        <>
          <span
            aria-hidden
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[11px] font-semibold text-white group-hover:hidden group-focus-visible:hidden"
            style={avatarStyle(organizationId)}
          >
            {abbr(organizationName)}
          </span>
          <span className="hidden group-hover:block group-focus-visible:block">
            {box}
          </span>
        </>
      )}
    </button>
  );
}

function InboxRow({
  item,
  selecting,
  checked,
  onCheck,
  onPick,
}: {
  item: InboxItem;
  selecting: boolean;
  checked: boolean;
  onCheck: () => void;
  onPick: () => void;
}) {
  const organizationId = inboxOrganizationId(item);
  const { title, detail } = describe(item);
  const to = inboxDetailPath(organizationId, item.kind, inboxSourceId(item));
  const current = useMatch(to) !== null;
  const at = inboxItemTime(item);
  return (
    <div
      className={`group/row relative flex items-start gap-2 px-3 py-3 transition ${checked ? "bg-brand-50/50" : ""}`}
    >
      <SelectToggle
        label={`${title} · ${item.organizationName} 선택`}
        organizationId={organizationId}
        organizationName={item.organizationName}
        checked={checked}
        selecting={selecting}
        onCheck={onCheck}
      />
      <div className="min-w-0 flex-1">
        <Link
          to={to}
          onClick={onPick}
          aria-current={current ? "page" : undefined}
          className={`block rounded-xl p-1 text-sm transition hover:bg-slate-50 ${current ? "bg-brand-50/60 ring-1 ring-brand-200" : ""}`}
        >
          <span className="block min-w-0">
            <span
              className={`flex items-center gap-1.5 ${item.read ? "text-slate-600" : "font-semibold text-slate-900"}`}
            >
              {!item.read && (
                <span className="h-2 w-2 shrink-0 rounded-full bg-brand-600">
                  <span className="sr-only">읽지 않음</span>
                </span>
              )}
              <span className="min-w-0">{title}</span>
            </span>
            <span className="block truncate text-xs text-slate-500">
              {item.organizationName}
              {detail && ` · ${detail}`}
            </span>
            <span className="mt-1 flex flex-wrap items-center gap-1">
              {needsAttention(item) && (
                <span className="chip bg-amber-50 text-amber-800">
                  주의 필요
                </span>
              )}
              <DecidedBadge item={item} />
              {item.archived && (
                <span className="chip bg-slate-100 text-slate-600">보관됨</span>
              )}
              <time
                dateTime={at}
                className="text-[11px] text-slate-500 tabular-nums"
              >
                {formatTime(at)}
              </time>
            </span>
          </span>
        </Link>
        <div className="absolute top-2.5 right-2 opacity-0 transition group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100">
          <InboxItemOrganize item={item} label={`${title} 정리`} compact />
        </div>
      </div>
    </div>
  );
}

export function InboxItemOrganize({
  item,
  label,
  compact = false,
}: {
  item: InboxItem;
  label: string;
  compact?: boolean;
}) {
  const update = useUpdateInboxItem({
    organizationId: inboxOrganizationId(item),
    kind: item.kind,
    sourceId: inboxSourceId(item),
  });
  const canUnread = item.kind === "run_failure" && item.read;
  const canArchive = canArchiveInboxItem(item);
  if (!canUnread && !canArchive) return null;
  const archiveLabel = item.archived ? "보관 해제" : "보관";
  const button = compact
    ? "flex h-7 w-7 items-center justify-center rounded-md text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-40"
    : "btn-ghost px-2 py-1 text-xs";
  return (
    <>
      <div
        className={
          compact
            ? "flex gap-0.5 rounded-lg bg-white p-0.5 shadow-sm ring-1 ring-slate-200"
            : "flex gap-1"
        }
        role="group"
        aria-label={label}
      >
        {canUnread && (
          <button
            className={button}
            disabled={update.isPending}
            onClick={() => update.mutate({ read: false })}
            aria-label={compact ? "읽지 않음" : undefined}
            title={compact ? "읽지 않음" : undefined}
          >
            {compact ? <EnvelopeIcon /> : "읽지 않음"}
          </button>
        )}
        {canArchive && (
          <button
            className={button}
            disabled={update.isPending}
            onClick={() => update.mutate({ archived: !item.archived })}
            aria-label={compact ? archiveLabel : undefined}
            title={compact ? archiveLabel : undefined}
          >
            {compact ? <ArchiveIcon restore={item.archived} /> : archiveLabel}
          </button>
        )}
      </div>
      {update.isError && (
        <p role="alert" className="mt-1 text-xs text-rose-700">
          정리하지 못했습니다. 다시 시도하세요.
        </p>
      )}
    </>
  );
}

const iconProps = {
  width: 16,
  height: 16,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

function EnvelopeIcon() {
  return (
    <svg {...iconProps}>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3 7 9 6 9-6" />
    </svg>
  );
}

function ArchiveIcon({ restore }: { restore: boolean }) {
  return (
    <svg {...iconProps}>
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
      <path d={restore ? "M12 17v-6m-3 3 3-3 3 3" : "M12 11v6m-3-3 3 3 3-3"} />
    </svg>
  );
}
