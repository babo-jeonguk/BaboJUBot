import {
  conversationPageSchema,
  conversationPageSize,
  type ConversationPage,
} from "@babojubot/contracts";
import {
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import { messagesPath, notFoundIsFinal, queryKeys, request } from "./api.ts";

const pagePath = (
  orgId: string,
  conversationId: string | undefined,
  cursor?: { before?: string; after?: string }
) => {
  const query = new URLSearchParams(cursor);
  return `${messagesPath(orgId, conversationId)}${query.size ? `?${query}` : ""}`;
};

/**
 * 대화 창: 대화에 놓인 메시지 중 불러 둔 쪽들. 첫 쪽이 가장 최근 것이고 뒤로 갈수록 오래된 쪽이다. 쪽 안은 오래된 것부터다.
 * 쪽마다 `hasMore`는 그보다 오래된 메시지가 있는가, `before`는 그것을 받을 커서다(마지막 쪽의 것으로 더 오래된 쪽을 받는다).
 */
export type TranscriptData = InfiniteData<ConversationPage, string | null>;

export const transcriptWindowMax = 100;

/**
 * 대화 ID가 없으면 기본 대화다.
 * 새 메시지는 Event가 올 때 `catchUpConversation`이 가장 새 메시지 뒤의 것만 붙이므로, 창 focus·재연결의 다시 불러오기를 끄고 오래됨으로 보지 않는다.
 */
export function useConversation(orgId: string, conversationId?: string) {
  const queryClient = useQueryClient();
  return useInfiniteQuery({
    queryKey: queryKeys.conversation(orgId, conversationId),
    queryFn: ({ pageParam }) =>
      request(
        conversationPageSchema,
        pagePath(orgId, conversationId, pageParam ? { before: pageParam } : {})
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.hasMore ? last.before : undefined),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: notFoundIsFinal,
    meta: {
      liveRefresh: () =>
        catchUpConversation(queryClient, orgId, conversationId),
    },
  });
}

/** 아직 첫 쪽을 받지 않았으면 아무것도 하지 않는다. 서버의 새 메시지는 늘 받은 순서의 맨 뒤에 놓이므로 붙이기만 하면 된다. */
export async function catchUpConversation(
  queryClient: QueryClient,
  orgId: string,
  conversationId?: string
) {
  const key = queryKeys.conversation(orgId, conversationId);
  const newestCursor = (data: TranscriptData) => data.pages[0]?.after ?? null;
  for (;;) {
    const data = queryClient.getQueryData<TranscriptData>(key);
    if (!data) return;
    const base = newestCursor(data);
    const update = await (base === null
      ? fetchFirstPage(orgId, conversationId)
      : fetchArrivals(orgId, conversationId, base));
    let applied = false;
    queryClient.setQueryData<TranscriptData>(key, (old) => {
      if (!old || newestCursor(old) !== base) return old;
      applied = true;
      return update(old);
    });
    if (applied) return;
  }
}

async function fetchFirstPage(orgId: string, conversationId?: string) {
  const fresh = await request(
    conversationPageSchema,
    pagePath(orgId, conversationId)
  );
  return (): TranscriptData => ({ pages: [fresh], pageParams: [null] });
}

async function fetchArrivals(
  orgId: string,
  conversationId: string | undefined,
  after: string
) {
  let cursor = after;
  const arrived: ConversationPage[] = [];
  for (;;) {
    const page: ConversationPage = await request(
      conversationPageSchema,
      pagePath(orgId, conversationId, { after: cursor })
    );
    arrived.push(page);
    cursor = page.after ?? cursor;
    if (!page.hasMore) break;
  }
  return (old: TranscriptData) => appendArrivals(old, arrived);
}

export function appendArrivals(
  data: TranscriptData,
  arrived: readonly ConversationPage[]
): TranscriptData {
  const fresh = arrived.filter((p) => p.messages.length);
  if (!fresh.length) return data;
  const ids = new Set(fresh.flatMap((p) => p.messages.map((m) => m.id)));
  const pages = fresh
    .map((p) => ({ ...p, hasMore: p.before !== null }))
    .reverse();
  return {
    pages: [
      ...pages,
      ...data.pages.map((p) =>
        p.messages.some((m) => ids.has(m.id))
          ? { ...p, messages: p.messages.filter((m) => !ids.has(m.id)) }
          : p
      ),
    ],
    pageParams: [...pages.map(() => null), ...data.pageParams],
  };
}

export function trimTranscript(
  data: TranscriptData,
  { max = transcriptWindowMax, keep = conversationPageSize } = {}
): TranscriptData {
  let total = data.pages.reduce((n, p) => n + p.messages.length, 0);
  if (total <= max) return data;
  let { pages } = data;
  for (;;) {
    const [oldest, next] = [pages.at(-1), pages.at(-2)];
    if (!oldest || !next || next.before === null) break;
    if (total - oldest.messages.length < keep) break;
    total -= oldest.messages.length;
    pages = [...pages.slice(0, -2), { ...next, hasMore: true }];
  }
  if (pages === data.pages) return data;
  return { pages, pageParams: data.pageParams.slice(0, pages.length) };
}

export function trimConversation(
  queryClient: QueryClient,
  orgId: string,
  conversationId?: string
) {
  queryClient.setQueryData<TranscriptData>(
    queryKeys.conversation(orgId, conversationId),
    (old) => old && trimTranscript(old)
  );
}

/** 처음 그리기 전은 빈 목록이다. */
export type ListShape = {
  first: string | undefined;
  last: string | undefined;
  count: number;
};

export const listShape = (messages: readonly { id: string }[]): ListShape => ({
  first: messages[0]?.id,
  last: messages.at(-1)?.id,
  count: messages.length,
});

/** 위에 오래된 쪽을 붙이기 직전 보던 맨 위 메시지와 그 위치. */
export type ScrollAnchor = { id: string; offset: number };

export type ScrollSituation = {
  anchor: ScrollAnchor | null;
  following: boolean;
  /** `맨 아래로`를 눌러 내려가는 중이다. */
  jumping: boolean;
};

export type ScrollAction =
  | { scroll: "restore_anchor"; anchor: ScrollAnchor }
  | { scroll: "pin_bottom" | "glide_bottom" | "stay" };

export function afterListChange(
  before: ListShape,
  after: readonly { id: string }[],
  situation: ScrollSituation
): ScrollAction & { arrivals: number } {
  if (before.count === 0) return { scroll: "pin_bottom", arrivals: 0 };
  const now = listShape(after);
  const action: ScrollAction =
    now.first !== before.first && situation.anchor
      ? { scroll: "restore_anchor", anchor: situation.anchor }
      : !situation.following
        ? { scroll: "stay" }
        : { scroll: situation.jumping ? "glide_bottom" : "pin_bottom" };
  if (now.last === before.last) return { ...action, arrivals: 0 };
  const index = after.findIndex((m) => m.id === before.last);
  return {
    ...action,
    arrivals: Math.max(0, index === -1 ? 1 : after.length - 1 - index),
  };
}

export const shouldTrim = (
  count: number,
  { following, loadingOlder }: { following: boolean; loadingOlder: boolean }
) => count > transcriptWindowMax && following && !loadingOlder;
