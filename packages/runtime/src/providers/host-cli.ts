import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ModelOption } from "@babojubot/contracts";
import { orIfUnreadable } from "@babojubot/contracts";
import { providerEnvironment, saysLoginProblem } from "./process.ts";
import { record } from "./record.ts";

const hostLoginVariables = [
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;

export const isExplicitlySignedOut = (text: string): boolean =>
  /\b(?:not logged in|not signed in|not authenticated|logged out|signed out|must be logged in|must be signed in|please (?:log ?in|sign ?in)|log ?in required|sign ?in required|authentication required)\b/i.test(
    stripVTControlCharacters(text)
  );

export const isPositiveLoginLine = (text: string): boolean => {
  const clean = stripVTControlCharacters(text);
  if (
    isExplicitlySignedOut(clean) ||
    /\b(?:401|unauthori[sz]ed|failed|error|expired|invalid|revoked|previously)\b/i.test(
      clean
    )
  )
    return false;
  return /\b(?:you are logged in|you are signed in|logged in (?:with|as|to)\b|signed in (?:with|as|to)\b|authenticated (?:with|as)\b)/i.test(
    clean
  );
};

export const hasPositiveLoginLine = (text: string): boolean =>
  stripVTControlCharacters(text)
    .split("\n")
    .some((line) => isPositiveLoginLine(line));

/** `"Authenticated with ..."` 같은 정상 로그인 안내 줄은 빼 `saysLoginProblem`의 `authenticat` 오탐을 막는다. */
export const isAuthProblem = (text: string): boolean => {
  const clean = stripVTControlCharacters(text);
  for (const line of clean.split("\n")) {
    if (!line.trim() || isPositiveLoginLine(line)) continue;
    if (saysLoginProblem(line) || isExplicitlySignedOut(line)) return true;
  }
  return false;
};

export function probeErrorFields(error: unknown): {
  code: string | number | undefined;
  stdout: string;
  stderr: string;
} {
  const fields = record(error);
  const rawCode = fields.code;
  const code =
    typeof rawCode === "string" || typeof rawCode === "number"
      ? rawCode
      : undefined;
  return {
    code,
    stdout: typeof fields.stdout === "string" ? fields.stdout : "",
    stderr: typeof fields.stderr === "string" ? fields.stderr : "",
  };
}

export function dedupeModelOptions(
  entries: Iterable<{ id: string; label?: string }>
): ModelOption[] {
  const seen = new Set<string>();
  const models: ModelOption[] = [];
  for (const entry of entries) {
    const id = entry.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = entry.label?.trim() ?? "";
    models.push({ id, label: label || id });
  }
  return models;
}

function findBalancedEnd(text: string, start: number): number {
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseJsonContainer(text: string): unknown {
  if (!text) return undefined;
  const parsed = orIfUnreadable((): unknown => JSON.parse(text), undefined);
  return parsed !== null && typeof parsed === "object" ? parsed : undefined;
}

/** `[1] Loading...` 같은 무관한 브래킷 조각은 `accept`가 거르므로 뒤따르는 실제 JSON을 놓치지 않는다. */
function findJsonMatch<T>(
  text: string,
  openers: readonly ("{" | "[")[],
  accept: (value: unknown) => T | undefined
): T | undefined {
  const trimmed = stripVTControlCharacters(text).trim();
  const whole = parseJsonContainer(trimmed);
  if (whole !== undefined) {
    const accepted = accept(whole);
    if (accepted !== undefined) return accepted;
  }
  const scan = (lineStartOnly: boolean): T | undefined => {
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch !== "{" && ch !== "[") continue;
      if (!openers.includes(ch)) continue;
      if (lineStartOnly && i > 0 && trimmed[i - 1] !== "\n") continue;
      const end = findBalancedEnd(trimmed, i);
      if (end < 0) continue;
      const parsed = parseJsonContainer(trimmed.slice(i, end + 1));
      if (parsed === undefined) continue;
      const accepted = accept(parsed);
      if (accepted !== undefined) return accepted;
    }
    return undefined;
  };
  return scan(true) ?? scan(false);
}

export function extractJsonObject(
  text: string
): Record<string, unknown> | undefined {
  return findJsonMatch(text, ["{"], (value) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? record(value)
      : undefined
  );
}

function modelOptionsFromArray(
  items: readonly unknown[]
): ModelOption[] | undefined {
  const entries: { id: string; label?: string }[] = [];
  for (const item of items) {
    let rawId: string;
    let rawLabel: string | undefined;
    if (typeof item === "string") {
      rawId = item;
    } else if (
      item !== null &&
      typeof item === "object" &&
      !Array.isArray(item)
    ) {
      const row = record(item);
      rawId =
        typeof row.model_id === "string"
          ? row.model_id
          : typeof row.id === "string"
            ? row.id
            : "";
      rawLabel =
        typeof row.model_name === "string"
          ? row.model_name
          : typeof row.name === "string"
            ? row.name
            : typeof row.label === "string"
              ? row.label
              : undefined;
    } else {
      return undefined;
    }
    entries.push({ id: rawId, label: rawLabel });
  }
  return dedupeModelOptions(entries);
}

/** `[2]` 같은 숫자 배열은 모델 목록이 아니므로 `undefined`를 돌려줘 평문 파서로 이어 가게 한다. */
export function extractJsonModels(text: string): ModelOption[] | undefined {
  return findJsonMatch(text, ["{", "["], (value) => {
    if (Array.isArray(value)) {
      if (value.length === 0) return undefined;
      const parsed = modelOptionsFromArray(value);
      return parsed && parsed.length > 0 ? parsed : undefined;
    }
    if (value !== null && typeof value === "object") {
      const candidate = record(value).models;
      if (!Array.isArray(candidate)) return undefined;
      return modelOptionsFromArray(candidate);
    }
    return undefined;
  });
}

export function parsePlainBulletModels(stdout: string): ModelOption[] {
  const entries: { id: string }[] = [];
  for (const row of stripVTControlCharacters(stdout).split("\n")) {
    const match = /^\s*[*+-]\s+(\S+)(.*)$/.exec(row);
    const id = match?.[1];
    if (!id) continue;
    if (!/^[A-Za-z][A-Za-z0-9._:/-]*[A-Za-z0-9]$/.test(id)) continue;
    const rest = match?.[2] ?? "";
    const trimmedRest = rest.trim();
    const hasNoTrailing = trimmedRest === "";
    const hasParenthetical = /^\([^)]*\)/.test(trimmedRest);
    const hasColumnDescription = /^\s{2,}\S/.test(rest);
    const isStructuredModelId = id === "auto" || /[0-9._:/-]/.test(id);
    const valid =
      (hasNoTrailing && (/\d/.test(id) || id === "auto")) ||
      ((hasParenthetical || hasColumnDescription) && isStructuredModelId);
    if (!valid) continue;
    entries.push({ id });
  }
  return dedupeModelOptions(entries);
}

export function parseCliModels(stdout: string): ModelOption[] {
  return extractJsonModels(stdout) ?? parsePlainBulletModels(stdout);
}

export function hostProviderEnvironment(
  connectionId: string
): NodeJS.ProcessEnv {
  const userHome = process.env.HOME || os.homedir();
  const localBin = path.join(userHome, ".local", "bin");
  const extra: NodeJS.ProcessEnv = {
    PATH: [localBin, process.env.PATH]
      .filter((part) => part)
      .join(path.delimiter),
  };
  for (const name of hostLoginVariables) {
    if (Object.hasOwn(process.env, name) && process.env[name] !== undefined)
      extra[name] = process.env[name];
  }
  return providerEnvironment(connectionId, userHome, extra);
}
