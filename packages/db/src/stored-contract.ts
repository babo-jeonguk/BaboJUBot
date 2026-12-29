import { diagnostic } from "@babojubot/contracts/diagnostic";

/** 어느 표의 어느 행을 무엇으로 읽었는지. 저장된 내용은 싣지 않는다. */
export type StoredSite = {
  readonly table: string;
  readonly id: string | number;
  readonly reading: string;
};

/** 저장된 행이 계약과 맞지 않는다. 사용자의 입력 오류도, 없는 기록도 아니다. 확인의 실패는 저장된 칸 이름을 담을 수 있어 원인으로 싣지 않는다. */
export class StoredContractError extends Error {
  override readonly name = "StoredContractError";
  readonly code = "STORED_CONTRACT_BROKEN";
  readonly site: StoredSite;
  constructor(site: StoredSite) {
    super("a stored row does not match its contract");
    this.site = site;
  }
}

type Contract<T> = {
  safeParse(raw: unknown): { success: true; data: T } | { success: false };
};

/** 진단은 여기서 남긴다. 부르는 쪽의 진단은 실패의 code만 실어 어느 행인지 알 수 없다. */
export function brokenStored(site: StoredSite): never {
  diagnostic(
    "error",
    "db.stored-contract-broken",
    "a stored row does not match its contract; what needed it fails",
    { fields: { ...site } }
  );
  throw new StoredContractError(site);
}

export function readStored<T>(
  site: StoredSite,
  contract: Contract<T>,
  raw: unknown
): T {
  const read = contract.safeParse(raw);
  return read.success ? read.data : brokenStored(site);
}
