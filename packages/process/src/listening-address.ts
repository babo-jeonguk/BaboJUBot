import type net from "node:net";
import { invariantBroken } from "@babojubot/contracts";

/** TCP로 듣는 서버의 주소. 파이프에서 듣거나 듣지 않는 서버에는 없다. */
export function listeningAddress(
  server: Pick<net.Server, "address">
): net.AddressInfo {
  const at = server.address();
  if (at === null || typeof at === "string")
    return invariantBroken("the server is not listening on a TCP port");
  return at;
}
