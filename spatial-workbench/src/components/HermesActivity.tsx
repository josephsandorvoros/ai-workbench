import { useEffect, useState } from "react";
import { hermesActivityStatus, type HermesActivity as Activity } from "../agent/hermesActivity";

function elapsed(since: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function HermesActivity({ activity }: { activity: Activity }) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  const backgroundWorking = !activity.error && (activity.turn?.subagents.some((agent) => agent.status === "queued" || agent.status === "running") ?? false);
  useEffect(() => {
    if ((!activity.running || activity.turn?.done) && !backgroundWorking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activity.running, activity.turn?.done, backgroundWorking]);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);
  const status = hermesActivityStatus(activity);
  const tools = activity.turn?.tools.slice(-5).reverse() ?? [];
  const subagents = activity.turn?.subagents ?? [];
  const usage = activity.turn?.usage;
  const percent = usage && usage.contextMax > 0 ? Math.max(0, Math.min(100, usage.contextPercent)) : null;
  const working = activity.running && !activity.turn?.done;
  return (
    <div className={`hermes-activity hermes-activity-${status.tone}`}>
      <button className="hermes-activity-trigger" type="button" aria-label={`Hermes activity: ${status.label}`} aria-expanded={open} aria-controls="hermes-activity-panel" onClick={() => setOpen(!open)}>
        <span className="hermes-activity-orbit" aria-hidden="true"><span /></span>
        <span className="hermes-activity-label"><strong>Hermes</strong><small>{status.label}</small></span>
      </button>
      {open && (
        <section className="hermes-activity-panel" id="hermes-activity-panel" aria-label="Hermes activity">
          <div className="hermes-activity-heading">
            <div><span className="hermes-activity-eyebrow">CURRENT CHAT</span><h2>Hermes activity</h2></div>
            <button type="button" className="hermes-activity-close" aria-label="Close Hermes activity" onClick={() => setOpen(false)}>×</button>
          </div>
          <div className="hermes-activity-now">
            <span className="hermes-activity-dot" aria-hidden="true" />
            <div><strong>{status.label}</strong><small>{working && activity.startedAt ? `Turn running ${elapsed(activity.startedAt, now)}` : activity.enabled ? "Current conversation" : "Select Hermes Gateway to see live activity"}</small></div>
          </div>
          {(working || backgroundWorking) && <p className="hermes-activity-timing">{activity.lastEventAt ? `Last event ${elapsed(activity.lastEventAt, now)} ago` : "Waiting for the first event"}</p>}
          {(activity.error || activity.turn?.error) && <p className="hermes-activity-error">{activity.error || activity.turn?.error}</p>}
          {activity.notice && <p className="hermes-activity-footnote">{activity.notice}</p>}
          {percent !== null && <div className="hermes-activity-context"><span>Context <strong>{usage?.estimated ? "~" : ""}{Math.round(percent)}%</strong></span><div><i style={{ width: `${percent}%` }} /></div></div>}
          <div className="hermes-activity-agents">
            <span className="hermes-activity-eyebrow">SUBAGENTS</span>
            {subagents.length ? <ul>{subagents.map((agent) => {
              const active = agent.status === "queued" || agent.status === "running";
              const label = activity.error && active ? `Last seen ${agent.status}` : agent.status === "finished" ? "Finished (outcome unknown)" : agent.status;
              return <li key={agent.id}>
                <div className="hermes-agent-heading"><strong>{agent.goal}</strong><small className={`hermes-agent-${agent.status}`}>{label}</small></div>
                {agent.model && <p>Model: {agent.model}</p>}
                {agent.activity && <p>Latest: {agent.activity}</p>}
                {agent.toolCount !== null && <p>{agent.toolCount} tool call{agent.toolCount === 1 ? "" : "s"}</p>}
                {agent.durationSeconds !== null && <p>Duration: {Math.round(agent.durationSeconds)}s</p>}
                {agent.summary && <p className="hermes-agent-summary">{agent.summary}</p>}
              </li>;
            })}</ul> : <p>No subagent activity received for this chat.</p>}
          </div>
          <div className="hermes-activity-recent">
            <span className="hermes-activity-eyebrow">RECENT TOOLS</span>
            {tools.length ? <ul>{tools.map((tool) => <li key={tool.id}><span>{tool.name}</span><small className={`hermes-tool-${tool.status}`}>{tool.status}</small></li>)}</ul> : <p>No tool calls in this turn.</p>}
          </div>
          <p className="hermes-activity-footnote">Shows events received by this chat, not the model’s internal progress.</p>
        </section>
      )}
    </div>
  );
}
