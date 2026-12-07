import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  orgTools,
  orgToolsBasePath,
  orIfUnreadable,
  providerCapabilitiesSchema,
  providerReadinessCheckSchema,
  runResultSchema,
  runtimeActivitySchema,
  type ConversationMessage,
  type RunCancel,
  type RunIdentity,
  type RunRequest,
  type RunResult,
  type RuntimeAdapter,
  type SessionState,
} from "@babojubot/contracts";
import { outerMarginMs, within } from "@babojubot/process/test-support";
import {
  acquireListener,
  folderMakeMs,
  listenerListenMs,
  ownedStep,
} from "@babojubot/process/test-cleanup";
import { neverAborted, testFolders } from "@babojubot/process/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { probeTimeoutMs } from "./providers/process.ts";
import {
  judgeAtCleanup,
  newOwner,
  runAs,
  settleProblems,
  takeUnowned,
  watchingPrograms,
} from "./providers/program-watch-support.ts";
import { type CallLimits } from "./providers/test-folders.ts";

// 프로바이더 계약(contracts `RuntimeAdapter`)의 공통 검사. 프로바이더 adapter마다 장면 두 개를 주고 같은 약속과
// 그 adapter가 선언한 일(`capabilities`)이 동작과 맞는지 확인한다.
// 실행 맥락 조회와 Lead 대화 답장만 받는 작은 가짜 도구 HTTP 서버를 직접 띄우며, 그 밖의 도구는 501 `not_implemented`다.

/**
 * 장면: 가짜 도구 서버의 주소·토큰과 실행 시도 신원을 받아 실행 시도 요청 한 장을 만든다. 신원은 공통 검사가 정하며,
 * 같은 에이전트의 다음 실행 시도를 재현할 때는 조직·에이전트를 그대로 두고 실행 시도 ID만 바꾼다.
 */
export type RuntimeContractScene = (
  access: RunRequest["access"],
  identity: RunIdentity
) => RunRequest;

/** 공통 검사가 정하는 에이전트 신원(조직·에이전트). 같은 에이전트의 다음 실행 시도는 이 신원에 실행 시도 ID만 새로 붙인다. */
export type RuntimeContractAgent = Omit<RunIdentity, "runId">;

/** 실행 시도 하나에서 밖으로 보인 것: 종료 결과, 공개 활동, Lead 대화로 보낸 답장 글. 선언한 일의 효과를 이것으로 판정한다. */
export type RuntimeContractEvidence = {
  result: RunResult;
  activities: unknown[];
  messages: string[];
};

