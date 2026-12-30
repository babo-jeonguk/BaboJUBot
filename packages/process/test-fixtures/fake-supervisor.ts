// 감독 실행기의 약속으로 답하는 가짜 실행기. 설정 JSON을 인수로 받고, 넷째 핸들이 제어 통로다.
// 통로는 서버와 같은 해석기로 읽고 쓰며, 아는 요청 밖의 메시지·깨진 틀·틀린 차례는 `protocolBreakExit`로 끝난다.
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import { Socket } from "node:net";
import { afterOutput } from "../src/after-output.ts";
import { realClock } from "../src/clock.ts";
import {
  protocolBreakExit,
  type FakeSupervisor,
} from "../src/fake-supervisor-support.ts";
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
} from "../src/json-read-support.ts";
import {
  ControlMessageMalformed,
  MessageReader,
  encodeMessage,
  supervisorProtocol,
} from "../src/supervised.ts";
import { breakFake, FakeFault } from "./fake-end.ts";
import { hold } from "./lifeline.mjs";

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
      gate: isMaybe(isObjectOf({ port: isNumber, name: isText })),
    })
  ),
  endLog: isMaybe(isText),
});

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
    const leave = async () =>
      process.exit(await afterOutput(code, { urgent: realClock }));
    sendRest(() => void leave().catch(breakFake));
  };
  const end = (code: number) => choose((leave) => leave(), code);
  const broke = () => end(protocolBreakExit);
  const { endLog } = config;
  if (endLog !== undefined) {
    process.on("SIGTERM", () => appendFileSync(endLog, "TERM\n"));
    process.on("exit", (code) => appendFileSync(endLog, `exit ${code}\n`));
  }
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
    // 정리만 청하면 띄울 대표가 없는 시작과 같이 답한다.
    if (message === "start" || message === "clean") return start();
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
        const { replies, gate, exitCode } = answered;
        choose((leave) => {
          for (const [index, reply] of replies.entries())
            say(
              reply,
              index === replies.length - 1
                ? gate === undefined
                  ? leave
                  : () => hold(gate.port, gate.name, () => {}, exitCode)
                : undefined
            );
        }, exitCode);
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

const [given] = process.argv.slice(2);
if (given === undefined)
  throw new FakeFault({ code: "BAD_USAGE", usage: "fake-supervisor <config>" });
run(readJson(given, isFakeSupervisor, "<config>"));
