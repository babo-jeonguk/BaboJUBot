import http from "node:http";
import https from "node:https";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// 개발 중 API와 Event stream은 같은 origin의 /api로 서버에 넘긴다.
const api = process.env.BABOJUBOT_API ?? "http://127.0.0.1:3100";

// 요청마다 새 연결을 열지 않는다. 시한이 있는 agent만 서버가 알린 유휴 시한(`Keep-Alive: timeout`)보다 먼저 연결을 버려, 서버가 닫는
// 연결에 요청을 보내지 않는다.
const { Agent } = new URL(api).protocol === "https:" ? https : http;
const apiConnections = new Agent({ keepAlive: true, timeout: 60_000 });

/** 유휴 연결을 preview가 먼저 닫지 않는다. 알린 유휴 시한을 따르지 않는 클라이언트의 요청이 닫히는 연결에 걸리지 않게 한다. */
const keepIdlePreviewConnections: Plugin = {
  name: "keep-idle-preview-connections",
  configurePreviewServer: ({ httpServer }) => {
    if ("keepAliveTimeout" in httpServer) httpServer.keepAliveTimeout = 0;
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), keepIdlePreviewConnections],
  server: {
    host: "127.0.0.1",
    port: Number(process.env.WEB_PORT ?? 5173),
    strictPort: true,
    proxy: { "/api": { target: api, ws: true, agent: apiConnections } },
  },
});