export type RuntimeContractOptions = {
  /**
   * 시험마다 만든 데이터 폴더(`dataDir`)로 이 프로바이더의 adapter를 만든다. 시험마다 새 폴더와 새 adapter다: 그 시험의 소유자 하나가
   * 폴더·도구 서버·실행 시도를 모두 얻어, 실행 시도의 끝을 확인한 뒤에만 도구 서버를 닫고 폴더를 지운다.
   */
  provider: (dataDir: string) => RuntimeAdapter;
  /**
   * 그 adapter의 실행·준비 확인이 멈춤(취소) 뒤 돌아오기까지의 제품 상한(providers/test-support.ts의 프로바이더별 `CallLimits`). 정리는
   * 실행 시도와 준비 확인의 끝을 이 상한과 본문의 가장 긴 기다림 가운데 긴 쪽 안에서 확인한다.
   */
  callLimits: CallLimits;
  /** adapter를 만들기 전에 데이터 폴더에 둘 것(로그인 파일 등). 시험 본문이 시작한 실제 일이라 소유자가 얻는다(`ownedStep`). */
  prepare?: (dataDir: string) => Promise<void>;
  /**
   * 실행 시도마다 프로그램을 띄우는지(`programs`, 공용 실행 `startProcess`) 아니면 아무것도 띄우지 않는지(`nothing`, in-process 가짜).
   * 실행 시도마다 본 프로그램 수가 이 선언과 맞는지 본다. 프로그램을 보지 못한 채 "끝난 프로그램만 있다"고 통과하지 않는다.
   */
  launches: "programs" | "nothing";
  /** 스스로 끝나는 요청. 끝나기 전에 일을 시작했다는 신호(도구 호출·활동)를 낸다. 그 뒤부터 완료 시한을 잰다. */
  finishes: RuntimeContractScene;
  /** 취소할 때까지 일하는 요청. */
  worksUntilCancelled: RuntimeContractScene;
  /** 취소를 받은 뒤 `cancelled`로 끝나야 하는 시간. 일을 시작한 뒤에 취소하므로 프로그램 시작은 들어가지 않는다. */
  cancelWithinMs?: number;
  /** 일을 시작한 뒤 스스로 끝나기까지 기다리는 시간. 프로그램 시작은 `startWithinMs`가 따로 잰다. */
  finishWithinMs?: number;
  /**
   * 요청을 받고 일을 시작했다는 신호(도구 호출·활동)를 내기까지의 시간. 프로그램 시작처럼 검사 대상이 아닌 준비를 담아
   * 느린 실행기를 감당하게 잡고, 취소·완료 시한과 따로 잰다(#215).
   */
  startWithinMs?: number;
  /** 이 adapter가 이어 가지 못하는 세션(만료 등). 세션 이어가기를 선언한 adapter는 꼭 준다. */
  unusableSession?: SessionState;
  /**
   * 받은 세션을 이어 갔다는 관찰 지점. 세션 이어가기를 선언한 adapter는 꼭 준다. `plant(note)`가 세션에 말을 맡기고, 같은 에이전트의
   * 다음 실행 시도인 `recall`이 그 세션을 이어 가면 `recalled(evidence, note)`가 참이다. 같은 에이전트의 다른 세션에 맡긴 말과
   * 세션 없이 시작했을 때는 거짓이어야 한다(에이전트의 최신 세션이 아니라 받은 세션을 이어 감).
   */
  resumes?: {
    plant: (note: string) => RuntimeContractScene;
    recall: RuntimeContractScene;
    recalled: (evidence: RuntimeContractEvidence, note: string) => boolean;
  };
  /**
   * 끼워 넣은 말이 실행 시도에 들어갔다는 관찰 지점. 끼워 넣기를 선언한 adapter는 꼭 준다. `scene`은 끼워 넣은 말을 받을 때까지
   * 일하다 받으면 스스로 끝나는 요청이고, 받은 말(`body`)이 그 실행 시도의 결과(종료 결과·답장)에 반영되면 `took`이 참이다.
   * 전달 직후 턴 종료의 경쟁은 허용하지만 이 검사는 정상 전달의 효과를 검증한다. 받았다는 공개 활동은 반영의 근거가 아니므로 넘기지 않는다(받았다는 결정도 그 활동을 기다리지 않는다).
   */
  steers?: {
    scene: RuntimeContractScene;
    took: (
      evidence: Omit<RuntimeContractEvidence, "activities">,
      body: string
    ) => boolean;
  };
  /** 준비 확인을 기다리는 시간. 확인은 프로그램을 띄우므로 제품의 확인 시한(`probeTimeoutMs`) 두 번을 담는다. */
  readinessWithinMs?: number;
};

/**
 * 가짜 도구 서버. 지금 실행 시도의 요청 하나로 답하고, 도구 호출을 받을 때마다 알린다. 받은 요청이 모두 끝났는지(답을 다 쓰거나
 * 연결이 닫힘)도 알린다(`settled`). 실행 시도의 프로그램이 낸 도구 호출이 이 서버에서 끝난 것을 보는 신호다.
 */
async function startFakeToolServer(
  owner: Pick<ReturnType<typeof testFolders>, "acquire" | "within">
) {
  let current: RunRequest | undefined;
  let messages: string[] = [];
  const onRequest = new Set<() => void>();
  const route = (tool: "get_run_context" | "send_message") =>
    `${orgTools[tool].method} ${orgToolsBasePath}${orgTools[tool].path}`;
  let requests = 0;
  // 받았지만 아직 끝나지 않은 요청 수와, 그 수가 0이 되기를 기다리는 쪽.
  let open = 0;
  const onSettled = new Set<() => void>();
  const server = await acquireListener(
    owner,
    () =>
      createServer((req, res) => {
        open++;
        res.once("close", () => {
          open--;
          if (open === 0) for (const notify of onSettled) notify();
        });
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          requests++;
          for (const notify of onRequest) notify();
          const reply = (status: number, body: unknown) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
          };
          const refuse = (status: number, code: string) =>
            reply(status, { error: { code } });
          const request = current;
          if (
            !request ||
            req.headers.authorization !== `Bearer ${request.access.token}`
          )
            return refuse(401, "invalid_token");
          const at = `${req.method} ${new URL(req.url ?? "/", "http://x").pathname}`;
          if (at === route("get_run_context"))
            return reply(200, {
              identity: request.identity,
              wakeReasons: request.wakeReasons,
              context: request.context,
            });
          if (at === route("send_message")) {
            const raw = orIfUnreadable(
              (): unknown =>
                JSON.parse(Buffer.concat(chunks).toString() || "{}"),
              undefined
            );
            if (raw === undefined) return refuse(422, "invalid_input");
            const input = orgTools.send_message.input.safeParse(raw);
            if (!input.success) return refuse(422, "invalid_input");
            const conversationId =
              input.data.conversationId ??
              request.context.conversations.find((c) => c.isDefault)?.id;
            if (!conversationId) return refuse(404, "not_found");
            messages.push(input.data.body);
            return reply(201, {
              id: crypto.randomUUID(),
              organizationId: request.identity.organizationId,
              agentId: request.identity.agentId,
              conversationId,
              author: "agent",
              body: input.data.body,
              delivery: null,
              sentByRunId: request.identity.runId,
              deliveredToRunId: null,
              deliveredAt: null,
              createdAt: new Date().toISOString(),
            } satisfies ConversationMessage);
          }
          return refuse(501, "not_implemented");
        });
      }),
    { port: 0, host: "127.0.0.1" },
    "the fake tool server"
  );
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    /** 지금까지 받은 도구 호출 수. */
    get requests() {
      return requests;
    },
    /** 이 요청으로 답하고, 받은 답장 글을 새로 모은다. 모은 글 목록을 돌려준다. */
    serve(request: RunRequest) {
      current = request;
      messages = [];
      return messages;
    },
    onRequest,
    /** 받은 요청이 모두 끝나면 이행한다. 지금 열린 요청이 없으면 바로 이행한다. */
    settled: () =>
      new Promise<void>((resolve) => {
        if (open === 0) return resolve();
        const notify = () => {
          onSettled.delete(notify);
          resolve();
        };
        onSettled.add(notify);
      }),
  };
}

