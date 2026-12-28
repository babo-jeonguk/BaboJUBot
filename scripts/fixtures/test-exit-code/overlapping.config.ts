import { fileURLToPath } from "node:url";

export default {
  test: {
    dir: fileURLToPath(new URL(".", import.meta.url)),
    include: ["overlapping.check.ts"],
    globals: true,
    reporters: [
      "default",
      fileURLToPath(new URL("./run-record.ts", import.meta.url)),
    ],
  },
};
