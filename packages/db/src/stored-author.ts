import { invariantBroken } from "@babojubot/contracts";

type AuthorColumns<A extends string> = {
  author: A | "agent";
  agentId: string | null;
  runId: string | null;
};

/** 에이전트가 쓴 행에만 에이전트와 실행 시도가 함께 있다. `at`은 표와 행 번호다. */
export function storedAuthor<A extends "owner" | "copy">(
  { author, agentId, runId }: AuthorColumns<A>,
  at: string
): { author: A } | { author: "agent"; agentId: string; runId: string } {
  if (author === "agent") {
    if (agentId === null || runId === null)
      return invariantBroken(`${at} has an agent author without its ids`);
    return { author, agentId, runId };
  }
  if (agentId !== null || runId !== null)
    return invariantBroken(`${at} has agent ids without an agent author`);
  return { author };
}