/** 돌아온 실행 시도의 도구 호출이 이 서버에서 모두 끝나기를 기다리는 보고 상한(`tools.settled`). 러너 시한에는 이것과 여유를 따로 더한다. */
const toolsSettleMs = 5_000;

/**
 * 프로바이더 adapter의 공통 검사를 등록한다. 두 장면에서 다음 약속을 확인한다.
 * 1. 취소를 받으면 정해진 시간 안에 `cancelled`로 끝난다.
 * 2. 돌아온 뒤 활동을 내지 않는다. 실행 시도는 자기 문맥에서 돌고, 그동안 띄운 것(실행 시도의 `startProcess`, 공용 실행
 *    `launchTree`·`runTree`)은 띄우는 순간 그 실행 시도에 귀속된다(providers/program-watch-support.ts). 돌아올 때 그 실행 시도가 띄운
 *    것이 모두 끝나 있어야 하고(실제로 시작한 프로그램 수는 선언 `launches`와 맞아야 한다), 도구 호출은 가짜 도구 서버에서 모두 끝나야
 *    한다. 돌아온 뒤의 활동과 돌아온 뒤에 띄운 것은 언제 오든 따로 남아 시험 끝에 실패로 드러나고, 어느 실행 시도에도 귀속되지 않고
 *    띄운 것도 시험마다 실패로 드러난다. adapter 안의 타이머는 활동을 내지 않는다는 것을 코드로 확인했을 뿐 신호로 보지 않는다.
 * 3. 내는 활동은 모두 공개 활동 형식(`runtimeActivitySchema`)에 맞는다. 맞지 않으면 dispatcher가 버려 대시보드에서 사라진다.
 * 4. 종료 결과가 계약 형식(`runResultSchema`)에 맞는다.
 * 5. 실행 시도 토큰이 오류 문구·요약·활동에 나오지 않는다.
 * 선언한 일은 이렇게 확인한다(지원한다고 하면 그 동작, 아니라고 하면 그 동작이 없음).
 * 6. 지원하는 일을 모두 기본값 없이 선언하고, 끼워 넣기 선언과 `steer`가 맞고, 지침 다시 넣기·미리 압축은 세션 이어가기와 함께다.
 *    지침 다시 넣기는 프로바이더 안에서 일어나 공개 결과로 보이지 않으므로 adapter 자체 검사가 확인하고, 미리 압축의 실행은 후속(#99)이다.
 * 7. 끼워 넣기: 일하는 실행 시도는 받고(`accepted`) 받은 말이 끝까지 간 그 실행 시도의 결과에 반영되며(`steers.took`),
 *    모르는 실행 시도와 돌아온 실행 시도는 거절한다(`rejected`). 받았다는 결정은 공개 활동 기록을 기다리지 않는다(받았다는 활동은 실행 흐름이 남김).
 * 8. 세션 이어가기: 같은 에이전트의 다음 실행 시도가 받은 세션을 이어 가 그 세션에 맡긴 말을 알고(`resumes`, 다른 세션의 말이나
 *    세션 없이는 모름), 이어 가지 못하는 세션이면 같은 실행 시도 안에서 새 세션으로 시작해 진행 활동을 남긴다.
 *    지원하지 않으면 다음 세션을 돌려주지 않는다.
 * 9. 사용량: 토큰·비용을 선언한 대로 보고한다(지원하지 않는 항목은 `null`).
 * 10. 준비 확인: 도구를 부르지 않고 정해진 시간 안에 형식에 맞는 결과를 낸다.
 * 응답 모양(받음·완료)만으로는 선언한 일을 했다고 보지 않는다. 효과는 adapter가 주는 관찰 지점으로 결과·답장에서 확인한다.
 */
