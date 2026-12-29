import * as Tooltip from "@radix-ui/react-tooltip";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  dismissToast,
  expireToasts,
  holdToast,
  nextExpiry,
  pushToast,
  releaseToast,
  visibleToasts,
  type ToastEntry,
} from "./toast-stack.ts";
import { Tip } from "./ui.tsx";

export { toastDurationMs } from "./toast-stack.ts";

export type ToastInput = {
  message: string;
  action?: { label: string; onAction: () => void };
};

type Shown = ToastEntry<ToastInput>;

const ShowToast = createContext<(toast: ToastInput) => void>(() => {});

export const useToast = () => useContext(ShowToast);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<readonly Shown[]>([]);
  const next = useRef(0);
  const show = useCallback(
    (input: ToastInput) =>
      setToasts((stack) =>
        pushToast(stack, { ...input, id: ++next.current }, Date.now())
      ),
    []
  );
  const dismiss = useCallback(
    (id: number) => setToasts((stack) => dismissToast(stack, id, Date.now())),
    []
  );
  const hold = useCallback(
    (id: number, held: boolean) =>
      setToasts((stack) =>
        (held ? holdToast : releaseToast)(stack, id, Date.now())
      ),
    []
  );
  useEffect(() => {
    const at = nextExpiry(toasts);
    if (at === null) return;
    const timer = setTimeout(
      () => setToasts((stack) => expireToasts(stack, Date.now())),
      Math.max(0, at - Date.now())
    );
    return () => clearTimeout(timer);
  }, [toasts]);
  return (
    <ShowToast.Provider value={show}>
      {children}
      {/* 화면 낭독기가 새 토스트를 읽도록 영역은 늘 있다. */}
      <div
        aria-live="polite"
        className="pointer-events-none fixed inset-x-0 bottom-6 z-[90] flex flex-col items-center gap-2 px-4"
      >
        {toasts.length > 0 && (
          <Tooltip.Provider delayDuration={150}>
            {visibleToasts(toasts).map((toast) => (
              <Toast
                key={toast.id}
                toast={toast}
                onHold={hold}
                onDismiss={dismiss}
              />
            ))}
          </Tooltip.Provider>
        )}
      </div>
    </ShowToast.Provider>
  );
}

function Toast({
  toast,
  onHold,
  onDismiss,
}: {
  toast: Shown;
  onHold: (id: number, held: boolean) => void;
  onDismiss: (id: number) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const held = hovered || focused;
  useEffect(() => onHold(toast.id, held), [held, onHold, toast.id]);
  const close = () => onDismiss(toast.id);
  const { action } = toast;
  return (
    <div
      data-testid="toast"
      className="animate-toast-in pointer-events-auto flex max-w-full items-center gap-1 rounded-2xl bg-slate-900 py-1.5 pr-1.5 pl-4 text-sm text-white shadow-pop"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") close();
      }}
    >
      <span className="min-w-0 py-1 pr-2">{toast.message}</span>
      {action && (
        <button
          type="button"
          className="shrink-0 rounded-xl px-3 py-1.5 font-semibold text-brand-200 transition hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-brand-200"
          onClick={() => {
            action.onAction();
            close();
          }}
        >
          {action.label}
        </button>
      )}
      <Tip content="닫기">
        <button
          type="button"
          aria-label="닫기"
          onClick={close}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-brand-200"
        >
          <svg
            aria-hidden
            viewBox="0 0 20 20"
            className="h-4 w-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          >
            <path d="M5.5 5.5l9 9M14.5 5.5l-9 9" />
          </svg>
        </button>
      </Tip>
    </div>
  );
}
