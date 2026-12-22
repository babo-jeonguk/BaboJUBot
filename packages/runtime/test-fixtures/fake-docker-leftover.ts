// Fake `docker` for the leftover-container listing failure test. argv: <owner> <docker args...>.
import { answerFakeDocker } from "./fake-docker-requests.ts";

const [owner, ...args] = process.argv.slice(2);
if (owner === undefined)
  throw new Error("usage: fake-docker-leftover <owner> <docker args...>");

const ownerLabel = `label=babojubot.owner=${owner}`;
const otherOwnerLabel = `label=babojubot.owner=${owner}-other`;

await answerFakeDocker(args, [
  {
    kind: "ps",
    read(args) {
      const [first, second] = args;
      if (
        first === "ps" &&
        args.length === 4 &&
        second === "-aq" &&
        args[2] === "--filter" &&
        (args[3] === ownerLabel || args[3] === otherOwnerLabel)
      )
        return { other: args[3] === otherOwnerLabel };
      return undefined;
    },
    reply(request: { other: boolean }) {
      if (request.other) {
        process.stderr.write("Error response from daemon: cannot list\n");
        return 31;
      }
      return 0;
    },
  },
  {
    kind: "run",
    read(args) {
      const [first] = args;
      if (
        first === "run" &&
        args.length === 12 &&
        args[1] === "-d" &&
        args[2] === "--name" &&
        args[4] === "--network" &&
        args[5] === "none" &&
        args[6] === "--entrypoint" &&
        args[7] === "sleep" &&
        args[8] === "--label" &&
        (args[9] === `babojubot.owner=${owner}` ||
          args[9] === `babojubot.owner=${owner}-other`) &&
        args[10] === "babojubot-runner-test" &&
        args[11] === "300"
      )
        return { kind: "run" };
      return undefined;
    },
    reply() {
      return 0;
    },
  },
  {
    kind: "rm",
    read(args) {
      const [first, second] = args;
      if (first === "rm" && args.length === 3 && second === "-f")
        return { kind: "rm" };
      return undefined;
    },
    reply() {
      return 0;
    },
  },
  {
    kind: "container inspect",
    read(args) {
      const [first, second] = args;
      if (first === "container" && second === "inspect" && args.length === 3)
        return { kind: "container inspect" };
      return undefined;
    },
    reply() {
      process.stderr.write("Error: No such container: gone\n");
      return 1;
    },
  },
]);
