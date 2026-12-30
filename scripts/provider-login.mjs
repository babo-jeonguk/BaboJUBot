import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createConnection,
  LoginInputCancelled,
  runLogin,
} from "@babojubot/runtime";
import { realClock } from "@babojubot/process";
import { afterOutput } from "@babojubot/process/after-output";

const [name, flag, value] = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.resolve(
  flag === "--home" && value
    ? value
    : (process.env.BABOJUBOT_HOME ?? path.join(root, ".babojubot"))
);
if (!name) {
  console.error("Usage: pnpm provider:login <connection> [--home <folder>]");
  process.exit(await afterOutput(2));
}
try {
  await runLogin(
    createConnection(name, { dataDir, clock: realClock, now: () => new Date() })
  );
} catch (error) {
  if (error instanceof LoginInputCancelled) {
    console.error("Login cancelled.");
    process.exitCode = 130;
  } else {
    throw error;
  }
}
