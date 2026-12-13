import type { AgentSession } from "../agent/agentData.ts";
import { filterDuplicateAgentSessions, type SavedChatSession } from "../agent/chatSessions.ts";

interface Attempt {
  attempt: number;
  status: string;
  started_at?: number;
  finished_at?: number | null;
  usage_available?: number;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cost?: number | null;
}

interface Job {
  id: string;
  title: string;
  stage: string;
  updated_at: number;
  execution_runtime?: string;
  archived: number;
  subtasks: { idx: number; title: string; attempts?: Attempt[] }[];
  events?: { ts: number; kind: string; message: string }[];
}

export interface Activity {
  source: "Job" | "Worker" | "Event" | "Hermes" | "OpenCode" | "Workbench" | "Tool";
  time: number;
  title: string;
  detail: string;
  status: string;
  input?: number;
  output?: number;
  cost?: number;
}

function timestamp(value?: number | null) {
  return value && Number.isFinite(value) ? value * (value < 1e12 ? 1000 : 1) : 0;
}

function metric(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function jobActivity(job: Job): Activity[] {
  const detail = [job.id, job.execution_runtime, job.archived && "archived"].filter(Boolean).join(" · ");
  const rows: Activity[] = [
    { source: "Job", time: timestamp(job.updated_at), title: job.title, detail, status: job.stage },
  ];
  for (const event of job.events ?? []) {
    rows.push({ source: "Event", time: timestamp(event.ts), title: job.title,
      detail: `${detail} · ${event.message}`, status: event.kind });
  }
  for (const task of job.subtasks) {
    for (const attempt of task.attempts ?? []) {
      // Running workers have zero-filled counters before the runtime reports usage.
      const reported = attempt.finished_at && attempt.usage_available === 1 && job.execution_runtime !== "herdr";
      rows.push({
        source: "Worker", time: timestamp(attempt.finished_at ?? attempt.started_at),
        title: job.title, status: attempt.status,
        detail: `${detail} · ${task.idx + 1}. ${task.title} · Attempt ${attempt.attempt}`,
        input: reported ? metric(attempt.input_tokens) : undefined,
        output: reported ? metric(attempt.output_tokens) : undefined,
        cost: reported ? metric(attempt.cost) : undefined,
      });
    }
  }
  return rows;
}

export function sessionActivity(agents: AgentSession[], saved: SavedChatSession[]): Activity[] {
  const rows: Activity[] = filterDuplicateAgentSessions(agents, saved).map(session => ({
    source: session.source === "hermes" ? "Hermes" : "OpenCode",
    time: timestamp(session.last_activity_at ?? session.started_at),
    title: session.title, status: session.archived ? "archived" : "session",
    detail: [session.model, session.message_count != null && `${session.message_count} messages`, session.id]
      .filter(Boolean).join(" · "),
  }));
  for (const chat of saved) {
    rows.push({ source: "Workbench", time: timestamp(chat.updatedAt), title: chat.title,
      status: "saved", detail: `${chat.messages.length} messages · ${chat.id}` });
    for (const message of chat.messages) {
      if (!Array.isArray(message?.toolCalls)) continue;
      for (const tool of message.toolCalls) {
        if (tool?.name) rows.push({ source: "Tool", time: timestamp(message.timestamp),
          title: chat.title, status: tool.status, detail: `${tool.name} · ${chat.id}` });
      }
    }
  }
  return rows;
}

export function report(rows: Activity[], source: string, query: string, since: number) {
  const search = query.trim().toLowerCase();
  const matches = rows.filter(row => (!source || row.source === source) && row.time >= since &&
    `${row.title} ${row.status} ${row.detail} ${row.source}`.toLowerCase().includes(search))
    .sort((a, b) => b.time - a.time);
  const workers = matches.filter(row => row.source === "Worker");
  function sum(key: "input" | "output" | "cost") {
    const values = workers.flatMap(row => row[key] ?? []);
    return { count: values.length, total: values.length ? values.reduce((a, b) => a + b, 0) : null };
  }
  return { matches, attempts: workers.length, input: sum("input"), output: sum("output"), cost: sum("cost") };
}

export const detailLimit = 12;

// JobsBoard's request helper is private. Only the detail route includes worker attempts.
async function jobsRequest<T>(suffix: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`/api/jobs${suffix}`, { signal, cache: "no-store" });
  if (!response.ok) throw new Error(`Jobs request failed (${response.status})`);
  const data = await response.json();
  if (!data?.ok) throw new Error("Jobs unavailable");
  return data;
}

export async function loadJobActivity(signal: AbortSignal) {
  const { jobs } = await jobsRequest<{ jobs: Job[] }>("?archived=1", signal);
  jobs.sort((a, b) => b.updated_at - a.updated_at);
  const recent = jobs.slice(0, detailLimit);
  const rows = jobs.slice(detailLimit).flatMap(jobActivity);
  let failed = 0;
  for (let i = 0; i < recent.length; i += 3) {
    signal.throwIfAborted();
    const batch = await Promise.all(recent.slice(i, i + 3).map(async summary => {
      try {
        const { job } = await jobsRequest<{ job: Job }>(`/${encodeURIComponent(summary.id)}`, signal);
        return jobActivity(job);
      } catch {
        failed++;
        return jobActivity(summary);
      }
    }));
    rows.push(...batch.flat());
  }
  return { rows, failed };
}
