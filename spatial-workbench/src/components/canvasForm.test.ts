import assert from "node:assert/strict";
import test from "node:test";
import { choices, newQuestion, readForm, writeForm, type CanvasForm } from "./canvasForm.ts";

test("Canvas form drafts retain choices, multiline answers and Markdown literals through storage", () => {
  const form: CanvasForm = { version: 1, questions: [
    { ...newQuestion(), prompt: "Notes?", answer: "first\n```\nlast" },
    { ...newQuestion(), type: "choice", options: [" A ", "", "B", "A"], answer: "B" },
    newQuestion(),
  ] };
  const saved = readForm(writeForm(form).replaceAll("\n", "\r\n"));
  assert.deepEqual(saved, form);
  assert.deepEqual(choices(saved.questions[1]), ["A", "B"]);
});

test("ordinary Markdown, partial examples and unsupported forms fall back without losing data", () => {
  const valid = writeForm({ version: 1, questions: [newQuestion()] });
  for (const source of ["notes", `Example:\n${valid}`, `${valid}\nnotes`, "```canvas-form\ninvalid\n```",
    valid.replace('"version": 1', '"version": 2'), valid.replace('"answer": ""', '"answer": 0'),
    valid.replace('"answer": ""', '"answer": "", "other": true')]) {
    assert.equal(readForm(source), null);
  }
});
