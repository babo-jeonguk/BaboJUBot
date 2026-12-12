/** 되돌리기 버튼을 누를 수 있게 충분히 오래 보인다. */
export const toastDurationMs = 10_000;
export const toastStackLimit = 3;

export type ToastEntry<T> = T & {
  id: number;
  /** 멈춘 뒤 남은 시간. 흐르는 중이면 `runningSince`부터 이만큼 남았었다. */
  remainingMs: number;
  /** 마우스를 올리거나 포커스가 안에 있어 멈췄거나, 아직 차례를 기다리면 없다. */
  runningSince: number | null;
  shown: boolean;
};

export function pushToast<T>(
  stack: readonly ToastEntry<T>[],
  toast: T & { id: number },
  now: number
): readonly ToastEntry<T>[] {
  const shown = stack.length < toastStackLimit;
  return [
    ...stack,
    {
      ...toast,
      remainingMs: toastDurationMs,
      runningSince: shown ? now : null,
      shown,
    },
  ];
}

export const visibleToasts = <T>(stack: readonly ToastEntry<T>[]) =>
  stack.filter((t) => t.shown);

function promote<T>(
  stack: readonly ToastEntry<T>[],
  now: number
): readonly ToastEntry<T>[] {
  if (stack.slice(0, toastStackLimit).every((t) => t.shown)) return stack;
  return stack.map((t, index) =>
    index < toastStackLimit && !t.shown
      ? { ...t, shown: true, runningSince: now }
      : t
  );
}

export function holdToast<T>(
  stack: readonly ToastEntry<T>[],
  id: number,
  now: number
): readonly ToastEntry<T>[] {
  return update(stack, id, (t) =>
    !t.shown || t.runningSince === null
      ? t
      : {
          ...t,
          remainingMs: t.remainingMs - (now - t.runningSince),
          runningSince: null,
        }
  );
}

export function releaseToast<T>(
  stack: readonly ToastEntry<T>[],
  id: number,
  now: number
): readonly ToastEntry<T>[] {
  return update(stack, id, (t) =>
    t.shown && t.runningSince === null ? { ...t, runningSince: now } : t
  );
}

/** 바뀐 토스트가 없으면 같은 더미라 화면이 다시 그리지 않는다. */
function update<T>(
  stack: readonly ToastEntry<T>[],
  id: number,
  change: (toast: ToastEntry<T>) => ToastEntry<T>
): readonly ToastEntry<T>[] {
  const index = stack.findIndex((t) => t.id === id);
  if (index < 0) return stack;
  const changed = change(stack[index]!);
  return changed === stack[index] ? stack : stack.with(index, changed);
}

export function dismissToast<T>(
  stack: readonly ToastEntry<T>[],
  id: number,
  now: number
): readonly ToastEntry<T>[] {
  const left = stack.filter((t) => t.id !== id);
  return left.length === stack.length ? stack : promote(left, now);
}

const endsAt = (t: ToastEntry<unknown>) =>
  t.runningSince === null ? null : t.runningSince + t.remainingMs;

/** 모두 멈췄거나 토스트가 없으면 `null`이다. */
export function nextExpiry(stack: readonly ToastEntry<unknown>[]) {
  const ends = stack.flatMap((t) => endsAt(t) ?? []);
  return ends.length ? Math.min(...ends) : null;
}

export function expireToasts<T>(
  stack: readonly ToastEntry<T>[],
  now: number
): readonly ToastEntry<T>[] {
  const left = stack.filter((t) => {
    const end = endsAt(t);
    return end === null || end > now;
  });
  return left.length === stack.length ? stack : promote(left, now);
}
