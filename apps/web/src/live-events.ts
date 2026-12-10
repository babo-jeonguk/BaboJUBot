import {
  eventStreamPath,
  orIfUnreadable,
  streamFrameSchema,
} from "@babojubot/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { queryKeys } from "./api.ts";
import { createLiveRefresh } from "./live-refresh.ts";

export function useLiveEvents() {
  const queryClient = useQueryClient();
  useEffect(() => {
    // E2E가 늦은 응답을 붙잡은 동안 후속 Event를 처리했는지 확인하는 관찰점이다.
    // 보이지 않는 data 속성이라 화면·화면 읽기에 영향이 없다.
    const root = document.documentElement;
    const live = createLiveRefresh(queryClient, {
      onQueued: (queryHashes) => {
        if (queryHashes.length > 0)
          root.dataset.liveRefreshQueued = JSON.stringify(queryHashes);
        else delete root.dataset.liveRefreshQueued;
      },
    });
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let stopped = false;

    const connect = () => {
      const url = new URL(eventStreamPath, location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(url);
      socket.onmessage = (message) => {
        const frame = orIfUnreadable(
          () => streamFrameSchema.safeParse(JSON.parse(String(message.data))),
          undefined
        );
        if (!frame?.success) return;
        switch (frame.data.type) {
          case "ready":
            attempt = 0;
            live.refresh();
            return;
          case "settings_changed":
            live.refresh({ queryKey: queryKeys.providers, exact: true });
            return;
          case "event": {
            const { event } = frame.data;
            live.refresh({ queryKey: queryKeys.organizations, exact: true });
            live.refresh({
              queryKey: queryKeys.organization(event.organizationId),
            });
            live.refresh({ queryKey: queryKeys.inbox });
            live.refresh({ queryKey: queryKeys.overview });
            return;
          }
        }
      };
      socket.onclose = () => {
        if (stopped) return;
        retry = setTimeout(connect, Math.min(1_000 * 2 ** attempt++, 10_000));
      };
    };
    connect();

    return () => {
      stopped = true;
      clearTimeout(retry);
      socket?.close();
      live.dispose();
    };
  }, [queryClient]);
}
