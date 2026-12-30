import { denialReason } from "../../scripts/protect-documents.ts";

export default {
  id: "protect-documents",
  async setup(ctx: {
    permission: {
      hook(
        name: "evaluate",
        callback: (event: {
          action: string;
          resources: string[];
          effect: string;
          message: string;
        }) => void
      ): Promise<void>;
    };
  }) {
    await ctx.permission.hook("evaluate", (event) => {
      if (event.action !== "edit") return;
      const reason = denialReason(event.resources);
      if (reason) {
        event.effect = "deny";
        event.message = reason;
      }
    });
  },
};
