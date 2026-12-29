// Fake `docker` for the leftover-container listing failure test. argv: <owner> <docker args...>.
import { FakeFault } from "@babojubot/process/fake-end";
import { answerFakeDocker } from "./fake-docker-requests.ts";

const [owner, ...dockerArgs] = process.argv.slice(2);
if (owner === undefined)
  throw new FakeFault({
    code: "BAD_USAGE",
    usage: "fake-docker-leftover <owner> <docker args...>",
  });

const ownerLabel = `label=babojubot.owner=${owner}`;
const otherOwnerLabel = `label=babojubot.owner=${owner}-other`;

await answerFakeDocker(dockerArgs, [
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
]);
