/** 무엇을 하던 문장이 어느 기록의 행을 돌려주는지. 저장된 내용은 싣지 않는다. */
export type RowUse = {
  readonly operation: string;
  readonly entity: string;
  readonly id?: string;
  readonly organizationId?: string;
};

export class RowCountBroken extends Error {
  override readonly name = "RowCountBroken";
  readonly code = "INVARIANT_BROKEN";
  readonly use: RowUse;
  readonly expected = 1;
  readonly actual: number;
  constructor(use: RowUse, actual: number) {
    super(`${use.operation} gave ${actual} ${use.entity} rows, not one`);
    this.use = use;
    this.actual = actual;
  }
}

/** 늘 한 행을 돌려주는 문장(`RETURNING`, 묶지 않은 집계, 값 하나를 내는 SQL)의 결과 전체를 받는다. 없을 수 있는 읽기에는 쓰지 않는다. */
export function exactlyOne<R extends object>(
  rows: readonly R[],
  use: RowUse
): R {
  const [row] = rows;
  if (row === undefined || rows.length !== 1)
    throw new RowCountBroken(use, rows.length);
  return row;
}
