import type { Event, StreamScope } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";

type Listener = (event: Event) => void;

/** 원본은 Event log이고 이것은 알림일 뿐이라, 구독 전이나 끊긴 사이의 Event는 화면이 다시 조회해 맞춘다. */
export class EventHub {
  #subscribers = new Set<{ scope: StreamScope; listener: Listener }>();
  #settingsListeners = new Set<() => void>();

  /** 조직에 속하지 않으므로 구독 범위와 상관없다. */
  subscribeSettings(listener: () => void): () => void {
    this.#settingsListeners.add(listener);
    return () => this.#settingsListeners.delete(listener);
  }

  /** 저장한 기록은 없고 다시 불러오라는 신호다. */
  publishSettingsChanged(): void {
    for (const listener of this.#settingsListeners)
      try {
        listener();
      } catch (error) {
        diagnostic(
          "error",
          "event-hub.settings-subscriber-failed",
          "a settings subscriber failed",
          { cause: error }
        );
      }
  }

  subscribe(scope: StreamScope, listener: Listener): () => void {
    const entry = { scope, listener };
    this.#subscribers.add(entry);
    return () => this.#subscribers.delete(entry);
  }

  /** 구독자 오류는 여기서 잡아 남기고 던지지 않으므로, 호출자는 감싸지 않고 부른다. */
  publish(...events: Event[]): void {
    for (const event of events)
      for (const { scope, listener } of this.#subscribers) {
        if (
          scope.kind === "organization" &&
          scope.organizationId !== event.organizationId
        )
          continue;
        try {
          listener(event);
        } catch (error) {
          diagnostic(
            "error",
            "event-hub.subscriber-failed",
            "a subscriber failed",
            { cause: error }
          );
        }
      }
  }
}
