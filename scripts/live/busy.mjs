const busyDefaultSeconds = 25;
const seconds = Number(process.argv[2] ?? busyDefaultSeconds);
setTimeout(() => {
  console.log("done");
}, seconds * 1000);
