import path from "node:path";
import type { Execution } from "@babojubot/contracts";

export class OrganizationIdRefusal extends Error {
  override readonly name = "OrganizationIdRefusal";
  readonly code = "ORGANIZATION_ID_NOT_UUID";
  readonly organizationId: string;
  constructor(organizationId: string) {
    super("organization id must be a UUID");
    this.organizationId = organizationId;
  }
}

/** 이 module만 만든다. private 칸이 있어 같은 모양의 값이나 경로 문자열은 이 형이 되지 않는다. */
class IssuedHome<Where extends Execution> {
  readonly execution: Where;
  readonly #path: string;
  constructor(execution: Where, home: string) {
    this.execution = execution;
    this.#path = home;
  }
  get path(): string {
    return this.#path;
  }
}
export type HostHome = IssuedHome<"host">;
export type ContainerHome = IssuedHome<"container">;
/** 프로그램이 제 설정과 세션을 두는 폴더. 격리 실행과 이 컴퓨터의 실행은 같은 조직이어도 함께 쓰지 않는다. */
export type ProductHome = HostHome | ContainerHome;

export function connectionFolders(dataDir: string, connectionId: string) {
  // 연결 폴더에는 로그인 원본이 있어, 조직의 홈은 그 밖에 둔다.
  const connection = path.resolve(dataDir, "providers", connectionId);
  const organizationHome = (execution: Execution, organizationId: string) => {
    if (!/^[0-9a-f-]{36}$/i.test(organizationId))
      throw new OrganizationIdRefusal(organizationId);
    return path.resolve(
      dataDir,
      "product-homes",
      execution,
      connectionId,
      "organizations",
      organizationId
    );
  };
  const host = (organizationId: string): HostHome =>
    new IssuedHome("host", organizationHome("host", organizationId));
  return {
    connection,
    host,
    home(organizationId: string, execution: Execution): ProductHome {
      switch (execution) {
        case "host":
          return host(organizationId);
        case "container":
          return new IssuedHome(
            "container",
            organizationHome("container", organizationId)
          );
      }
    },
    /** 파일 링크를 만들 수 없는 컴퓨터에서는 로그인을 이을 수 없어, 이 컴퓨터의 실행이 연결 폴더에서 그대로 돈다. */
    withoutLinks: (): HostHome => new IssuedHome("host", connection),
  };
}
