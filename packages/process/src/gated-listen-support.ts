import net from "node:net";

/**
 * 듣기를 시험이 열 때까지(`open`) 미루는 서버. 시험이 만들어 획득에 넘기거나(`create`) 대역이 돌려주는 인스턴스다(공용 prototype·전역을
 * 바꾸지 않는다). 듣기를 청받으면 그 인수만 남기고, `open`이 그 인수로 듣기 시작한다. 범용 가짜 서버가 아니라 듣기의 때만 시험에 맡긴다.
 */
export class GatedListen extends net.Server {
  #asked: Parameters<net.Server["listen"]> | undefined;

  override listen(...args: unknown[]): this {
    this.#asked = args as Parameters<net.Server["listen"]>;
    return this;
  }

  /** 청받은 듣기를 시작한다. 아직 청받지 않았으면 던진다. */
  open() {
    if (!this.#asked)
      throw new Error("the gated server was not asked to listen");
    super.listen(...this.#asked);
  }
}
