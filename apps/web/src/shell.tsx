import { isClosedStage, type Organization } from "@babojubot/contracts";
import * as Dialog from "@radix-ui/react-dialog";
import * as Tooltip from "@radix-ui/react-tooltip";
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Link,
  Outlet,
  useLocation,
  useMatch,
  useNavigationType,
} from "react-router";
import {
  useArtifact,
  useOrganization,
  useOrganizations,
  useProviderSettings,
  useRun,
  useTask,
} from "./api.ts";
import { cleanupCountText } from "./cleanup-notices.tsx";
import { useOpenCreateOrganization } from "./create-organization.tsx";
import {
  InboxPanel,
  useAttention,
  useInboxPanel,
  useInboxTrigger,
} from "./inbox.tsx";
import {
  abbr,
  avatarStyle,
  focusLost,
  StageBadge,
  Tip,
  stageLabel,
  stageShortLabel,
  type Width,
} from "./ui.tsx";

export type Section = { slug: string; label: string; width: Width };
export const defaultSection = "dashboard";
export const sectionGroups: { label?: string; items: Section[] }[] = [
  {
    items: [
      { slug: "dashboard", label: "대시보드", width: "full" },
      { slug: "chat", label: "Lead 대화", width: "standard" },
    ],
  },
  {
    label: "연구",
    items: [
      { slug: "tasks", label: "작업", width: "standard" },
      { slug: "artifacts", label: "산출물", width: "standard" },
      { slug: "map", label: "연구 지도", width: "full" },
      { slug: "review", label: "결과 검토", width: "standard" },
    ],
  },
  {
    label: "팀과 실행",
    items: [
      { slug: "agents", label: "에이전트", width: "full" },
      { slug: "activity", label: "활동", width: "full" },
    ],
  },
  {
    label: "운영",
    items: [{ slug: "settings", label: "설정", width: "reading" }],
  },
];
export const findSection = (slug: string) =>
  sectionGroups.flatMap((g) => g.items).find((s) => s.slug === slug);

const detailSection = new Map([
  ["runs", "agents"],
  ["approvals", "dashboard"],
  ["artifacts", "artifacts"],
  ["results", "review"],
]);
export const sectionOfPath = (segment: string) =>
  detailSection.get(segment) ?? segment;

function useCurrent() {
  const org = useMatch("/orgs/:orgId/*")?.params.orgId;
  const matched = useMatch("/orgs/:orgId/:section/*")?.params.section;
  const section = matched
    ? sectionOfPath(matched)
    : org
      ? defaultSection
      : undefined;
  const pathname = useLocation().pathname;
  return {
    orgId: org,
    section,
    home: pathname === "/",
    settings: pathname === "/settings",
  };
}

