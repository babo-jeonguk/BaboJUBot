import { invariantBroken } from "./failure.ts";

/** 정해 둔 목록에서 번호 순서로 고르고, 목록보다 큰 번호는 처음부터 다시 센다. */
export function cyclic<const T extends readonly [unknown, ...unknown[]]>(
  options: T,
  index: number
): T[number] {
  const option: T[number] | undefined = options[index % options.length];
  if (option === undefined)
    invariantBroken(`${index} is not a count, so it picks no option`);
  return option;
}
