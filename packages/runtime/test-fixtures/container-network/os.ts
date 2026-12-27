// `node:os`의 대역: --network none의 컨테이너에는 loopback만 있다.
import * as real from "node:os";

export * from "node:os";

export const networkInterfaces: typeof real.networkInterfaces = () => ({
  lo: [
    {
      address: "127.0.0.1",
      netmask: "255.0.0.0",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: true,
      cidr: "127.0.0.1/8",
    },
  ],
});

export default { ...real, networkInterfaces };