export function Shell() {
  const { orgId, home, settings } = useCurrent();
  const onInboxDetail = useMatch("/inbox/*") !== null;
  const [sheet, setSheet] = useState(false);
  const main = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const sheetOpener = useRef<HTMLButtonElement>(null);
  const pathname = useLocation().pathname;
  useRouteFocus(pathname, content, main);
  return (
    <Tooltip.Provider delayDuration={150}>
      <a href="#main" className="skip-link">
        본문으로 건너뛰기
      </a>
      <div className="flex h-screen overflow-hidden">
        <div className="hidden md:flex">
          <Rail />
          {orgId && <Sections orgId={orgId} />}
        </div>
        <Dialog.Root open={sheet} onOpenChange={setSheet}>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-40 bg-slate-950/30 backdrop-blur-[2px] data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in" />
            <Dialog.Content
              className="fixed inset-y-0 left-0 z-50 flex shadow-pop data-[state=closed]:animate-slide-out-left data-[state=open]:animate-slide-in-left"
              // Radix는 Dialog.Trigger로 포커스를 돌리는데 `탐색 열기`가 Root 밖이라 직접 돌린다. 링크로 다른 화면에 가면
              // 새 화면 제목이 이미 포커스를 받았으므로 그대로 둔다(같은 화면을 다시 고르면 포커스를 잃어 `탐색 열기`로).
              onCloseAutoFocus={(e) => {
                e.preventDefault();
                if (focusLost()) sheetOpener.current?.focus();
              }}
              onClick={(e) => {
                if (
                  e.target instanceof Element &&
                  e.target.closest("a, button[data-closes-sheet]")
                )
                  setSheet(false);
              }}
            >
              <Dialog.Title className="sr-only">탐색</Dialog.Title>
              <Rail />
              {orgId && <Sections orgId={orgId} />}
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>

        {orgId ? (
          <OrganizationTitle orgId={orgId} />
        ) : (
          <DocumentTitle
            parts={
              home
                ? ["홈"]
                : settings
                  ? ["전역 설정"]
                  : onInboxDetail
                    ? ["Inbox"]
                    : []
            }
          />
        )}
        <main
          id="main"
          ref={main}
          tabIndex={-1}
          className="flex min-w-0 flex-1 flex-col overflow-auto pb-20 outline-none has-[[data-fill-height]]:pb-0"
        >
          <div className="sticky top-0 z-20 flex shrink-0 items-center gap-2 border-b border-slate-200/70 bg-white/80 px-3 py-2 backdrop-blur md:hidden">
            <button
              ref={sheetOpener}
              aria-label="탐색 열기"
              onClick={() => setSheet(true)}
              className="btn-ghost px-2"
            >
              ☰
            </button>
            <span className="min-w-0 flex-1 truncate text-sm font-medium">
              {orgId ? (
                <Crumbs orgId={orgId} compact />
              ) : onInboxDetail ? (
                "Inbox"
              ) : (
                "홈"
              )}
            </span>
            <InboxButton className="btn-ghost relative px-2" />
          </div>
          {orgId && (
            <div className="sticky top-0 z-20 hidden shrink-0 truncate border-b border-slate-200/70 bg-white/80 px-6 py-2.5 text-xs text-slate-500 backdrop-blur md:block">
              <Crumbs orgId={orgId} />
            </div>
          )}
          {/* 주소가 바뀌면 본문을 새로 그려 들어오는 효과를 다시 틀고, 저장 중·저장됨·입력 같은 화면 상태가 다른 조직·항목의 같은 화면으로 넘어가지 않게 한다. */}
          <div
            key={pathname}
            ref={content}
            className="animate-fade-up flex flex-1 flex-col has-[[data-fill-height]]:min-h-0"
          >
            <Outlet />
          </div>
        </main>
        <InboxPanel />
      </div>
    </Tooltip.Provider>
  );
}

function useRouteFocus(
  pathname: string,
  content: RefObject<HTMLElement | null>,
  main: RefObject<HTMLElement | null>
) {
  const navigation = useNavigationType();
  const last = useRef(pathname);
  useEffect(() => {
    if (last.current === pathname) return;
    last.current = pathname;
    const root = content.current;
    if (navigation === "REPLACE" || !root) return;
    let done = false;
    const settle = () => {
      if (done) return;
      const active = document.activeElement;
      if (active && active !== document.body && root.contains(active))
        return stop();
      const heading = root.querySelector("h1");
      if (heading) {
        if (!heading.hasAttribute("tabindex"))
          heading.setAttribute("tabindex", "-1");
        heading.focus();
        return stop();
      }
      if (root.querySelector('[aria-busy="true"]')) return;
      main.current?.focus();
      stop();
    };
    const observer = new MutationObserver(settle);
    const stop = () => {
      done = true;
      observer.disconnect();
      document.removeEventListener("pointerdown", stop, true);
      document.removeEventListener("keydown", stop, true);
    };
    observer.observe(root, { childList: true, subtree: true });
    document.addEventListener("pointerdown", stop, true);
    document.addEventListener("keydown", stop, true);
    settle();
    return stop;
  }, [pathname, navigation, content, main]);
}

function DocumentTitle({ parts }: { parts: string[] }) {
  const title = [...parts, "BaboJUBot"].join(" · ");
  useEffect(() => {
    document.title = title;
  }, [title]);
  return null;
}

function OrganizationTitle({ orgId }: { orgId: string }) {
  const { name, trail, loaded } = useTrail(orgId);
  const screens = trail.slice(1).map((c) => c.label);
  return (
    <DocumentTitle parts={[...screens.reverse(), ...(loaded ? [name] : [])]} />
  );
}

