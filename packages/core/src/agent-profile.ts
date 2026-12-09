import type {
  AgentAppearance,
  NewEvent,
  UpdateAgentProfileInput,
} from "@babojubot/contracts";

type ProfileAgent = {
  id: string;
  organizationId: string;
  name: string;
  appearance: AgentAppearance;
};

/** Lead가 이름으로 팀원을 부르므로 만들기·바꾸기 모두 이 열쇠로 겹침을 본다. DB의 `lower(name)` 고유 색인은 경합의 마지막 방어선이다. */
export const agentNameKey = (name: string) =>
  name.trim().toLocaleLowerCase("und");

export const isAgentNameTaken = (name: string, names: Iterable<string>) => {
  const key = agentNameKey(name);
  for (const other of names) if (agentNameKey(other) === key) return true;
  return false;
};

const sameAppearance = (a: AgentAppearance, b: AgentAppearance) =>
  a.color === b.color &&
  a.eyes === b.eyes &&
  a.mouth === b.mouth &&
  a.accessory === b.accessory;

export function planAgentProfileChange(
  agent: ProfileAgent,
  input: UpdateAgentProfileInput,
  otherNames: string[]
):
  | {
      update: { name?: string; appearance?: AgentAppearance };
      event: NewEvent;
    }
  | "unchanged"
  | "name_taken" {
  const name =
    input.name !== undefined && input.name !== agent.name
      ? input.name
      : undefined;
  if (name !== undefined && isAgentNameTaken(name, otherNames))
    return "name_taken";
  const appearance =
    input.appearance && !sameAppearance(input.appearance, agent.appearance)
      ? input.appearance
      : undefined;
  if (name === undefined && appearance === undefined) return "unchanged";
  return {
    update: {
      ...(name !== undefined && { name }),
      ...(appearance && { appearance }),
    },
    event: {
      organizationId: agent.organizationId,
      type: "agent.profile_changed",
      payload: {
        by: "owner",
        agentId: agent.id,
        name: name === undefined ? null : { from: agent.name, to: name },
        appearance: appearance ?? null,
      },
    },
  };
}
