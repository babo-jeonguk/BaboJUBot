/** 대역 엔진이 받는 요청 모양. 제품이 실제로 보내는 것만 둔다. */
export type FakeDockerRequest =
  | {
      kind: "run";
      options: Map<string, string[]>;
      variables: Map<string, string>;
      program: string;
      programArgs: string[];
    }
  | { kind: "rm"; name: string }
  | { kind: "container inspect"; name: string }
  | { kind: "context inspect" }
  | { kind: "info" }
  | { kind: "image inspect" }
  | { kind: "ps" };
