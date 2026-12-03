import type { HermesLiveTurn } from "./hermesLiveEvents";

export interface HermesActivity {
  enabled: boolean;
  running: boolean;
  startedAt: number | null;
  lastEventAt: number | null;
  turn: HermesLiveTurn | null;
  error: string;
  notice?: string;
}

export function hermesActivityStatus(activity: HermesActivity): { label: string; tone: string } {
  if (!activity.enabled) return { label: "Not selected", tone: "idle" };
  if (activity.error || activity.turn?.error || activity.turn?.outcome === "error" || activity.turn?.outcome === "lost") {
    return { label: "Needs attention", tone: "error" };
  }
  if (activity.running && activity.turn?.status === "Reconnecting to Hermes…") return { label: "Reconnecting", tone: "warning" };
  if (activity.turn?.approvals.length) return { label: "Needs approval", tone: "warning" };
  const agents = activity.turn?.subagents.filter((agent) => agent.status === "running" || agent.status === "queued").length ?? 0;
  if (agents) return { label: `${agents} subagent${agents === 1 ? "" : "s"} active`, tone: "working" };
  if (activity.turn?.done) {
    return activity.turn.outcome === "interrupted"
      ? { label: "Stopped", tone: "idle" }
      : { label: "Complete", tone: "complete" };
  }
  if (!activity.running) return { label: "No active turn", tone: "idle" };
  const activeTools = activity.turn?.tools.filter((tool) => tool.status === "running") ?? [];
  if (activeTools.length === 1) return { label: activeTools[0].name, tone: "working" };
  if (activeTools.length > 1) return { label: `${activeTools.length} tools running`, tone: "working" };
  return { label: "Waiting for Hermes", tone: "working" };
}
