// 실제 시험의 "오래 걸리는 작업". 지정한 초만큼 일하다가 끝난다.
/** 길이를 주지 않았을 때 일하는 초. */
const busyDefaultSeconds = 25;
const seconds = Number(process.argv[2] ?? busyDefaultSeconds);
setTimeout(() => {
  console.log("done");
}, seconds * 1000);