const railItem = (on: boolean) =>
  `group relative flex w-14 flex-col items-center gap-1 rounded-xl py-1.5 transition duration-150 active:scale-95 ${on ? "bg-white/12" : "hover:bg-white/8"}`;

function ActiveBar({ on }: { on: boolean }) {
  return (
    <span
      className={`absolute top-1/2 -left-1 w-1 -translate-y-1/2 rounded-r-full bg-white transition-all duration-200 ${on ? "h-7 opacity-100" : "h-2 opacity-0 group-hover:opacity-50"}`}
    />
  );
}

/** 불러오는 중에는 숫자를 보이지 않고, 오류는 0이 아니라 !로 보인다. */
function AttentionBadge({
  count,
  isError,
  className,
}: {
  count: number | undefined;
  isError: boolean;
  className: string;
}) {
  if (isError)
    return <span className={`${className} bg-rose-400 text-slate-950`}>!</span>;
  if (!count) return null;
  return (
    <span className={`${className} bg-amber-400 text-slate-950`}>{count}</span>
  );
}
const attentionText = ({
  count,
  isError,
}: {
  count: number | undefined;
  isError: boolean;
}) =>
  isError
    ? "주의 수를 불러오지 못함"
    : count === undefined
      ? "주의 수 불러오는 중"
      : `주의 필요 ${count}개`;
const badgeClass =
  "absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold";

function InboxButton({
  className,
  children,
}: {
  className: string;
  children?: ReactNode;
}) {
  const trigger = useInboxTrigger({ toggle: true });
  const attention = useAttention();
  return (
    <button
      {...trigger}
      data-closes-sheet
      aria-label={`Inbox · ${attentionText(attention)}`}
      className={className}
    >
      {children ?? (
        <>
          ✉
          <AttentionBadge {...attention} className={badgeClass} />
        </>
      )}
    </button>
  );
}

function Rail() {
  const { orgId, home, settings } = useCurrent();
  const orgs = useOrganizations();
  const panel = useInboxPanel();
  const attention = useAttention();
  const openCreate = useOpenCreateOrganization();
  const { data: saved, isError } = useProviderSettings();
  const toSettle = {
    count: saved?.cleanup.length,
    isError: isError && saved === undefined,
  };
  const settingsText = toSettle.isError
    ? "전역 설정 · 상태를 불러오지 못함"
    : toSettle.count
      ? `전역 설정 · ${cleanupCountText(toSettle.count)}`
      : "전역 설정";
  return (
    <nav
      aria-label="연구 조직"
      className="scrollbar-thin flex w-[72px] shrink-0 flex-col items-center gap-1 overflow-y-auto bg-gradient-to-b from-brand-950 to-slate-950 py-3 pb-24 text-white"
    >
      <Tip side="right" content="홈">
        <Link
          to="/"
          className={railItem(home)}
          aria-current={home ? "page" : undefined}
        >
          <ActiveBar on={home} />
          <span className="flex h-9 w-9 items-center justify-center rounded-xl text-lg">
            ⌂
          </span>
          <span className="text-[10px] text-white/60">홈</span>
        </Link>
      </Tip>
      <Tip side="right" content={`Inbox · ${attentionText(attention)}`}>
        <InboxButton className={railItem(panel.open)}>
          <ActiveBar on={panel.open} />
          <span className="relative flex h-9 w-9 items-center justify-center rounded-xl text-lg">
            ✉
            <AttentionBadge {...attention} className={badgeClass} />
          </span>
          <span className="text-[10px] text-white/60">Inbox</span>
        </InboxButton>
      </Tip>
      <div className="my-2 h-px w-8 bg-white/15" />
      {orgs.isPending && (
        <div
          className="h-9 w-9 animate-pulse rounded-xl bg-white/10"
          aria-busy
        />
      )}
      {orgs.isError && (
        <Tip side="right" content="조직 목록을 불러오지 못했습니다">
          <button
            onClick={() => void orgs.refetch()}
            className="text-xs text-rose-300"
            aria-label="조직 목록 다시 불러오기"
          >
            ⚠
          </button>
        </Tip>
      )}
      {orgs.data?.map((o) => (
        <RailOrganization key={o.id} org={o} on={orgId === o.id} />
      ))}
      <Tip side="right" content="새 연구 조직">
        <button
          onClick={openCreate}
          data-closes-sheet
          aria-label="새 연구 조직"
          className="mt-1 flex h-9 w-9 items-center justify-center rounded-xl border border-dashed border-white/25 text-white/60 transition hover:border-white/60 hover:text-white active:scale-95"
        >
          ＋
        </button>
      </Tip>
      <div className="flex-1" />
      <Tip side="right" content={settingsText}>
        <Link
          to="/settings"
          className={railItem(settings)}
          aria-current={settings ? "page" : undefined}
          aria-label={settingsText}
        >
          <ActiveBar on={settings} />
          <span className="relative flex h-9 w-9 items-center justify-center rounded-xl text-lg">
            ⚙
            <AttentionBadge {...toSettle} className={badgeClass} />
          </span>
          <span className="text-[10px] text-white/60">설정</span>
        </Link>
      </Tip>
    </nav>
  );
}

