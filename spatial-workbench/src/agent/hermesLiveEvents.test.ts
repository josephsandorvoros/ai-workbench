import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyHermesEvent, emptyHermesTurn, projectWritePath, type HermesLiveEvent, type HermesLiveTurn } from "./hermesLiveEvents.ts";

function run(events: Array<[string, Record<string, unknown>?]>): HermesLiveTurn {
  return events.reduce(
    (turn, [type, payload], index) => applyHermesEvent(turn, { seq: index + 1, type, payload: payload ?? {} } as HermesLiveEvent),
    emptyHermesTurn(),
  );
}

describe("applyHermesEvent", () => {
  it("retains confirmed edits across interruption, excluding failures and no-ops", () => {
    const path = "/work/projects/test/file.ts";
    const result = { success: true, files_modified: [path], diff: "--- old\n+++ new\n@@ -1 +1,2 @@\n-a\n+b\n+c\n" };
    const turn = run([
      ["tool.complete", { tool_id: "1", name: "patch", result }],
      ["tool.complete", { tool_id: "2", name: "patch", result: { ...result, no_change: true } }],
      ["tool.complete", { tool_id: "3", name: "patch", result: { ...result, error: "failed" } }],
      ["tool.complete", { tool_id: "4", name: "terminal", result }],
      ["message.complete", { status: "interrupted" }],
    ]);
    assert.deepEqual(turn.tools.flatMap(tool => tool.writes ?? []), [{ path, action: "Edited", added: 2, removed: 1 }]);
    assert.equal(projectWritePath(path, "/work/"), "projects/test/file.ts");
    assert.equal(projectWritePath(path, "/other"), undefined);
    assert.equal(projectWritePath("projects/test/../other/file"), undefined);
  });

  it("streams text and reasoning and finishes on message.complete", () => {
    const turn = run([
      ["message.start"],
      ["reasoning.delta", { text: "think " }],
      ["reasoning.delta", { text: "more" }],
      ["message.delta", { text: "Hel" }],
      ["message.delta", { text: "lo" }],
      ["message.complete", { text: "Hello", status: "complete", usage: { prompt: 120, context_used: 500, context_max: 1000, context_percent: 50 } }],
    ]);
    assert.equal(turn.text, "Hello");
    assert.equal(turn.reasoning, "think more");
    assert.equal(turn.done, true);
    assert.equal(turn.outcome, "complete");
    assert.deepEqual(turn.usage, { inputTokens: 120, contextUsed: 500, contextMax: 1000, contextPercent: 50, estimated: false });
  });

  it("uses the final text when nothing streamed", () => {
    assert.equal(run([["message.complete", { text: "Only final" }]]).text, "Only final");
  });

  it("tracks tool rows by id", () => {
    const turn = run([
      ["tool.start", { tool_id: "t1", name: "terminal", args: { command: "ls" } }],
      ["tool.start", { tool_id: "t1", name: "terminal" }],
      ["tool.complete", { tool_id: "t1", name: "terminal", summary: "2 files" }],
      ["tool.complete", { tool_id: "t2", name: "read_file", result: { success: false } }],
    ]);
    assert.equal(turn.tools.length, 2);
    assert.deepEqual(turn.tools[0], { id: "t1", name: "terminal", args: "{\n  \"command\": \"ls\"\n}", status: "done", output: "2 files" });
    assert.equal(turn.tools[1].status, "error");
  });

  it("tracks concurrent subagents and preserves terminal state against late progress", () => {
    const turn = run([
      ["subagent.start", { subagent_id: "one", goal: "Review code", model: "model-a" }],
      ["subagent.start", { subagent_id: "two", goal: "Run tests" }],
      ["subagent.tool", { subagent_id: "one", tool_name: "search_files", tool_count: 2 }],
      ["subagent.progress", { subagent_id: "two", text: "Running tests" }],
      ["subagent.complete", { subagent_id: "one", status: "failed", summary: "Tests failed", duration_seconds: 12.5 }],
      ["subagent.progress", { subagent_id: "one", text: "late event" }],
    ]);
    assert.deepEqual(turn.subagents[0], {
      id: "one", goal: "Review code", model: "model-a", status: "failed", activity: "search_files",
      toolName: "search_files", summary: "Tests failed", toolCount: 2, durationSeconds: 12.5,
    });
    assert.equal(turn.subagents[1].status, "running");
    assert.equal(turn.subagents[1].activity, "Running tests");
  });

  it("keeps the latest tool separate from batched progress text", () => {
    const turn = run([
      ["subagent.start", { subagent_id: "one", goal: "Research" }],
      ["subagent.tool", { subagent_id: "one", tool_name: "web_search" }],
      ["subagent.progress", { subagent_id: "one", text: "Searched several sources" }],
      ["subagent.thinking", { subagent_id: "one" }],
    ]);
    assert.equal(turn.subagents[0].toolName, "web_search");
    assert.equal(turn.subagents[0].activity, "Searched several sources");
  });

  it("tracks older identity fields and does not invent a successful outcome", () => {
    const turn = run([
      ["subagent.start", { goal: "Review", task_index: 0, delegation_id: "batch-a" }],
      ["subagent.complete", { goal: "Review", task_index: 0, delegation_id: "batch-a" }],
      ["subagent.start", { goal: "Review", task_index: 0, delegation_id: "batch-b" }],
    ]);
    assert.equal(turn.subagents.length, 2);
    assert.equal(turn.subagents[0].status, "finished");
    assert.equal(turn.subagents[1].status, "running");
  });

  it("adds approvals and removes cancelled ones", () => {
    const pending = run([["approval.request", { id: "srq-1", command: "rm -rf x", choices: ["once", "deny"] }]]);
    assert.deepEqual(pending.approvals, [{ id: "srq-1", command: "rm -rf x", description: "", toolName: "terminal", choices: ["once", "deny"] }]);
    const cancelled = applyHermesEvent(pending, { seq: 9, type: "request.cancel", payload: { id: "srq-1" } });
    assert.deepEqual(cancelled.approvals, []);
  });

  it("restores input once, removes cancelled prompts and clears requests on completion", () => {
    const request = { id: "q1", method: "clarify", questions: [{ qid: "target", question: "Which target?" }] };
    const pending = run([["input.request", request], ["input.request", request]]);
    assert.equal(pending.inputs.length, 1);
    assert.equal(pending.inputs[0].method, "clarify");
    const cancelled = applyHermesEvent(pending, { seq: 3, type: "request.cancel", payload: { id: "q1" } });
    assert.deepEqual(cancelled.inputs, []);
    assert.deepEqual(run([["input.request", request], ["message.complete"]]).inputs, []);
    assert.deepEqual(run([["message.complete"], ["input.request", request], ["connection.closed"]]).inputs, []);
  });

  it("resets turn state without losing model identity and reports capability gaps once", () => {
    const turn = run([
      ["session.info", { model: "selected-model" }],
      ["message.complete", { text: "Earlier reply" }],
      ["message.start"],
      ["client.unsupported", { message: "window.read is unavailable" }],
      ["client.unsupported", { message: "window.read is unavailable" }],
    ]);
    assert.equal(turn.model, "selected-model");
    assert.equal(turn.text, "");
    assert.equal(turn.done, false);
    assert.deepEqual(turn.warnings, ["window.read is unavailable"]);
  });

  it("reports interrupted, error and lost outcomes", () => {
    assert.equal(run([["message.complete", { status: "interrupted" }]]).outcome, "interrupted");
    assert.equal(run([["message.complete", { status: "cancelled", outcome: "interrupted" }]]).outcome, "interrupted");
    const failed = run([["message.complete", { status: "error", error: "provider down" }]]);
    assert.equal(failed.outcome, "error");
    assert.equal(failed.error, "provider down");
    const lost = run([["message.delta", { text: "part" }], ["error", { message: "boom" }], ["connection.closed"]]);
    assert.equal(lost.outcome, "lost");
    assert.equal(lost.error, "boom");
    assert.equal(lost.text, "part");
  });

  it("ignores unknown events and interim text that already streamed", () => {
    const turn = run([["pet.update", { x: 1 }], ["message.interim", { text: "dup", already_streamed: true }]]);
    assert.deepEqual(turn, emptyHermesTurn());
  });

  it("shows thinking spinners as status and drops reasoning that repeats the reply", () => {
    const turn = run([
      ["thinking.delta", { text: "pondering..." }],
      ["message.delta", { text: "Answer" }],
      ["reasoning.available", { text: "Answer" }],
    ]);
    assert.equal(turn.reasoning, "");
    assert.equal(turn.status, "");
    assert.equal(run([["thinking.delta", { text: "pondering..." }]]).status, "pondering...");
  });
});
