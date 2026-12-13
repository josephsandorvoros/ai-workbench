import assert from "node:assert/strict";
import test from "node:test";
import { CanvasCreationTracker } from "./canvasCreationTracker.ts";
import type { CanvasDocumentSummary } from "../api/compatClient.ts";

function document(id: string, chatId = "chat-1", createdByAi = true): CanvasDocumentSummary {
  return { id, chat_id: chatId, title: id, project: null, revision: 1, updated_at: 1, created_by_ai: createdByAi };
}

test("detects new agent items for the active chat without reopening existing or manual items", () => {
  const tracker = new CanvasCreationTracker();
  const old = document("old");
  assert.deepEqual(tracker.update([old], "chat-1"), []);
  const manual = document("manual", "chat-1", false);
  const other = document("other", "chat-2");
  assert.deepEqual(tracker.update([manual, other, old], "chat-1"), []);
  const created = document("created");
  const second = document("second");
  assert.deepEqual(tracker.update([second, created, manual, other, old, second], "chat-1"), [second, created]);
  assert.deepEqual(tracker.update([{ ...created, revision: 2 }, second], "chat-1"), []);
});

test("an item already opened by a direct tool event is not opened again by polling", () => {
  const tracker = new CanvasCreationTracker();
  tracker.update([], "chat-1");
  assert.equal(tracker.remember("created"), true);
  assert.deepEqual(tracker.update([document("created")], "chat-1"), []);
  assert.equal(tracker.remember("created"), false);
});
