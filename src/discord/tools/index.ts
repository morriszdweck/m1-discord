import type { ToolSpec } from "../../agent/types.js";
import { automationTools } from "./automation.js";
import { browserTools } from "./browser.js";
import { channelTools } from "./channels.js";
import { dmTools } from "./dm.js";
import { guildTools } from "./guild.js";
import { memberTools } from "./members.js";
import { messageTools } from "./messages.js";
import { noteTools } from "./notes.js";
import { pollTools } from "./polls.js";
import { roleTools } from "./roles.js";
import { silenceTools } from "./silence.js";
import type { ToolDef } from "./types.js";

export const allTools: ToolDef[] = [
  ...guildTools,
  ...channelTools,
  ...roleTools,
  ...memberTools,
  ...messageTools,
  ...noteTools,
  ...automationTools,
  ...dmTools,
  ...browserTools,
  ...pollTools,
  ...silenceTools,
];

const byName = new Map<string, ToolDef>();
for (const tool of allTools) {
  if (byName.has(tool.name)) throw new Error(`duplicate tool name: ${tool.name}`);
  byName.set(tool.name, tool);
}

export function getTool(name: string): ToolDef | undefined {
  return byName.get(name);
}

/**
 * Function-calling specs for the model. `readOnly` exposes only tools that cannot change anything
 * (used by the daily heartbeat), excluding staff-only reads such as private notes.
 */
export function toolSpecs(readOnly = false): ToolSpec[] {
  const tools = readOnly
    ? allTools.filter(
        (tool) => !tool.write && !tool.destructive && !tool.staffOnly && !tool.silent && !tool.readOnlyExcluded,
      )
    : allTools;
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.schema,
    },
  }));
}
