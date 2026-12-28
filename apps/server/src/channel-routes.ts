import type { ChannelRoute } from "@babojubot/contracts";
import express from "express";

/** 채널 adapter의 경로(webhook·가짜 채널 화면 등)를 담는 router. adapter는 받기를 시작할 때 `routes`로 건다. */
export function channelRoutes() {
  const router = express.Router();
  const handling =
    (route: ChannelRoute): express.RequestHandler =>
    async (req, res) => {
      const { status, body } = await route({
        params: req.params as Record<string, string>,
        headers: req.headers,
        body: req.body,
      });
      res.status(status).json(body);
    };
  return {
    router,
    routes: {
      get: (path: string, route: ChannelRoute) =>
        router.get(path, handling(route)),
      post: (path: string, route: ChannelRoute) =>
        router.post(path, handling(route)),
    },
  };
}
