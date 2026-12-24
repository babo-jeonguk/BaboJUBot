export type ModelListFailureDetail =
  | {
      code:
        | "CATALOG_SHAPE"
        | "SESSION_LIST_SHAPE"
        | "PAGE_SHAPE"
        | "NO_MODELS"
        | "NOT_READY"
        | "ABORTED"
        | "TIMED_OUT";
    }
  | { code: "CLEANUP_FAILED"; causes: readonly string[] }
  | { code: "REJECTED"; rpcCode: number | undefined };

export type ModelListFailureCode = ModelListFailureDetail["code"];

export class ModelListFailure extends Error {
  override readonly name = "ModelListFailure";
  readonly detail: ModelListFailureDetail;
  readonly code: ModelListFailureCode;
  readonly causes: readonly string[] | undefined;
  readonly rpcCode: number | undefined;
  constructor(
    detail: ModelListFailureDetail,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.detail = detail;
    this.code = detail.code;
    this.causes = "causes" in detail ? detail.causes : undefined;
    this.rpcCode = "rpcCode" in detail ? detail.rpcCode : undefined;
  }
}
