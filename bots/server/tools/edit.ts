import { z } from "zod";
import { coordinates } from "../../shared/coordination";
import type { MainGuard } from "../main-guard";
import { defineTool } from "./mcp";

let guard: MainGuard | null = null;
export function setMainGuard(next: MainGuard | null): void { guard = next; }

export const editHereTool = defineTool({
  name: "edit_here",
  description: "Ask the user to let you change project files yourself in this chat until this turn ends. Only when they asked for the change to be made right here; otherwise use start_worker.",
  input: z.object({ change: z.string().min(1).max(500).describe("What you'll change and in which files, in the user's language. The user sees this when they decide.") }),
  available: ({ bot }) => coordinates(bot),
  async run(_input, { agentId }) {
    // Reached only after the user approved the call.
    guard?.allowEdits(agentId);
    return "The user agreed. You can change project files in this chat until this turn ends.";
  },
});
