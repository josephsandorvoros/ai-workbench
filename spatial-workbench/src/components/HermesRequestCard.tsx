import { useState } from "react";
import { hermesLive } from "../api/hermesLiveClient";
import type { HermesLiveInput } from "../agent/hermesLiveEvents";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> =>
    item !== null && typeof item === "object" && !Array.isArray(item)) : [];
}

export function HermesRequestCard({ chatId, request, onAnswered }: {
  chatId: string; request: HermesLiveInput; onAnswered: (id: string, decision?: string) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { method, params } = request;
  const questions = records(params.questions);
  const options = records(params.options);
  const credential = method !== "clarify" && method !== "setup_choose" && method !== "approval";
  const approvalChoices = Array.isArray(params.choices) && params.choices.length
    ? params.choices.filter((choice): choice is string => typeof choice === "string")
    : ["once", "deny"];
  const title = method === "approval" ? `Approval needed · ${text(params.tool_name) || "Hermes"}`
    : method === "clarify" ? "Hermes needs your input"
    : method === "setup_choose" ? text(params.question) || "Choose an option"
      : method === "sudo" || method === "display.install.sudo" ? "Approve elevated access"
        : method === "vault.save_login" ? "Save a login"
          : method === "vault.code" ? "Enter a verification code"
            : method === "vault.unlock_prompt" ? `Unlock ${text(params.display_name) || "password vault"}`
              : text(params.prompt) || `Provide ${text(params.env_var) || "a credential"}`;

  function toggle(field: string, value: string) {
    setSelected(current => ({ ...current, [field]: (current[field] || []).includes(value)
      ? current[field].filter(item => item !== value) : [...(current[field] || []), value] }));
  }

  async function answer(skip: boolean) {
    let result: Record<string, unknown>;
    if (method === "clarify") {
      result = { answers: skip ? null : Object.fromEntries(questions.map(question => {
        const qid = text(question.qid);
        const value = [selected[qid]?.join(", "), values[qid]].filter(Boolean).join("; ");
        return [qid, value || null];
      })) };
    } else if (method === "setup_choose") {
      result = { picked: skip ? null : params.multi_select ? selected.setup || [] : values.setup || null,
        said: skip ? null : values.said || null };
    } else {
      result = { value: skip ? "" : method === "vault.save_login"
        ? JSON.stringify({ identifier: values.identifier || "", password: values.value || "" })
        : values.value || "" };
    }
    await submit(result);
  }

  async function submit(result: Record<string, unknown>) {
    setBusy(true);
    setError("");
    try {
      await hermesLive.answer(chatId, request.id, result);
      const decision = result.choice === "once" ? "Allowed once" : result.choice === "session" ? "Allowed for this session"
        : result.choice === "always" ? "Always allowed" : "Denied";
      onAnswered(request.id, method === "approval" ? `${text(params.tool_name) || "Hermes"} · ${decision}` : undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setValues({});
      setSelected({});
      setBusy(false);
    }
  }

  function input(name: string, label: string, secret = false, choices: string[] = []) {
    const list = `${request.id}-${name}`;
    return <label key={name}>{label}
      <input className="input-field" type={secret ? "password" : "text"} autoComplete={secret ? "off" : undefined}
        maxLength={secret ? 16384 : 8000} value={values[name] || ""}
        list={choices.length ? list : undefined}
        onChange={event => setValues(current => ({ ...current, [name]: event.target.value }))} />
      {choices.length > 0 && <datalist id={list}>{choices.map(choice => <option key={choice} value={choice} />)}</datalist>}
    </label>;
  }

  return <form className="hermes-request-card" data-method={method} aria-label={title} onSubmit={event => {
    event.preventDefault();
    if (method !== "approval") void answer(false);
  }}>
    <strong>{title}</strong>
    {text(params.description) && <p>{text(params.description)}</p>}
    {text(params.command) && <pre>{text(params.command)}</pre>}
    {text(params.site) && <p>{text(params.site)}</p>}
    {text(params.hint) && <p>{text(params.hint)}</p>}
    <fieldset disabled={busy}>
      {method === "clarify" && questions.map(question => {
        const qid = text(question.qid);
        const choices = Array.isArray(question.choices) ? question.choices.filter((choice): choice is string => typeof choice === "string") : [];
        return <div key={qid}>
          {question.multi_select === true && choices.map(choice => <label className="hermes-request-option" key={choice}>
            <input type="checkbox" checked={(selected[qid] || []).includes(choice)} onChange={() => toggle(qid, choice)} />{choice}
          </label>)}
          {input(qid, text(question.question), false, question.multi_select ? [] : choices)}
        </div>;
      })}
      {method === "setup_choose" && <>
        {options.map(option => <label className="hermes-request-option" key={text(option.id)}>
          <input type={params.multi_select ? "checkbox" : "radio"} name={`setup-${request.id}`}
            checked={params.multi_select ? (selected.setup || []).includes(text(option.id)) : values.setup === option.id}
            onChange={() => params.multi_select ? toggle("setup", text(option.id))
              : setValues(current => ({ ...current, setup: text(option.id) }))} />
          {text(option.label)}{text(option.detail) ? ` - ${text(option.detail)}` : ""}
        </label>)}
        {input("said", "Or describe what you want")}
      </>}
      {credential && <>
        {method === "vault.save_login" && input("identifier", "Username")}
        {input("value", method === "vault.code" ? "Verification code" : "Secret value", true)}
        <p className="muted small">Sent directly to Hermes. Not added to chat history. Hermes may store credentials you explicitly provide for setup or a vault.</p>
      </>}
      <div className="provider-actions">
        {method === "approval" ? approvalChoices.filter(choice => ["once", "session", "always", "deny"].includes(choice)).map(choice =>
          <button className={`btn ${choice === "once" ? "primary" : "secondary"} small`} key={choice} type="button" onClick={() => void submit({ choice })}>
            {choice === "once" ? "Allow once" : choice === "session" ? "Allow for this session"
              : choice === "always" ? "Always allow" : "Deny"}
          </button>) : <>
          <button className="btn primary small" type="submit">{busy ? "Sending..." : "Continue"}</button>
          <button className="btn secondary small" type="button" onClick={() => void answer(true)}>Skip</button>
        </>}
      </div>
    </fieldset>
    {error && <p role="alert">{error}</p>}
  </form>;
}
