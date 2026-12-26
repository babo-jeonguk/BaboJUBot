import {
  clusterEndMs,
  dataDirProbeMs,
  ensureDatabaseMs,
  initdbLimitMs,
  leftoverStopSeconds,
  pgCtlMarginMs,
  pgCtlQuickMs,
  pgCtlStartMs,
  stopClusterMs,
  stopSeconds,
} from "@babojubot/db/admin";
import { treeStopMs } from "@babojubot/process";
import {
  commandEndMs,
  folderRemoveMs,
  supervisorStartLimitMs,
} from "@babojubot/process/test-cleanup";
import { serveSteps } from "./boot-check-flow.mjs";

// 실행 전체의 시한. 지나면 멈춤을 요청한 것과 같다. CI 실측 전체 소요(macOS 약 5초, Windows 약 13초)의 9배 이상이다.
export const runTimeoutMs = 120_000;

// 새 폴더의 initdb나 남은 영구 cluster 정지(돌고 있는지·그 폴더의 서버인지 묻고 멈춤) 가운데 하나, 주어진 port에서 한 번의
// `pg_ctl start`, 앱 DB 만들기.
export const openStepMs =
  Math.max(
    initdbLimitMs,
    pgCtlQuickMs +
      dataDirProbeMs +
      stopClusterMs({ seconds: leftoverStopSeconds, escalate: false })
  ) +
  pgCtlStartMs +
  ensureDatabaseMs;
// 닫을 때 영구 cluster의 정상 정지 한 번과 그 프로세스가 모두 끝나기까지.
export const closeStepMs =
  stopClusterMs({ seconds: stopSeconds, escalate: false }) + clusterEndMs;

// 남은 내장 Postgres를 멈추기까지의 상한. 제품이 한 번의 `pg_ctl stop`에 주는 합
// (`-t` 시한과 pg_ctl 자체가 끝나기를 기다리는 여유)과 같다.
export const cleanupTimeoutMs = leftoverStopSeconds * 1_000 + pgCtlMarginMs;

// 끝낸 서버 단계마다 트리 끄기 한 번.
export const serveStopMs = (count) => count * treeStopMs;

// 셀 수 없음: 주인 연결 확인, 마이그레이션 확인 질의, 닫을 때 연결 닫기, macOS의 시작 시각 읽기(ps)는
// 제품에 내보낸 상한이 없다. 덮는 것: 같은 컴퓨터의 짧은 질의 몇 개, pg_ctl 경로 조회(embedded-postgres 모듈 읽기).
const unboundedDbWorkMs = 30_000;

// 멈춤은 단계 사이에만 보이므로 가장 긴 길을 담는다: 열기 시작 때 멈춤이 오면
// 열기, 닫기, 정리의 모든 단계를 차례로 지나간다. 남은 Postgres 단계는 상한 뒤에도 pg_ctl이 끝나기를 기다린다.
// 서버 단계가 준비 줄을 기다리는 중 멈춤이 오면 시작 보고를 이만큼 더 기다린다.
export const stopGraceMs =
  openStepMs +
  closeStepMs +
  serveStopMs(serveSteps.length) +
  supervisorStartLimitMs +
  cleanupTimeoutMs +
  commandEndMs +
  folderRemoveMs +
  unboundedDbWorkMs;

// 강제로 끝낸 서버가 끝나기까지의 상한. 결과 줄(SERVER_NOT_KILLED)에 실려 시험도 같은 값을 읽는다.
export const stopWaitMs = 10_000;
