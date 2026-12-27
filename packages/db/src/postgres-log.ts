/** Postgres 로그에서 마지막으로 켠 Postgres의 줄. 앞의 로그를 지우지 못했으면 새 로그가 그 뒤에 이어진다. */
export const lastRunLog = (log: string) =>
  log.slice(Math.max(0, log.lastIndexOf("starting PostgreSQL")));
