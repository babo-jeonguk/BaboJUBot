/** 사람이나 운영체제가 신호로 멈춘 것이다. */
export class StoppedBySignal extends Error {
  override readonly name = "StoppedBySignal";
  readonly code = "STOPPED_BY_SIGNAL";
  readonly detail: { signal: NodeJS.Signals };

  constructor(signal: NodeJS.Signals) {
    super(`stopped by ${signal}`);
    this.detail = { signal };
  }
}