function RailOrganization({ org, on }: { org: Organization; on: boolean }) {
  const stage = stageLabel[org.stage];
  const attention = useAttention(org.id);
  const dim = isClosedStage(org.stage);
  return (
    <Tip
      content={
        <div className="space-y-1">
          <div className="font-semibold">{org.name}</div>
          <div className="text-white/70">{stage}</div>
          <div className="text-white/70">{attentionText(attention)}</div>
        </div>
      }
    >
      <Link
        to={`/orgs/${org.id}`}
        className={railItem(on)}
        aria-current={on ? "page" : undefined}
        aria-label={`${org.name} · ${stage} · ${attentionText(attention)}`}
      >
        <ActiveBar on={on} />
        <span className="relative">
          <span
            className={`flex h-9 w-9 items-center justify-center rounded-xl text-[13px] font-semibold shadow-sm transition ${on ? "ring-2 ring-white" : ""} ${dim ? "opacity-45 grayscale" : ""}`}
            style={avatarStyle(org.id)}
          >
            {abbr(org.name)}
          </span>
          <AttentionBadge
            {...attention}
            className={`${badgeClass} -top-1.5 -right-1.5`}
          />
        </span>
        <span
          className={`w-full truncate px-0.5 text-center text-[10px] ${on ? "text-white" : "text-white/55"}`}
        >
          {stageShortLabel[org.stage]}
        </span>
      </Link>
    </Tip>
  );
}

