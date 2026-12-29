import net from "node:net";
import { listeningAddress } from "@babojubot/process";

/** 번호만이므로 다른 프로세스가 먼저 잡을 수 있다. 실제로 잡았는지는 그 port를 bind하는 쪽이 확인한다(`startEmbeddedCluster`). */
export function candidatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = listeningAddress(server);
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}
