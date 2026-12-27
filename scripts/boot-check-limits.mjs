import {
  clusterEndMs,
  earlierEndMs,
  databaseLimits,
  fastStopGraceMs,
  initdbLimitMs,
  startLimitMs,
} from "@babojubot/db/admin";
import { treeStopLimitMs, treeStopMs } from "@babojubot/process";
import {
  folderRemoveMs,
  supervisorStartLimitMs,
} from "@babojubot/process/test-cleanup";
import { serveSteps } from "./boot-check-flow.mjs";

// 실행 전체의 시한. 지나면 멈춤을 요청한 것과 같다. CI 실측 전체 소요(macOS 약 5초, Windows 약 13초)의 9배 이상이다.
export const runTimeoutMs = 120_000;

// DB 준비 한 번: 단계 상한의 합.
export const ensureDatabaseMs =
  databaseLimits.connect +
  databaseLimits.catalog +
  databaseLimits.create +
  databaseLimits.end;
// 정지 한 번. 앞뒤의 연결 닫기·주인 기록 정리·폴더 지우기는 제품 상한이 없어 들지 않는다.
export const embeddedStopMs = treeStopLimitMs(fastStopGraceMs) + clusterEndMs;

// 새 폴더의 initdb나 앞 Postgres의 끝 기다리기 가운데 하나, 켜기 한 번, 앱 DB 만들기.
export const openStepMs =
  Math.max(initdbLimitMs, earlierEndMs) + startLimitMs + ensureDatabaseMs;
// 닫을 때 정지 한 번과, 그 뒤 모두 끝났는지 보기.
export const closeStepMs = embeddedStopMs + clusterEndMs;

// 서버를 모두 끈 뒤 내장 Postgres가 스스로 끝나기까지의 상한.
export const cleanupTimeoutMs = earlierEndMs;

// 끝낸 서버 단계마다 트리 끄기 한 번.
export const serveStopMs = (count) => count * treeStopMs;

// 셀 수 없음: 주인 연결 확인, 마이그레이션 확인 질의, 닫을 때 연결 닫기는
// 제품에 내보낸 상한이 없다. 덮는 것: 같은 컴퓨터의 짧은 질의 몇 개.
const unboundedDbWorkMs = 30_000;

// 멈춤은 단계 사이에만 보이므로 가장 긴 길을 담는다: 열기 시작 때 멈춤이 오면
// 열기, 닫기, 정리의 모든 단계를 차례로 지나간다.
// 서버 단계가 준비 줄을 기다리는 중 멈춤이 오면 시작 보고를 이만큼 더 기다린다.
export const stopGraceMs =
  openStepMs +
  closeStepMs +
  serveStopMs(serveSteps.length) +
  supervisorStartLimitMs +
  cleanupTimeoutMs +
  folderRemoveMs +
  unboundedDbWorkMs;

// 강제로 끝낸 서버가 끝나기까지의 상한. 결과 줄(SERVER_NOT_KILLED)에 실려 시험도 같은 값을 읽는다.
export const stopWaitMs = 10_000;