function Sections({ orgId }: { orgId: string }) {
  const { section } = useCurrent();
  const org = useOrganization(orgId);
  const inboxTrigger = useInboxTrigger({ organizationId: orgId });
  const attention = useAttention(orgId);
  const [shut, setShut] = useState<Record<string, boolean>>({});
  if (!org.data) return null;
  return (
    <nav
      className="scrollbar-thin flex w-60 shrink-0 flex-col gap-3 overflow-y-auto border-r border-slate-200/70 bg-white/60 p-3 pb-24 backdrop-blur"
      aria-label="조직 화면"
    >
      <div className="card p-3">
        <div className="text-[15px] leading-snug font-semibold text-slate-900">
          {org.data.name}
        </div>
        <div className="mt-2 flex items-center justify-between gap-2">
          <StageBadge stage={org.data.stage} />
          <button
            {...inboxTrigger}
            data-closes-sheet
            className="text-xs font-medium text-amber-700 transition hover:text-amber-900"
            aria-label={`이 조직의 Inbox 열기 · ${attentionText(attention)}`}
          >
            주의 {attention.isError ? "!" : (attention.count ?? "…")} →
          </button>
        </div>
      </div>
      {sectionGroups.map((g, gi) => {
        const { label } = g;
        const closed = label && shut[label];
        const shown = closed
          ? g.items.filter((s) => s.slug === section)
          : g.items;
        return (
          <div key={gi}>
            {label && (
              <button
                onClick={() => setShut((x) => ({ ...x, [label]: !x[label] }))}
                aria-expanded={!closed}
                className="group mb-0.5 flex w-full items-center gap-1 rounded-lg px-3 py-1 text-[11px] font-semibold tracking-wide text-slate-500 transition hover:text-slate-600"
              >
                {label}
                <span
                  className={`ml-auto text-[10px] transition-transform duration-200 ${closed ? "-rotate-90" : ""}`}
                >
                  ▾
                </span>
              </button>
            )}
            <ul className="space-y-0.5">
              {shown.map((s) => {
                const on = s.slug === section;
                return (
                  <li key={s.slug}>
                    <Link
                      to={`/orgs/${orgId}/${s.slug}`}
                      aria-current={on ? "page" : undefined}
                      className={`flex items-center gap-2 rounded-xl px-3 py-2 text-sm transition duration-150 active:scale-[0.98] ${on ? "bg-white font-semibold text-slate-900 shadow-card ring-1 ring-slate-900/5" : "text-slate-600 hover:bg-white/80 hover:text-slate-900"}`}
                    >
                      <span
                        className={`h-4 w-1 rounded-full transition-colors ${on ? "bg-brand-500" : "bg-transparent"}`}
                      />
                      {s.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}

function useTrail(orgId: string) {
  const { section } = useCurrent();
  const org = useOrganization(orgId);
  const agentOverview = useMatch("/orgs/:orgId/agents/:agentId");
  const agentInstructions = useMatch(
    "/orgs/:orgId/agents/:agentId/instructions"
  );
  const agentMatch = (agentOverview ?? agentInstructions)?.params.agentId;
  const runMatch = useMatch("/orgs/:orgId/runs/:runId")?.params.runId;
  const approvalMatch = useMatch("/orgs/:orgId/approvals/:approvalId");
  const resultMatch = useMatch("/orgs/:orgId/results/:submissionId");
  const artifactMatch = useMatch("/orgs/:orgId/artifacts/:artifactId")?.params
    .artifactId;
  const run = useRun(orgId, runMatch);
  const artifact = useArtifact(orgId, artifactMatch);
  const taskId =
    useMatch("/orgs/:orgId/tasks/:taskId")?.params.taskId ??
    artifact.data?.taskId;
  const task = useTask(orgId, taskId);
  const name = org.data?.name ?? "…";
  const label = (section && findSection(section)?.label) ?? section;
  const agentId = agentMatch ?? run.data?.agentId;
  const agent = org.data?.agents.find((a) => a.id === agentId);
  const trail: { label: string; to?: string }[] = [
    { label: name, to: `/orgs/${orgId}` },
    { label: label ?? "", to: `/orgs/${orgId}/${section}` },
  ];
  if (agent)
    trail.push({ label: agent.name, to: `/orgs/${orgId}/agents/${agent.id}` });
  if (runMatch) trail.push({ label: "실행 시도" });
  if (approvalMatch) trail.push({ label: "승인 요청" });
  if (resultMatch) trail.push({ label: "결과 제출" });
  if (taskId)
    trail.push({
      label: task.data?.title ?? "작업",
      to: `/orgs/${orgId}/tasks/${taskId}`,
    });
  if (artifactMatch) trail.push({ label: artifact.data?.title ?? "산출물" });
  return {
    name,
    // 지금 보는 화면인 마지막 칸은 링크가 아니다.
    trail: trail.map((c, i) =>
      i === trail.length - 1 ? { label: c.label } : c
    ),
    loaded: org.data !== undefined,
  };
}

function Crumbs({ orgId, compact }: { orgId: string; compact?: boolean }) {
  const { trail } = useTrail(orgId);
  if (compact) return <>{trail.map((c) => c.label).join(" › ")}</>;
  return (
    <nav aria-label="위치">
      {trail.map((c, i) => (
        <span key={i}>
          {i > 0 && <span className="mx-1.5">›</span>}
          {c.to ? (
            <Link to={c.to} className="transition hover:text-slate-700">
              {c.label}
            </Link>
          ) : (
            <span className="font-medium text-slate-700">{c.label}</span>
          )}
        </span>
      ))}
    </nav>
  );
}
