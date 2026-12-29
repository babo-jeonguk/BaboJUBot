import { diagnostic } from "@babojubot/contracts/diagnostic";

/** 어느 표의 어느 행을 무엇으로 읽었는지. 저장된 내용은 싣지 않는다. */
export type StoredSite = {
  readonly table: string;
  readonly id: string | number;
  readonly reading: string;
};

/** 저장된 행이 계약과 맞지 않는다. 사용자의 입력 오류도, 없는 기록도 아니다. */
export class StoredContractError extends Error {
  override readonly name = "StoredContractError";
  readonly code = "STORED_CONTRACT_BROKEN";
  readonly site: StoredSite;
  constructor(site: StoredSite, cause: unknown) {
    super("a stored row does not match its contract", { cause });
    this.site = site;
  }
}

type Contract<T> = {
  safeParse(
    raw: unknown
  ): { success: true; data: T } | { success: false; error: Error };
};

/** 진단은 여기서 남긴다. 부르는 쪽의 진단은 실패의 code만 실어 어느 행인지 알 수 없다. */
export function brokenStored(site: StoredSite, cause: Error): never {
  diagnostic(
    "error",
    "db.stored-contract-broken",
    "a stored row does not match its contract; what needed it fails",
    { fields: { ...site }, cause }
  );
  throw new StoredContractError(site, cause);
}

export function readStored<T>(
  site: StoredSite,
  contract: Contract<T>,
  raw: unknown
): T {
  const read = contract.safeParse(raw);
  return read.success ? read.data : brokenStored(site, read.error);
}
