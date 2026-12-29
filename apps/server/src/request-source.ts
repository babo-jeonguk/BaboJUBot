import { normalizeHost } from "@babojubot/contracts";
import type express from "express";
import type http from "node:http";
import { ServerStartRefused } from "./server-start-refused.ts";

/** 서버를 이름이나 HTTPS proxy로 여는 출처. */
export type PublicOrigin = { origin: string; host: string };

/** 쉼표로 적은 출처를 브라우저가 `Origin`에 쓰는 모양 그대로만 받는다. 빈 항목도 틀린 항목이다. */
export function readPublicOrigins(value: string | undefined): PublicOrigin[] {
  if (!value?.trim()) return [];
  return value
    .split(",")
    .map((text) => text.trim())
    .map((text, index) => {
      const url = URL.parse(text);
      if (
        !url ||
        !["http:", "https:"].includes(url.protocol) ||
        url.origin !== text ||
        text.includes("*") ||
        normalizeHost(url.hostname) === null
      )
        throw new ServerStartRefused({
          code: "PUBLIC_ORIGIN_INVALID",
          position: index + 1,
        });
      return { origin: url.origin, host: url.host };
    });
}

export const authority = ({ host, port }: { host: string; port: number }) =>
  `${host.includes(":") ? `[${host}]` : host}:${port}`;

/** 소켓이 알린 주소를 브라우저가 쓰는 모양으로. IPv4를 받는 IPv6 소켓은 IPv4 주소 앞에 `::ffff:`를 붙인다. */
export const socketAddress = (address: string) =>
  address.replace(/^::ffff:(?=\d+\.)/, "");

/** 연결을 받은 주소를 브라우저가 `Host`에 쓰는 모양으로. */
function receivedAt({
  localAddress,
  localPort,
}: http.IncomingMessage["socket"]) {
  if (localAddress === undefined || localPort === undefined) return undefined;
  return authority({
    host: socketAddress(localAddress),
    port: localPort,
  }).replace(/:80$/, "");
}

/**
 * 믿는 주소로 왔고 다른 사이트의 화면이 시킨 요청이 아닌지. `Host`까지 보아야 이름을 이 컴퓨터로 돌린 사이트를 막는다.
 * `Origin`은 브라우저가 상태를 바꾸는 요청과 WebSocket에 늘 붙이고, 프로그램과 화면 이동의 요청에는 없다.
 */
export function fromTrustedSource(
  req: http.IncomingMessage,
  publicOrigins: readonly PublicOrigin[]
): boolean {
  const [host, ...otherHosts] = req.headersDistinct.host ?? [];
  if (host === undefined || otherHosts.length > 0) return false;
  const origins = publicOrigins
    .filter((known) => known.host === host)
    .map((known) => known.origin);
  if (
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) ||
    host === receivedAt(req.socket)
  )
    origins.push(`http://${host}`);
  if (origins.length === 0) return false;
  const sent = req.headersDistinct.origin;
  if (sent === undefined) return true;
  const [origin, ...otherOrigins] = sent;
  return (
    origin !== undefined &&
    otherOrigins.length === 0 &&
    origins.includes(origin)
  );
}

/** 앱의 맨 앞에 건다. 뒤에 거는 것은 모두 이 확인을 지난 요청만 받는다. */
export const refuseUntrustedSource =
  (publicOrigins: readonly PublicOrigin[]): express.RequestHandler =>
  (req, res, next) => {
    if (fromTrustedSource(req, publicOrigins)) return next();
    res.status(403);
    if (/^\/api(\/|$)/i.test(req.path))
      res.json({ error: { code: "forbidden" } });
    else
      res
        .type("text/plain")
        .send(
          `이 주소로 온 요청은 받지 않습니다. 서버를 켠 컴퓨터에서 localhost로 접속하거나, 지금 쓰는 주소를 서버의 환경 변수 BABOJUBOT_PUBLIC_ORIGINS에 적고(예: https://research.example) 서버를 다시 시작하세요.\n`
        );
  };
