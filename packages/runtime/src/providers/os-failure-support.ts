// `vi.mock("node:os")` 대역의 factory가 이 파일을 불러오므로 `node:os`를 값으로 불러오는 모듈은 불러오지 않는다(`call-arming`은 값으로 불러오지 않는다).
// 값으로 불러오면 대역이 만들어지기 전에 자기 자신을 기다려 시험이 불러오는 단계에서 멈춘다.
import type * as osModule from "node:os";

import {
  callArming,
  type TieredArmingOwner,
} from "@babojubot/process/call-arming";

// 주소 조회에는 고를 경로가 없으므로 결함은 그 시험이 부른 제품 호출의 문맥에 묶는다(`failingInterfacesDuring`).
// 시험 파일에서: `vi.mock("node:os", async (importOriginal) => (await import("./os-failure-support.ts")).failingOs(await importOriginal()))`.

/** 주소 조회 결함. 시험이 `failing`을 켠 동안 그 호출 안의 조회가 실패하고, 실패시킨 조회 수를 `failed`에 센다. */
type InterfaceFault = { cause: string; failing: boolean; failed: number };
const interfaceCalls = callArming<InterfaceFault>();

/**
 * Node가 그 조회(libuv `uv_interface_addresses`) 실패에 던지는 것과 같은 모양(`code: "ERR_SYSTEM_ERROR"`, `info`에 원인 코드·syscall)으로 던진다.
 * 무장은 `owner`가 맡아 정리의 첫 동기 단계에서 끝낸다.
 */
export function failingInterfacesDuring<T>(
  owner: TieredArmingOwner,
  cause: string,
  call: (fault: InterfaceFault) => T
) {
  const fault: InterfaceFault = { cause, failing: false, failed: 0 };
  const result = interfaceCalls.run(fault, () => call(fault), owner);
  return { fault, result };
}

const interfacesUnread = (cause: string) =>
  Object.assign(
    new Error(
      `A system error occurred: uv_interface_addresses returned ${cause}`
    ),
    {
      code: "ERR_SYSTEM_ERROR",
      info: { code: cause, syscall: "uv_interface_addresses" },
    }
  );

export function failingOs(real: typeof osModule) {
  const passThrough = real.networkInterfaces;
  const networkInterfaces: typeof real.networkInterfaces = () => {
    const fault = interfaceCalls.current();
    if (!fault?.failing) return passThrough();
    fault.failed += 1;
    throw interfacesUnread(fault.cause);
  };
  return {
    ...real,
    networkInterfaces,
    default: { ...real, networkInterfaces },
  };
}
