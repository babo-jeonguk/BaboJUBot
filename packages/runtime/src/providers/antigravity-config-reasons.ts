export const cleanupReasons = [
  "not_checkable",
  "unmarked",
  "not_regular",
  "changed",
  "restored",
  "kept_aside",
  "handle_not_closed",
] as const;
export type ScriptCleanupReason = (typeof cleanupReasons)[number];
