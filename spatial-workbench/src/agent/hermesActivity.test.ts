import assert from "node:assert/strict";
import { test } from "node:test";
import { hermesActivityStatus, hermesToolCategory, type HermesActivity } from "./hermesActivity.ts";
import { applyHermesEvent, emptyHermesTurn } from "./hermesLiveEvents.ts";

test("activity groups tool names without treating MCP names as built-in tools", () => {
  const groups = {
    FILES: ["read_file", "write_file", "patch", "search_files"],
    SHELL: ["terminal", "execute_code", "process_manage"],
    WEB: ["web_search", "web_extract"],
    BROWSER: ["browser_exec"],
    AGENTS: ["delegate_task", "cronjob", "cronjob_list", "subagent.start", "subagent.tool"],
    MEMORY: ["memory", "lcm_search", "lcm_expand"],
    YOU: ["clarify", "todo_list"],
    TOOLS: ["mcp_read_file", "unknown", ""],
  };
  for (const [category, names] of Object.entries(groups)) {
    for (const name of names) assert.equal(hermesToolCategory(name), category, name);
  }
});

test("activity reflects actual Hermes events and connection state", () => {
  const activity: HermesActivity = { enabled: true, running: true, startedAt: 1, lastEventAt: null, turn: emptyHermesTurn(), error: "" };
  assert.equal(hermesActivityStatus(activity).label, "Waiting for Hermes");
  activity.turn = applyHermesEvent(activity.turn!, { seq: 1, type: "tool.start", payload: { tool_id: "1", name: "terminal" } });
  assert.equal(hermesActivityStatus(activity).label, "terminal");
  activity.turn = applyHermesEvent(activity.turn, { seq: 2, type: "subagent.start", payload: { subagent_id: "s1", goal: "Review" } });
  assert.equal(hermesActivityStatus(activity).label, "1 subagent active");
  activity.turn = applyHermesEvent(activity.turn, { seq: 3, type: "approval.request", payload: { id: "approval" } });
  assert.equal(hermesActivityStatus(activity).label, "Needs approval");
  activity.turn = { ...activity.turn, status: "Reconnecting to Hermes…" };
  assert.equal(hermesActivityStatus(activity).label, "Reconnecting");
  activity.turn = applyHermesEvent(activity.turn, { seq: 3, type: "message.complete", payload: { status: "error" } });
  assert.equal(hermesActivityStatus(activity).label, "Needs attention");
  activity.enabled = false;
  assert.equal(hermesActivityStatus(activity).label, "Not selected");
});

test("background subagents remain active after the parent completes", () => {
  const activity: HermesActivity = { enabled: true, running: false, startedAt: null, lastEventAt: null, turn: emptyHermesTurn(), error: "" };
  activity.turn = applyHermesEvent(activity.turn!, { seq: 1, type: "subagent.start", payload: { subagent_id: "s1", goal: "Review" } });
  activity.turn = applyHermesEvent(activity.turn, { seq: 2, type: "message.complete", payload: { status: "complete" } });
  assert.equal(hermesActivityStatus(activity).label, "1 subagent active");
  activity.turn = applyHermesEvent(activity.turn, { seq: 3, type: "subagent.tool", payload: { subagent_id: "s1", tool_name: "read_file" } });
  assert.equal(activity.turn.subagents[0].activity, "read_file");
  activity.turn = applyHermesEvent(activity.turn, { seq: 4, type: "subagent.complete", payload: { subagent_id: "s1", status: "completed" } });
  assert.equal(hermesActivityStatus(activity).label, "Complete");
});
