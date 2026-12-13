import { useState } from "react";
import { choices, newQuestion, writeForm, type CanvasForm, type Question } from "./canvasForm";

export function FormCanvas({ form, disabled, onChange }: {
  form: CanvasForm;
  disabled: boolean;
  onChange: (content: string) => void;
}) {
  const { questions } = form;
  const [editing, setEditing] = useState(() => questions.some((q) => !q.prompt.trim()));
  const answered = questions.filter((q) => q.answer.trim() && (q.type === "text" || choices(q).includes(q.answer))).length;

  function update(index: number, patch: Partial<Question>) {
    onChange(writeForm({ ...form, questions: questions.map((q, i) => i === index ? { ...q, ...patch } : q) }));
  }

  return <div className="document-preview" role="region" aria-label="Canvas form">
    <div className="document-actions">
      <div className="document-view-toggle" role="group" aria-label="Form mode">
        <button type="button" aria-pressed={editing} onClick={() => setEditing(true)}>Edit questions</button>
        <button type="button" aria-pressed={!editing} onClick={() => setEditing(false)}>Answer</button>
      </div>
      <span className="document-meta" role="status">{answered} of {questions.length} answered</span>
    </div>
    <p className="document-meta">Save keeps questions and answers together in Canvas history. Avoid secrets: chat can use this document as context.</p>
    {questions.map((q, i) => {
      const options = choices(q);
      const outdated = q.answer && !options.includes(q.answer);
      return <fieldset className="document-project-filter" key={i} disabled={disabled}
        style={{ minWidth: 0, border: "1px solid var(--color-border)", padding: 14, margin: "0 0 16px" }}>
        <legend>Question {i + 1}</legend>
        {editing ? <>
          <label>Question {i + 1} wording
            <input value={q.prompt} placeholder="What would you like to ask?" onChange={(e) => update(i, { prompt: e.target.value })} />
          </label>
          <label>Answer type
            <select value={q.type} onChange={(e) => update(i, { type: e.target.value as Question["type"] })}>
              <option value="text">Text</option><option value="yes-no">Yes or no</option><option value="choice">Single choice</option>
            </select>
          </label>
          {q.type === "choice" && <label>Choices (one per line)
            <textarea rows={4} style={{ width: "100%", padding: 8, border: "1px solid var(--color-border)" }}
              value={q.options.join("\n")} onChange={(e) => update(i, { options: e.target.value.split("\n") })} />
          </label>}
          {questions.length > 1 && <button className="document-refresh" type="button" aria-label={`Remove question ${i + 1}`} onClick={() => {
            if (q.answer && !window.confirm("Remove this question and its answer?")) return;
            onChange(writeForm({ ...form, questions: questions.filter((_, index) => index !== i) }));
          }}>Remove question</button>}
        </> : <label style={{ overflowWrap: "anywhere" }}>{q.prompt.trim() || `Question ${i + 1}`}
          {q.type === "text" ? <textarea rows={3} style={{ width: "100%", padding: 8, border: "1px solid var(--color-border)" }}
            value={q.answer} onChange={(e) => update(i, { answer: e.target.value })} /> :
            <select value={q.answer} onChange={(e) => update(i, { answer: e.target.value })}>
              <option value="">{options.length ? "Choose an answer" : "Edit questions to add choices"}</option>
              {outdated && <option disabled value={q.answer}>Previous answer: {q.answer} (choose again)</option>}
              {options.map((option) => <option key={option} value={option}>{option}</option>)}
            </select>}
        </label>}
      </fieldset>;
    })}
    {editing && <button type="button" className="btn secondary" disabled={disabled}
      onClick={() => onChange(writeForm({ ...form, questions: [...questions, newQuestion()] }))}>+ Add question</button>}
  </div>;
}
