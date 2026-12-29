import { askBot, checkChat, listBots } from "./bots";
import { searchChats } from "./chats";
import { editHereTool } from "./edit";
import type { BotTool } from "./mcp";
import { cancelRoutineRun, listRoutines, proposeRoutine, runRoutine } from "./routines";
import { getSetup, proposeChanges } from "./setup";
import { proposeSkill } from "./skills";
import { showCard } from "./interactions";
import { sessionOverview } from "./sessions";
import { draftReplyTool, searchChannelMessagesTool } from "./drafts";
import { sessionStatsTool } from "./stats";
import { continueSessionTool, listProjectsTool } from "./projects";
import { checkWorkerTool, listBotPermissionsTool, listWorkersTool, messageWorkerTool, startWorkerTool } from "./workers";
import { listWorkTool, planWorkTool, updateWorkTool } from "./work";

/** Every tool the "bots" MCP server offers, in the order agents see them. */
export const BOT_TOOLS: readonly BotTool[] = [listBots, askBot, checkChat, searchChats, searchChannelMessagesTool, getSetup, proposeSkill, proposeRoutine, listRoutines, runRoutine, cancelRoutineRun, proposeChanges, showCard, sessionOverview, startWorkerTool, listWorkersTool, checkWorkerTool, messageWorkerTool, listBotPermissionsTool, draftReplyTool, sessionStatsTool, listProjectsTool, continueSessionTool, planWorkTool, updateWorkTool, listWorkTool, editHereTool];