export function describeRuntimeContract(
  name: string,
  {
    provider,
    callLimits,
    prepare,
    launches,
    finishes,
    worksUntilCancelled,
    cancelWithinMs = 5_000,
    finishWithinMs = 10_000,
    startWithinMs = 30_000,
    unusableSession,
    resumes,
    steers,
    readinessWithinMs = 2 * probeTimeoutMs,
  }: RuntimeContractOptions
): void {
  if (!watchingPrograms())
    throw new Error(
      `${name}: watch the programs runs start, so that "no program" is seen and not assumed: wrap ./providers/process.ts with ` +
        "watchPrograms and @babojubot/process with watchProcessPackage (providers/program-watch-support.ts) through vi.mock"
    );
  const newAgent = (): RuntimeContractAgent => ({
    organizationId: crypto.randomUUID(),
    agentId: crypto.randomUUID(),
  });
  /**
   * 소유자가 실행 시도 하나의 끝을 확인하는 시한: 본문이 기다리는 상한 가운데 가장 긴 것(일을 시작했다는 신호, 스스로 끝남, 취소 뒤
   * 끝남)과 제품이 멈춤 뒤 돌아오기까지의 상한(`callLimits.execute`) 가운데 긴 쪽. 본문의 상한 있는 기다림은 이것을 넘지 못하고, 정리는
   * 취소한 뒤 이 안에서 끝을 확인한다(#270 PR #319 외부 리뷰 1회차, 감독 결정 1).
   */
  const runConfirmMs = Math.max(
    startWithinMs,
    finishWithinMs,
    cancelWithinMs,
    callLimits.execute
  );
  /** 준비 확인의 끝을 확인하는 시한: 본문의 준비 시한(`readinessWithinMs`)과 제품이 멈춤 뒤 돌아오기까지의 상한 가운데 긴 쪽. */
  const readinessConfirmMs = Math.max(
    readinessWithinMs,
    callLimits.checkReadiness
  );
  /** 시험마다의 준비(데이터 폴더 만들기, 그 폴더에 둘 것 쓰기, 도구 서버 듣기)를 기다리는 상한의 합. 러너 시한에 더한다. */
  const setupMs =
    folderMakeMs + (prepare ? folderMakeMs : 0) + listenerListenMs;
  describe(`${name} keeps the runtime contract`, () => {
    // 시험마다의 자원 소유자 하나: 데이터 폴더, 도구 서버, 실행 시도와 준비 확인을 시작 전에 등록한다. 정리는 붙잡은 활동을 풀고
    // 실행을 취소한 뒤(첫 동기 단계) 그 끝을 확인하고, 늦은 활동을 본 다음 도구 서버를 닫고 폴더를 지운다. 단계 기한은 취소 시한보다
    // 넉넉하다(도구 서버 닫기·확인 단계).
    const resources = testFolders(undefined, {
      stopTimeoutMs: 2 * cancelWithinMs,
    });
    // 어느 실행 시도·준비 확인에도 귀속되지 않고 띄운 것은 "없음"으로 접지 않는다. 시험마다 비어 있는지 본다. 그 판정은 그 시험의
    // 정리 사슬에 맨 먼저 맡겨 맨 나중에 돈다(실행 시도와 준비 확인이 돌아온 것을 확인한 뒤). 실패 출력에는 종류와 함께 시작·끝의
    // 확인 결과를 담는다: 귀속되지 않은 것도 시작이나 끝을 확인하지 못한 원인을 가질 수 있다(`Launch`의 `unconfirmed`).
    beforeEach(() => {
      resources.own(async () => {
        expect(
          takeUnowned().map(({ kind, started, state }) => ({
            kind,
            started,
            state,
          })),
          `${name} launched programs outside any run or readiness check`
        ).toEqual([]);
      }, "the check for programs launched outside any run");
    });

    /**
     * 이 시험의 데이터 폴더·adapter·도구 서버. 폴더를 먼저 얻어 맨 나중에 지운다. adapter가 선언한 일과 이 프로바이더가 준 장면이
     * 맞는지 본다: 세션 이어가기·끼워 넣기를 선언하면 그 장면을 꼭 주고, 장면을 주면 그 일을 선언한다(장면이 시험 등록을 정한다).
     */
    async function contract() {
      const dataDir = await resources.within(
        resources.make("babojubot-contract-"),
        folderMakeMs,
        "the provider's data folder was not made"
      );
      if (prepare)
        await ownedStep(
          resources,
          "preparing the provider's data folder",
          () => prepare(dataDir),
          folderMakeMs
        );
      const adapter = provider(dataDir);
      const { capabilities } = adapter;
      expect(
        capabilities.resume,
        `${name}: resume is declared exactly when an unusableSession and resumes are given`
      ).toBe(Boolean(unusableSession && resumes));
      expect(
        capabilities.steer,
        `${name}: steer is declared exactly when steers are given`
      ).toBe(Boolean(steers));
      const tools = await startFakeToolServer(resources);
      return { adapter, tools };
    }

    /**
     * 새 신원(또는 `agent`의 조직·에이전트에 새 실행 시도 ID)으로 장면 하나를 실행한다. 실행 시도는 자기 문맥(`runAs`)에서 돌아,
     * 그동안 띄운 것과 낸 활동이 그 실행 시도에 귀속된다. 돌아온 뒤의 활동은 거절하고 따로 남기며, 돌아온 뒤에 띄운 것도 따로
     * 남긴다. 둘 다 언제 오든 시험이 끝날 때 실패로 드러난다(`lateProblems`). `holdActivities`면 실행을 시작하기 전에 활동 기록을
     * 붙잡는다(아래 `hold`).
     */
    function run(
      { adapter, tools }: Awaited<ReturnType<typeof contract>>,
      scene: RuntimeContractScene,
      agent: RuntimeContractAgent = newAgent(),
      { holdActivities = false }: { holdActivities?: boolean } = {}
    ) {
      const token = `contract-token-${crypto.randomUUID()}`;
      const request = scene(
        { toolsBaseUrl: tools.baseUrl, token },
        { ...agent, runId: crypto.randomUUID() }
      );
      const messages = tools.serve(request);
      const controller = new AbortController();
      const owner = newOwner(name);
      const { activities, late } = owner;
      /**
       * 이 실행 시도의 활동 기록 붙잡기(`holdActivities`일 때만). 실행을 시작하기 전에 건다: execute의 동기 구간에서 낸 활동도 붙잡힌다.
       * 풀어 줄 때까지 `emit`이 돌아오지 않는다(기록은 그대로 한다). 붙잡힌 활동마다 그 활동과 `emit`이 돌아왔는지(`released`)를 `held`에
       * 남기고, 처음 붙잡으면 `firstHeld`의 신호가 온다. `release`가 풀고 붙잡기를 끝낸다(그 뒤의 활동은 붙잡지 않는다). 붙잡는 문은
       * 소유자의 문이라 본문이 풀지 못한 채 끝나도 정리가 첫 동기 단계에서 연다.
       */
      const holding = holdActivities
        ? (() => {
            const gate = resources.gate();
            const reached = resources.signal();
            const held: { activity: unknown; released: boolean }[] = [];
            const hold = { held, reached, gate, active: true };
            return {
              hold,
              view: {
                held: held as readonly {
                  readonly activity: unknown;
                  readonly released: boolean;
                }[],
                firstHeld: reached,
                release: () => {
                  hold.active = false;
                  gate.open();
                },
              },
            };
          })()
        : undefined;
      // 도구 호출이나 활동이 일을 시작했다는 신호다. 시한을 재는 검사는 이 신호를 `startWithinMs` 안에 기다린 뒤 잰다.
      const working = resources.signal();
      const markWorking = () => working.fire();
      tools.onRequest.add(markWorking);
      // 판정은 실행 시도보다 먼저 맡긴다: 정리가 그 실행 시도의 끝을 확인한 뒤, 폴더를 지우기 전에 돈다.
      judgeAtCleanup(
        resources,
        owner,
        "the check of the run after it returned"
      );
      // 시험이 어디서 끝나든(단언 실패·시한 초과 포함) 정리가 첫 동기 단계에서 실행 시도를 취소한다. 붙잡은 활동은 그 앞에서 소유자의
      // 문이 연다.
      resources.atClose(() => controller.abort());
      // 실행 시도는 그 시험의 소유자에 등록한 뒤 시작하는 스스로 끝나는 일이다(닫힌 소유자면 시작하지 않고 던진다). 정리는 취소한 뒤
      // 그 끝을 `runConfirmMs` 안에서 확인하고, 확인하지 못하면 폴더를 남기고 실패한다. 돌아오지 않은 실행 시도가 다음 시험까지 돌며
      // 프로그램·도구 호출을 남기지 않게 한다.
      const result = resources.acquire(
        () =>
          runAs(owner, () =>
            adapter.execute(request, {
              signal: controller.signal,
              emit: async (activity) => {
                owner.record(activity);
                markWorking();
                // 붙잡기는 불린 순간(기다리기 전) 잡는다.
                const hold = holding?.hold;
                if (!hold?.active) return;
                const entry = { activity, released: false };
                hold.held.push(entry);
                hold.reached.fire();
                await hold.gate.wait(neverAborted);
                entry.released = true;
              },
            })
          ).finally(() => {
            owner.markReturned();
            tools.onRequest.delete(markWorking);
          }),
        "ends by itself",
        "a run attempt",
        { startMs: runConfirmMs }
      );
      /**
       * 일을 시작했다는 신호를 `startWithinMs` 안에 기다린다. 준비가 끝난 뒤에 취소·완료 시한을 재려고 쓴다. 신호 없이 실행 시도가
       * 끝나면 그 뒤의 시한이 아무것도 재지 못하므로 기다리지 않고 실패한다(완료를 시작으로 치면 완료 시한이 준비 상한에 묻힌다).
       */
      const started = () =>
        working.arrived(
          startWithinMs,
          "did not show that it started working, so its time limit would measure nothing",
          result
        );
      return {
        token,
        messages,
        runId: request.identity.runId,
        controller,
        activities,
        late,
        result,
        /** 이 실행 시도가 띄운 것과 낸 활동. */
        owner,
        started,
        /** 실행 시작 전에 건 활동 기록 붙잡기(`holdActivities`로 연 실행 시도만). */
        hold: holding?.view,
        get returned() {
          return owner.returned;
        },
      };
    }

    /** 약속 2–5: 돌아온 뒤의 활동, 활동 형식, 종료 형식, 토큰 노출. */
    async function expectSettled(
      { tools }: Awaited<ReturnType<typeof contract>>,
      attempt: ReturnType<typeof run>,
      result: RunResult
    ) {
      expect(runResultSchema.safeParse(result).error).toBeUndefined();
      for (const activity of attempt.activities)
        expect(
          runtimeActivitySchema.safeParse(activity).error,
          JSON.stringify(activity)
        ).toBeUndefined();
      // 반환 뒤 활동의 원천이 닫힌 것을 신호로 본 뒤 늦은 활동이 없는지 본다. 띄운 프로그램과 그 출력은 돌아올 때 이미 끝나 있고
      // (`done`), 돌아온 뒤 새로 띄운 프로그램이 없으며, 도구 호출은 이 서버에서 모두 끝난다. 그 뒤에 오는 활동도 `emit`이 거절하고
      // 시험 끝에 `late`로 드러난다.
      expect(settleProblems(attempt.owner, launches)).toEqual([]);
      await within(
        tools.settled(),
        toolsSettleMs,
        "did not settle its tool calls after it returned"
      );
      expect(attempt.late).toEqual([]);
      const published = JSON.stringify({
        error: result.error,
        summary: result.summary,
        activities: [...attempt.activities, ...attempt.late],
      });
      expect(published).not.toContain(attempt.token);
    }

    /** 실행 시도 하나를 스스로 끝날 때까지(`finishWithinMs`) 기다린다. */
    const finished = (attempt: ReturnType<typeof run>, failure: string) =>
      resources.within(attempt.result, finishWithinMs, failure);

    it(
      "finishes a request on its own with a public result and public activities only",
      async () => {
        const env = await contract();
        const attempt = run(env, finishes);
        await attempt.started();
        const result = await finished(attempt, "did not finish on its own");
        expect(result.stopReason).not.toBe("cancelled");
        await expectSettled(env, attempt, result);
      },
      setupMs + startWithinMs + finishWithinMs + toolsSettleMs + outerMarginMs
    );

    it(
      "settles as cancelled soon after a cancel and stays quiet afterwards",
      async () => {
        const env = await contract();
        const attempt = run(env, worksUntilCancelled);
        // 일을 시작했다는 신호(도구 호출·활동)를 본 뒤에 취소한다. 그 신호 없이 돌아오면 `started`가 실패한다.
        await attempt.started();
        expect(attempt.returned, "returned before it was cancelled").toBe(
          false
        );
        attempt.controller.abort({
          type: "cancel",
          reason: "owner_interrupt",
        } satisfies RunCancel);
        const result = await resources.within(
          attempt.result,
          cancelWithinMs,
          "did not settle as cancelled"
        );
        expect(result.stopReason).toBe("cancelled");
        await expectSettled(env, attempt, result);
      },
      setupMs + startWithinMs + cancelWithinMs + toolsSettleMs + outerMarginMs
    );

    const evidenceOf = (
      attempt: ReturnType<typeof run>,
      result: RunResult
    ): RuntimeContractEvidence => ({
      result,
      activities: attempt.activities,
      messages: attempt.messages,
    });

    /** 장면을 이전 세션만 바꿔 실행하고 스스로 끝날 때까지 기다린다. `agent`를 주면 그 에이전트의 다음 실행 시도다. */
    async function finish(
      env: Awaited<ReturnType<typeof contract>>,
      previousSession: SessionState | null = null,
      {
        scene = finishes,
        agent,
      }: {
        scene?: RuntimeContractScene;
        agent?: RuntimeContractAgent;
      } = {}
    ) {
      const attempt = run(
        env,
        (access, identity) => ({
          ...scene(access, identity),
          previousSession,
        }),
        agent
      );
      await attempt.started();
      const result = await finished(attempt, "did not finish on its own");
      await expectSettled(env, attempt, result);
      return { attempt, result, evidence: evidenceOf(attempt, result) };
    }

    it(
      "declares every capability without defaults, consistently with its channels",
      async () => {
        const { adapter } = await contract();
        const { capabilities } = adapter;
        expect(
          providerCapabilitiesSchema.safeParse(capabilities).error
        ).toBeUndefined();
        expect(typeof adapter.steer === "function").toBe(capabilities.steer);
        if (
          capabilities.reinjectInstructionsOnResume ||
          capabilities.precompact
        )
          expect(capabilities.resume).toBe(true);
        expect(typeof adapter.checkReadiness).toBe("function");
        expect(
          adapter.loginCommand === null ||
            typeof adapter.loginCommand === "string"
        ).toBe(true);
      },
      setupMs + toolsSettleMs + outerMarginMs
    );

    it(
      "reports token and cost usage as declared and leaves the rest unreported",
      async () => {
        const env = await contract();
        const { capabilities } = env.adapter;
        const { result } = await finish(env);
        const { usage } = result;
        const tokens = usage && [
          usage.inputTokens,
          usage.outputTokens,
          usage.cacheReadTokens,
          usage.cacheWriteTokens,
        ];
        if (capabilities.usageTokens)
          expect(tokens?.some((n) => n !== null)).toBe(true);
        else expect(tokens?.every((n) => n === null) ?? true).toBe(true);
        if (capabilities.usageCost)
          expect(usage?.costUsd ?? null).not.toBeNull();
        else expect(usage?.costUsd ?? null).toBeNull();
      },
      setupMs + startWithinMs + finishWithinMs + toolsSettleMs + outerMarginMs
    );

    // 세션 이어가기 시험은 이 프로바이더가 준 장면으로 등록한다. adapter가 그 일을 선언했는지는 시험마다 `contract`가 본다.
    if (unusableSession && resumes) {
      it(
        "carries the session it was given into the same agent's next run, not another session of that agent and not a fresh start",
        async () => {
          const env = await contract();
          const agent = newAgent();
          const plant = async (note: string) => {
            const planted = await finish(env, null, {
              scene: resumes.plant(note),
              agent,
            });
            expect(planted.result.stopReason).toBe("completed");
            expect(planted.result.nextSession).not.toBeNull();
            return planted.result.nextSession;
          };
          const tag = crypto.randomUUID().slice(0, 8);
          const [given, other] = [`첫 세션 ${tag}`, `둘째 세션 ${tag}`];
          const session = await plant(given);
          // 같은 에이전트의 다른 세션이 나중에 생겨도 받은 세션을 이어 가야 한다(최신 세션을 이어 가는 adapter를 거른다).
          await plant(other);
          const resumed = await finish(env, session, {
            scene: resumes.recall,
            agent,
          });
          expect(resumed.result.stopReason).toBe("completed");
          expect(resumes.recalled(resumed.evidence, given)).toBe(true);
          expect(resumes.recalled(resumed.evidence, other)).toBe(false);
          // 대조군: 같은 에이전트라도 세션 없이 시작하면 어느 세션의 말도 모른다.
          const fresh = await finish(env, null, {
            scene: resumes.recall,
            agent,
          });
          expect(resumes.recalled(fresh.evidence, given)).toBe(false);
          expect(resumes.recalled(fresh.evidence, other)).toBe(false);
        },
        setupMs +
          4 * (startWithinMs + finishWithinMs + toolsSettleMs) +
          outerMarginMs
      );

      it(
        "starts a new session within the same run when it cannot resume, and says so in a progress activity",
        async () => {
          const env = await contract();
          const progress = (activities: unknown[]) =>
            activities.filter(
              (a) =>
                runtimeActivitySchema.safeParse(a).data?.type === "progress"
            ).length;
          // 같은 장면을 처음부터 했을 때보다 진행 활동이 하나 이상 많아야 한다(새 세션으로 시작했다는 알림).
          const fresh = await finish(env);
          const { attempt, result } = await finish(env, unusableSession);
          expect(result.stopReason).toBe("completed");
          expect(result.nextSession).not.toEqual(unusableSession);
          expect(progress(attempt.activities)).toBeGreaterThan(
            progress(fresh.attempt.activities)
          );
        },
        setupMs +
          2 * (startWithinMs + finishWithinMs + toolsSettleMs) +
          outerMarginMs
      );
    } else
      it(
        "returns no session to resume",
        async () => {
          const env = await contract();
          expect((await finish(env)).result.nextSession).toBeNull();
        },
        setupMs + startWithinMs + finishWithinMs + toolsSettleMs + outerMarginMs
      );

    // 끼워 넣기 시험도 준 장면으로 등록한다(선언과 맞는지는 `contract`가 본다).
    if (steers)
      it(
        "takes a steered message into the run it is working on so that the run's result reflects it, and refuses one for an unknown or returned run",
        async () => {
          const env = await contract();
          const { steer: steerRun } = env.adapter;
          if (!steerRun) throw new Error(`${name} gives steers but no steer`);
          // 활동 기록을 실행 시작 전부터 붙잡는다. 끼워 넣기는 붙잡힌 활동의 기록을 기다리지 않고 결정돼야 한다.
          const attempt = run(env, steers.scene, newAgent(), {
            holdActivities: true,
          });
          const { hold } = attempt;
          if (!hold) throw new Error("the run's activities were not held");
          // 끼워 넣기의 끝 확인 시한: 그 연결의 끼워 넣기 상한(`callLimits.steer`, 응답 제한 뒤 기록 읽기 같은 제품 대체 길 포함)과 본문의
          // 마침 시한 가운데 긴 쪽. 끼워 넣기를 주는 연결은 그 상한을 이름으로 준다.
          const steerLimit = callLimits.steer;
          if (steerLimit === undefined)
            throw new Error(
              `${name} gives steers but no steer limit in its call limits`
            );
          const steerConfirmMs = Math.max(finishWithinMs, steerLimit);
          /** 끼워 넣기 하나는 본문이 시작한 제품 호출이라 소유자가 얻고 끝을 `steerConfirmMs` 안에서 기다린다. */
          const steer = (what: string, runId: string, body: string) =>
            ownedStep(
              resources,
              what,
              () =>
                steerRun({
                  runId,
                  messageId: crypto.randomUUID(),
                  conversationId: crypto.randomUUID(),
                  body,
                }),
              steerConfirmMs
            );
          const body = `끼워 넣는 말 ${crypto.randomUUID().slice(0, 8)}`;
          await hold.firstHeld.arrived(
            startWithinMs,
            "did not record an activity, so a held activity cannot show the steer did not wait for one",
            attempt.result
          );
          expect(
            await steer("a steer for an unknown run", crypto.randomUUID(), body)
          ).toBe("rejected");
          expect(
            await steer(
              "the steer, decided without waiting for an activity to be recorded",
              attempt.runId,
              body
            )
          ).toBe("accepted");
          // 끼워 넣기가 결정된 때 붙잡힌 활동의 `emit`은 아직 돌아오지 않았다.
          expect(hold.held.length).toBeGreaterThan(0);
          expect(hold.held.filter((entry) => entry.released)).toEqual([]);
          // 본문이 여기 오기 전에 실패하면 정리가 붙잡는 문을 연다.
          hold.release();
          const result = await finished(
            attempt,
            "did not finish after taking the steered message"
          );
          expect(result.stopReason).toBe("completed");
          expect(
            steers.took({ result, messages: attempt.messages }, body)
          ).toBe(true);
          expect(
            await steer("a steer for a returned run", attempt.runId, "늦은 말")
          ).toBe("rejected");
          await expectSettled(env, attempt, result);
        },
        setupMs +
          startWithinMs +
          4 * finishWithinMs +
          toolsSettleMs +
          outerMarginMs
      );

    it(
      "checks readiness without calling tools, within its time",
      async () => {
        const { adapter, tools } = await contract();
        const before = tools.requests;
        // 준비 확인도 자기 문맥에서 돌아, 띄운 확인 명령이 돌아올 때 모두 끝났는지 본다.
        const owner = newOwner(`${name} readiness check`);
        const controller = new AbortController();
        // 판정은 준비 확인보다 먼저 맡긴다(정리가 그 끝을 확인한 뒤, 폴더를 지우기 전에 돈다). 시한을 넘기거나 단언이 실패해도 정리가
        // 첫 동기 단계에서 준비 확인을 취소하고, 그 끝을 확인 시한 안에서 확인한다.
        judgeAtCleanup(
          resources,
          owner,
          "the check of the readiness check after it returned"
        );
        resources.atClose(() => controller.abort());
        // 정리는 그 끝을 준비 확인의 확인 시한(`readinessConfirmMs`) 안에서 확인하고, 본문은 계약의 준비 시한 안에 답하는지 본다.
        const result = await resources.within(
          resources.acquire(
            () =>
              runAs(owner, () =>
                adapter.checkReadiness(controller.signal)
              ).finally(() => owner.markReturned()),
            "ends by itself",
            "a readiness check",
            { startMs: readinessConfirmMs }
          ),
          readinessWithinMs,
          "the readiness check did not answer within its time"
        );
        expect(settleProblems(owner)).toEqual([]);
        expect(
          providerReadinessCheckSchema.safeParse(result).error
        ).toBeUndefined();
        expect(tools.requests).toBe(before);
      },
      setupMs + readinessWithinMs + toolsSettleMs + outerMarginMs
    );
  });
}
