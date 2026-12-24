/**
 * Pure reducer for events from a live Hermes session (companion /api/hermes/chat/events).
 * Mirrors what the Hermes desktop app renders: streamed text, reasoning, tool rows,
 * approvals, usage and the turn outcome.
 */

export interface HermesLiveEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
}

export interface HermesLiveTool {
  id: string;
  name: string;
  args: string;
  status: "running" | "done" | "error";
  output?: string;
  writes?: ToolWrite[];
}

export interface ToolWrite {
  path: string;
  action: "Edited" | "Created" | "Deleted" | "Wrote";
  added?: number;
  removed?: number;
}

function reportedWrites(name: string, result: Record<string, unknown>): ToolWrite[] {
  if (result.no_change || !["patch", "write_file", "edit_file", "edit_code_file", "write_code_file"].includes(name)) return [];
  const writes = new Map<string, ToolWrite>();
  function add(paths: unknown, action: ToolWrite["action"]) {
    if (!Array.isArray(paths)) return;
    for (const path of paths) {
      if (typeof path === "string" && path) writes.set(path, { path, action });
    }
  }
  const action = name.startsWith("write") ? "Wrote" : "Edited";
  add(result.files_modified, action);
  add(result.files_created, "Created");
  add(result.files_deleted, "Deleted");
  if (!writes.size && (result.success === true || typeof result.bytes_written === "number")) {
    add([result.resolved_path || result.path], action);
  }
  const files = [...writes.values()];
  // Only count complete unified hunks for a single file, never the repo-wide diff.
  if (files.length === 1 && typeof result.diff === "string") {
    let added = 0, removed = 0, before = 0, after = 0;
    for (const line of result.diff.split("\n")) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        if (before || after) return files;
        before = Number(hunk[1] ?? 1);
        after = Number(hunk[2] ?? 1);
      } else if (before || after) {
        if (line.startsWith("+")) { added++; after--; }
        else if (line.startsWith("-")) { removed++; before--; }
        else if (line.startsWith(" ")) { before--; after--; }
        else if (!line.startsWith("\\")) return files;
      }
    }
    if (!before && !after && (added || removed)) Object.assign(files[0], { added, removed });
  }
  return files;
}

