// 감독 실행기의 약속으로 답하는 가짜 실행기. 시험이 `node <이 파일> <설정 JSON>`으로 띄우고, 넷째 핸들이 제어 통로다.
// 통로는 서버와 같은 해석기로 읽고 쓰며, 아는 요청 밖의 메시지·깨진 틀·틀린 차례는 `protocolBreakExit`로 끝난다.
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import { Socket } from "node:net";
import { breakFake } from "../test-fixtures/fake-end.ts";
import { afterOutput } from "./after-output.ts";
import {
  isBoolean,
  isEither,
  isFilledListOf,
  isListOf,
  isMaybe,
  isNumber,
  isObjectOf,
  isOneOf,
  isText,
  readJson,
  type Is,
} from "./json-read-support.ts";
import {
  ControlMessageMalformed,
  MessageReader,
  encodeMessage,
  supervisorProtocol,
} from "./supervised.ts";

/**
 * 답한 뒤의 끝. 스스로 끝나는 가짜는 서버가 강제로 끝내는 일과 경합하므로, 스스로 끝나는 것이 그 장면일 때만 고른다.
 * `when-stopped`는 끄기 요청에 답한 뒤에야 끝나고, `stop-unanswered`는 그 요청에 답하지도 끝나지도 않는다.
 */
export type FakeEnding =
  | { kind: "after-answering" }
  | { kind: "stop-unanswered" }
  | {
      kind: "when-stopped";
      replies: readonly [string, ...string[]];
      exitCode: number;
      lingerMs: number;
    };

export type FakeSupervisor = {
  /** 첫 메시지. 없으면 이 판의 인사다. */
  hello?: string;
  /** 시작 요청을 받으면 띄울 대표. 없으면 띄우지 않는다. */
  leader?: {
    command: readonly string[];
    /** 대표의 출력을 이 프로그램의 출력으로 물려주는지. */
    stdout: "ignore" | "inherit";
    /** 따로 된 그룹으로 띄우고 놓아 이 프로그램과 함께 끝나지 않게 하는지. */
    detached: boolean;
    /** 대표의 끝을 `exit`·`exit-signal`로 알리는지. */
    reportsExit: boolean;
  };
  /** 시작 요청을 다 읽은 뒤 쓰는 답. `PID`는 대표(없으면 이 프로그램)의 번호로 바뀐다. */
  answers: readonly string[];
  ending: FakeEnding;
  /** SIGTERM을 받으면 남길 파일. */
  termLog?: string;
};

const isTexts = isListOf(isText);
const isFakeSupervisor: Is<FakeSupervisor> = isObjectOf({
  hello: isMaybe(isText),
  leader: isMaybe(
    isObjectOf({
      command: isTexts,
      stdout: isOneOf("ignore", "inherit"),
      detached: isBoolean,
      reportsExit: isBoolean,
    })
  ),
  answers: isTexts,
  ending: isEither(
    isObjectOf({ kind: isOneOf("after-answering", "stop-unanswered") }),
    isObjectOf({
      kind: isOneOf("when-stopped"),
      replies: isFilledListOf(isText),
      exitCode: isNumber,
      lingerMs: isNumber,
    })
  ),
  termLog: isMaybe(isText),
});

/** 같은 약속 판이지만 첫 메시지에 시작 시각과 부팅의 칸이 없는 실행기. */
export const unnamedStart: FakeSupervisor = {
  hello: `babojubot-supervisor ${supervisorProtocol}`,
  answers: [],
  ending: {
    kind: "when-stopped",
    replies: ["ended"],
    exitCode: 0,
    lingerMs: 0,
  },
};

/** 아는 요청 밖의 메시지를 받았다: 시험은 이 끝을 약속 위반으로 본다. */
export const protocolBreakExit = 86;

const isWholeNumber = (text: string) =>
  text !== "" && [...text].every((digit) => digit >= "0" && digit <= "9");

/** 시작 전에 서버가 보내는 요청의 모양. 환경 값은 `env` 뒤의 `이름=값`에서 첫 `=`로 가른다. */
function requestEntry(message: string): "env" | "known" | undefined {
  const [kind, ...rest] = message.split(" ");
  const value = rest.join(" ");
  switch (kind) {
    case "env":
      return value.indexOf("=") > 0 && !value.includes("\0")
        ? "env"
        : undefined;
    case "record":
      return value !== "" ? "known" : undefined;
    case "marker":
      return value !== "" && !value.includes(" ") ? "known" : undefined;
    case "recorded":
      return rest.length === 2 && rest.every(isWholeNumber)
        ? "known"
        : undefined;
    default:
      return undefined;
  }
}

