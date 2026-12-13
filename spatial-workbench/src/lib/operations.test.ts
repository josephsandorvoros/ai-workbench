import assert from "node:assert/strict";
import test from "node:test";
import { jobActivity, loadJobActivity, report, sessionActivity } from "./operations.ts";

const summary = { id: "j1", title: "Build", stage: "done", updated_at: 1700000000, archived: 0, subtasks: [] };

test("worker totals distinguish explicit zero, partial reports, unavailable and pending usage", () => {
  const attempt = { attempt: 1, status: "done", usage_available: 1, finished_at: 1700000000,
    input_tokens: 10, output_tokens: 5, cost: 0 };
  const rows = jobActivity({ ...summary, subtasks: [{ idx: 0, title: "Test", attempts: [
    attempt,
    { ...attempt, attempt: 2, output_tokens: null, cost: null },
    { ...attempt, attempt: 3, usage_available: 0, cost: 10 },
    { ...attempt, attempt: 4, status: "running", finished_at: null },
  ] }] });
  const totals = report(rows, "", "", 0);
  assert.equal(totals.attempts, 4);
  assert.deepEqual(totals.input, { count: 2, total: 20 });
  assert.deepEqual(totals.output, { count: 1, total: 5 });
  assert.deepEqual(totals.cost, { count: 1, total: 0 });
  assert.deepEqual(report(rows, "Worker", "attempt 3", 0).cost, { count: 0, total: null });
});

test("history merges seconds and milliseconds, skips linked sessions and filters without exposing tool arguments", () => {
  const session = { source: "hermes" as const, title: "Plan", model: "Pro", message_count: 1,
    started_at: 1700000001, last_activity_at: null, archived: false, cwd: null };
  const rows = sessionActivity([{ ...session, id: "a" }, { ...session, id: "b", workbench_chat_id: "chat" }],
    [{ id: "chat", title: "Saved", updatedAt: 1700000003000, messages: [{
      id: "message", role: "assistant", content: "private", timestamp: 1700000002000,
      toolCalls: [{ id: "call", name: "search", args: "private", summary: "private", status: "done" }],
    }] }]);
  assert.deepEqual(report(rows, "", "", 0).matches.map(row => row.source), ["Workbench", "Tool", "Hermes"]);
  assert.equal(report(rows, "Hermes", "PRO", 1700000001000).matches.length, 1);
  assert.equal(report(rows, "Hermes", "Pro", 1700000002000).matches.length, 0);
  assert.ok(!JSON.stringify(rows).includes("private"));
});

test("one failed detail retains its job snapshot and other job events", async t => {
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("?")) return Response.json({ ok: true, jobs: [summary, { ...summary, id: "j2" }] });
    if (url.endsWith("/j2")) return Response.json({ ok: false });
    return Response.json({ ok: true, job: { ...summary, events: [{ ts: 1700000000, kind: "worker", message: "done" }] } });
  });
  const result = await loadJobActivity(new AbortController().signal);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.rows.map(row => row.source), ["Job", "Event", "Job"]);
});