export function projectWritePath(path: string, workspaceRoot?: string): string | undefined {
  const root = workspaceRoot?.replace(/\/+$/, "");
  const relative = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path.replace(/^\.\//, "");
  const parts = relative.split("/");
  return parts[0] === "projects" && parts.length >= 3 && !parts.some(part => !part || part === "." || part === ".." || part === ".git")
    ? relative : undefined;
}

export interface HermesLiveApproval {
  id: string;
  command: string;
  description: string;
  toolName: string;
  choices: string[];
}

export interface HermesLiveInput {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

export interface HermesLiveUsage {
  inputTokens: number;
  contextUsed: number;
  contextMax: number;
  contextPercent: number;
  estimated: boolean;
}

export interface HermesLiveSubagent {
  id: string;
  goal: string;
  model: string;
  status: "queued" | "running" | "completed" | "failed" | "interrupted" | "finished";
  activity: string;
  toolName: string;
  summary: string;
  toolCount: number | null;
  durationSeconds: number | null;
}

export interface HermesLiveTurn {
  text: string;
  model: string;
  reasoning: string;
  status: string;
  tools: HermesLiveTool[];
  approvals: HermesLiveApproval[];
  inputs: HermesLiveInput[];
  warnings: string[];
  subagents: HermesLiveSubagent[];
  usage: HermesLiveUsage | null;
  done: boolean;
  outcome: "complete" | "error" | "interrupted" | "lost" | null;
  error: string;
}

export function emptyHermesTurn(): HermesLiveTurn {
  return { text: "", model: "", reasoning: "", status: "", tools: [], approvals: [], inputs: [], warnings: [], subagents: [], usage: null, done: false, outcome: null, error: "" };
}

const MAX_TOOL_OUTPUT = 2000;

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function stringify(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function clip(text: string): string {
  return text.length > MAX_TOOL_OUTPUT ? `${text.slice(0, MAX_TOOL_OUTPUT)}\n… (truncated)` : text;
}

function subagentStatus(eventType: string, value: unknown): HermesLiveSubagent["status"] {
  if (value === "completed") return "completed";
  if (value === "failed" || value === "error" || value === "timeout") return "failed";
  if (value === "interrupted" || value === "cancelled" || value === "canceled") return "interrupted";
  if (eventType === "subagent.complete") return "finished";
  return value === "queued" || eventType === "subagent.spawn_requested" ? "queued" : "running";
}

function updateSubagent(turn: HermesLiveTurn, eventType: string, payload: Record<string, unknown>): HermesLiveTurn {
  const goal = str(payload.goal).trim();
  const index = typeof payload.task_index === "number" && Number.isInteger(payload.task_index) ? payload.task_index : null;
  const id = str(payload.subagent_id) || (goal && index !== null
    ? `legacy:${str(payload.parent_id)}:${str(payload.delegation_id)}:${index}:${goal}`
    : "");
  if (!id) return turn;
  const previous = turn.subagents.find((agent) => agent.id === id);
  if (previous && !["queued", "running"].includes(previous.status) && eventType !== "subagent.complete") return turn;
  const status = previous && !["queued", "running"].includes(previous.status)
    ? previous.status : subagentStatus(eventType, payload.status);
  const agent: HermesLiveSubagent = {
    id,
    goal: goal || previous?.goal || "Subagent",
    model: str(payload.model) || previous?.model || "",
    status,
    toolName: eventType === "subagent.tool" ? str(payload.tool_name) || previous?.toolName || "" : previous?.toolName || "",
    activity: eventType === "subagent.tool"
      ? str(payload.tool_name) || previous?.activity || ""
      : eventType === "subagent.progress"
        ? clip(str(payload.text)) || previous?.activity || ""
        : previous?.activity || "",
    summary: clip(str(payload.summary) || (eventType === "subagent.complete" ? str(payload.text) : "")) || previous?.summary || "",
    toolCount: typeof payload.tool_count === "number" && Number.isFinite(payload.tool_count) ? payload.tool_count : previous?.toolCount ?? null,
    durationSeconds: typeof payload.duration_seconds === "number" && Number.isFinite(payload.duration_seconds) ? payload.duration_seconds : previous?.durationSeconds ?? null,
  };
  return { ...turn, subagents: previous ? turn.subagents.map((item) => item.id === id ? agent : item) : [...turn.subagents, agent] };
}

export function parseHermesUsage(raw: unknown): HermesLiveUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const usage = raw as Record<string, unknown>;
  return {
    inputTokens: num(usage.prompt) || num(usage.input),
    contextUsed: num(usage.context_used),
    contextMax: num(usage.context_max),
    contextPercent: num(usage.context_percent),
    estimated: usage.context_estimated === true,
  };
}

/** Apply one event; returns a new turn object (never mutates the input). */
export function applyHermesEvent(turn: HermesLiveTurn, event: HermesLiveEvent): HermesLiveTurn {
  const p = event.payload || {};
  switch (event.type) {
    case "message.start":
      return { ...emptyHermesTurn(), model: turn.model, subagents: turn.subagents };
    case "message.delta":
      return { ...turn, text: turn.text + str(p.text), status: "" };
    case "message.interim": {
      if (p.already_streamed === true || !str(p.text)) return turn;
      return { ...turn, text: `${turn.text}${turn.text ? "\n\n" : ""}${str(p.text)}\n\n` };
    }
    case "reasoning.delta":
      return { ...turn, reasoning: turn.reasoning + str(p.text) };
    // Hermes' thinking callback carries the spinner/kawaii status line, not model reasoning.
    case "thinking.delta":
      return str(p.text).trim() ? { ...turn, status: str(p.text).trim() } : turn;
    case "reasoning.available":
      return turn.reasoning || str(p.text).trim() === turn.text.trim() ? turn : { ...turn, reasoning: str(p.text) };
    case "status.update":
      return { ...turn, status: str(p.text) };
    case "tool.generating":
      return { ...turn, status: `Preparing ${str(p.name) || "tool"}…` };
    case "tool.start": {
      const id = str(p.tool_id);
      if (!id || turn.tools.some((tool) => tool.id === id)) return turn;
      const args = p.args && typeof p.args === "object" ? stringify(p.args) : str(p.args_text) || str(p.preview);
      return { ...turn, tools: [...turn.tools, { id, name: str(p.name) || "tool", args, status: "running" }] };
    }
    case "tool.complete": {
      const id = str(p.tool_id);
      const result = p.result && typeof p.result === "object" ? p.result as Record<string, unknown> : {};
      const failed = result.success === false || Boolean(str(result.error))
        || (typeof result.exit_code === "number" && result.exit_code !== 0);
      const output = clip(str(p.summary) || str(result.error) || str(p.result_text) || stringify(p.result));
      const status: HermesLiveTool["status"] = failed ? "error" : "done";
      const previous = turn.tools.find(tool => tool.id === id);
      const name = previous?.name || str(p.name) || "tool";
      const writes = failed ? [] : reportedWrites(name, result);
      const completed = { id, name, args: previous?.args || stringify(p.args), status, output,
        ...(writes.length ? { writes } : {}) };
      const tools = previous ? turn.tools.map(tool => tool.id === id ? completed : tool) : [...turn.tools, completed];
      return { ...turn, tools };
    }
    case "approval.request": {
      const id = str(p.id);
      if (!id || turn.approvals.some((approval) => approval.id === id)) return turn;
      const choices = Array.isArray(p.choices) ? p.choices.filter((choice): choice is string => typeof choice === "string") : [];
      return {
        ...turn,
        approvals: [...turn.approvals, {
          id,
          command: str(p.command),
          description: str(p.description),
          toolName: str(p.tool_name) || "terminal",
          choices,
        }],
      };
    }
    case "input.request":
      return !str(p.id) || turn.inputs.some((input) => input.id === p.id) ? turn
        : { ...turn, inputs: [...turn.inputs, { id: str(p.id), method: str(p.method), params: p }] };
    case "client.unsupported": {
      const message = str(p.message);
      return !message || turn.warnings.includes(message) ? turn : { ...turn, warnings: [...turn.warnings, message] };
    }
    case "request.cancel":
      return { ...turn, approvals: turn.approvals.filter((approval) => approval.id !== str(p.id)),
        inputs: turn.inputs.filter((input) => input.id !== str(p.id)) };
    case "session.usage":
      return { ...turn, usage: parseHermesUsage(p.usage) ?? turn.usage };
    case "session.info":
      return { ...turn, model: str(p.model) || turn.model };
    case "subagent.spawn_requested":
    case "subagent.start":
    case "subagent.progress":
    case "subagent.thinking":
    case "subagent.tool":
    case "subagent.complete":
      return updateSubagent(turn, event.type, p);
    case "message.complete": {
      const status = str(p.status);
      const outcome = status === "error" ? "error"
        : status === "interrupted" || status === "cancelled" || p.outcome === "interrupted" ? "interrupted" : "complete";
      const finalText = typeof p.text === "string" ? p.text : "";
      return {
        ...turn,
        text: turn.text || finalText,
        reasoning: turn.reasoning || str(p.reasoning),
        usage: parseHermesUsage(p.usage) ?? turn.usage,
        status: "",
        approvals: [],
        inputs: [],
        done: true,
        outcome,
        error: outcome === "error" ? str(p.error) || str(p.failure_reason) || "Hermes reported an error" : "",
      };
    }
    case "error":
      return { ...turn, error: str(p.message) };
    case "connection.closed":
      return { ...turn, inputs: [], approvals: [], done: true, outcome: turn.outcome ?? "lost",
        error: turn.error || (turn.done ? "" : "Lost connection to Hermes.") };
    default:
      return turn;
  }
}