function run(config: FakeSupervisor) {
  const control = new Socket({ fd: 3 });
  const reader = new MessageReader();
  const say = (text: string, then?: () => void) =>
    control.write(encodeMessage(text), then);
  let ending = false;
  /** 끝을 고른다. 고른 뒤에 온 것은(같은 조각의 다음 메시지, 깨진 틀, 통로의 끝) 그 끝을 바꾸지 않는다. */
  const choose = (sendRest: (leave: () => void) => void, code: number) => {
    if (ending) return;
    ending = true;
    const leave = async () => process.exit(await afterOutput(code, "urgent"));
    sendRest(() => void leave().catch(breakFake));
  };
  const end = (code: number) => choose((leave) => leave(), code);
  const broke = () => end(protocolBreakExit);
  const { termLog } = config;
  if (termLog) process.on("SIGTERM", () => appendFileSync(termLog, "TERM\n"));
  say(config.hello ?? `babojubot-supervisor ${supervisorProtocol} - -`);
  const env = { ...process.env };
  let phase: "requesting" | "started" | "stopping" = "requesting";
  const start = () => {
    phase = "started";
    let leader: ChildProcess | undefined;
    if (config.leader) {
      const [command, ...args] = config.leader.command;
      if (command === undefined) return broke();
      leader = spawn(command, args, {
        stdio: ["ignore", config.leader.stdout, "ignore"],
        detached: config.leader.detached,
        env,
      });
      if (config.leader.detached) leader.unref();
      if (config.leader.reportsExit)
        leader.once("exit", (code, signal) =>
          say(signal ? `exit-signal ${signal}` : `exit ${code}`)
        );
    }
    const pid = String(leader?.pid ?? process.pid);
    for (const answer of config.answers) say(answer.replaceAll("PID", pid));
    if (config.ending.kind === "after-answering")
      choose(
        (leave) =>
          control.end((error?: Error | null) => {
            if (error) throw error;
            leave();
          }),
        0
      );
  };
  const requested = (message: string) => {
    if (message === "start") return start();
    const entry = requestEntry(message);
    if (entry === undefined) return broke();
    if (entry === "env") {
      const pair = message.slice("env ".length);
      const at = pair.indexOf("=");
      env[pair.slice(0, at)] = pair.slice(at + 1);
    }
  };
  const stopped = (message: string) => {
    const grace = message.startsWith("stop ")
      ? message.slice("stop ".length)
      : undefined;
    if (grace === undefined || !isWholeNumber(grace)) return broke();
    phase = "stopping";
    const answered = config.ending;
    switch (answered.kind) {
      case "after-answering":
        return broke();
      case "stop-unanswered":
        return;
      case "when-stopped": {
        const [last, ...before] = answered.replies.toReversed();
        for (const reply of before.toReversed()) say(reply);
        choose(
          (leave) => say(last!, () => setTimeout(leave, answered.lingerMs)),
          answered.exitCode
        );
      }
    }
  };
  const take = (message: string) => {
    if (ending) return;
    // 대표를 멈추라는 요청은 시작 뒤에 받되 이 가짜는 아무것도 끄지 않는다.
    const toLeader = message === "interrupt" || message === "kill-leader";
    switch (phase) {
      case "requesting":
        return requested(message);
      case "started":
        return toLeader ? undefined : stopped(message);
      case "stopping":
        return toLeader ? undefined : broke();
    }
  };
  control.on("data", (chunk: Buffer) => {
    let messages: string[];
    try {
      messages = reader.push(chunk);
    } catch (error) {
      if (error instanceof ControlMessageMalformed) return broke();
      throw error;
    }
    for (const message of messages) take(message);
  });
  control.on("end", () => end(1));
}

if (import.meta.main) {
  const [config] = process.argv.slice(2);
  if (config === undefined)
    throw new Error("the fake supervisor needs its config");
  run(readJson(config, isFakeSupervisor));
}
