import type { NotificationChannel } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { notificationOf } from "@babojubot/core";
import {
  claimNotifications,
  settleNotification,
  type ClaimedNotification,
  type Database,
} from "@babojubot/db";
import type { EventHub } from "./event-hub.ts";
import { RerunLoop } from "./rerun-loop.ts";
import type { ServerWork } from "./server-work.ts";

/** 원본은 outbox이고 Event 알림은 빨리 보내라는 신호일 뿐이라, 서버 시작과 주기 확인이 신호를 놓친 항목을 다시 찾는다. 채널 전송은 DB transaction 밖이다. */
export class NotificationRelay {
  #db: Database;
  #hub: EventHub;
  #channel: NotificationChannel;
  #now: () => Date;
  #pollMs: number;
  #leaseMs: number;
  readonly #work: ServerWork;
  readonly #loop = new RerunLoop(
    () => this.#work.begin({ kind: "periodic_check", check: "notifications" }),
    () => this.#pass(),
    (error) => {
      // 남은 항목은 outbox에 그대로 있고 다음 신호·주기 확인이 다시 보낸다.
      diagnostic(
        "error",
        "notifications.delivery-pass-failed",
        "a delivery pass failed",
        { cause: error }
      );
    }
  );
  #stopChecking: (() => void) | undefined;
  #unsubscribe: (() => void) | undefined;

  constructor(options: {
    db: Database;
    hub: EventHub;
    channel: NotificationChannel;
    now: () => Date;
    /** 재시도 예정이 지난 항목도 이때 보낸다. */
    pollMs: number;
    /** 이 안에 정산하지 못한 전송은 만료 뒤 다시 보낸다. */
    leaseMs?: number;
    work: ServerWork;
  }) {
    this.#db = options.db;
    this.#hub = options.hub;
    this.#channel = options.channel;
    this.#now = options.now;
    this.#pollMs = options.pollMs;
    this.#work = options.work;
    this.#leaseMs = options.leaseMs ?? 60_000;
  }

  start() {
    this.#unsubscribe = this.#hub.subscribe({ kind: "all" }, (event) => {
      if (notificationOf(event)) this.#loop.request();
    });
    this.#stopChecking = this.#work.every("notifications", this.#pollMs, () =>
      this.#loop.request()
    );
    this.#loop.request();
  }

  async flush() {
    this.#loop.request();
    await this.#loop.settled();
  }

  async close() {
    this.#stopChecking?.();
    this.#unsubscribe?.();
    await this.#loop.close();
  }

  async #pass() {
    for (;;) {
      const claimed = await claimNotifications(this.#db, {
        now: this.#now(),
        leaseMs: this.#leaseMs,
        limit: 20,
      });
      if (!claimed.length) return;
      for (const claim of claimed) await this.#deliver(claim);
    }
  }

  async #deliver(claim: ClaimedNotification) {
    let outcome: Parameters<typeof settleNotification>[2];
    try {
      const sent = await this.#channel.deliver(claim.notification);
      outcome = sent
        ? {
            kind: "sent",
            link: {
              channel: this.#channel.name,
              appMessageId: sent.appMessageId,
            },
          }
        : { kind: "sent" };
    } catch (cause) {
      diagnostic(
        "warn",
        "notifications.delivery-failed",
        "a notification could not be delivered; it is tried again later",
        { fields: { notificationId: claim.id }, cause }
      );
      outcome = { kind: "failed", cause };
    }
    await settleNotification(this.#db, claim, outcome, this.#now());
  }
}
