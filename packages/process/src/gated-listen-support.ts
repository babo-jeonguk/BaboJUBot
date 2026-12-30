import { present } from "@babojubot/contracts/testing";
import net from "node:net";

/** 공용 prototype·전역을 바꾸지 않는 인스턴스다. 범용 가짜 서버가 아니라 듣기의 때만 시험에 맡긴다. */
export class GatedListen extends net.Server {
  #asked: unknown[] | undefined;

  override listen(...args: unknown[]): this {
    this.#asked = args;
    return this;
  }

  /** 청받은 듣기를 시작한다. 아직 청받지 않았으면 던진다. */
  open() {
    const asked = present(this.#asked, "the listen call of the gated server");
    Reflect.apply(super.listen, this, asked);
  }
}
