import { useEffect, useState } from "react";
import { compatClient } from "../api/compatClient";

const steps = [
  ["agent", "Connect a model", "Choose chat inference, then check skills, tools and speech services."],
  ["guardrails", "Review permissions", "Review policies and approvals before running a task."],
  ["project", "Choose a project", "Open a file. Check the context above the composer before sending a test message."],
  ["jobs", "Configure workers", "Choose a runtime and profile. Validate a small job before assigning larger work."],
  ["terminal", "Check updates", "Review component versions before updating."],
] as const;

const checks = [
  ["Companion", async () => {
    const config = await compatClient.getConfig();
    return config.workspace_root ? "Workspace configured" : "Connected; verify workspace location";
  }],
  ["Monitoring", async () => {
    const stats = await compatClient.getStats();
    return stats.status === "ok" ? "Reporting" : stats.message || stats.status;
  }],
  ["Docker workers", async () => {
    const status = await compatClient.getSandboxStatus();
    return !status.enabled ? "Optional · not enabled" : status.ok && status.reachable ? "Reachable" : status.error || "Not reachable";
  }],
] as const;

export function SetupPanel({ navigate }: { navigate: (tab: typeof steps[number][0]) => void }) {
  const [attempt, setAttempt] = useState(0);
  const [results, setResults] = useState<string[]>([]);
  const [done, setDone] = useState<string[]>(() => {
    try {
      return steps.filter(([id]) => localStorage.getItem(`setup.${id}`) === "done").map(([id]) => id);
    } catch (error) {
      console.warn("Setup progress unavailable", error);
      return [];
    }
  });
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setResults([]);
    checks.forEach(async ([, check], i) => {
      let message;
      try {
        message = await check();
      } catch (reason) {
        message = reason instanceof Error ? reason.message : "Check failed";
      }
      if (active) setResults((previous) => Object.assign([...previous], { [i]: message }));
    });
    return () => { active = false; };
  }, [attempt]);
  return <section className="setup-panel">
    <h2>Set up your Workbench</h2>
    <p>Open each workspace, then mark the step here when finished. {done.length} of {steps.length} complete.</p>
    {error && <p role="alert">{error}</p>}
    {steps.map(([id, label, detail]) => <div className="setup-step" key={id}>
      <input type="checkbox" aria-label={`Completed: ${label}`} checked={done.includes(id)} onChange={(event) => {
        const checked = event.target.checked;
        setDone(checked ? [...done, id] : done.filter((item) => item !== id));
        try {
          localStorage.setItem(`setup.${id}`, checked ? "done" : "");
        } catch {
          setError("Browser storage unavailable. Progress will not persist.");
        }
      }} />
      <button className="btn secondary" onClick={() => navigate(id)}>{label}</button>
      <span>{detail}</span>
    </div>)}
    <h2>Deployment checks</h2>
    <ul aria-live="polite">{checks.map(([name], i) => <li key={name}>{name}: {results[i] ?? "Checking..."}</li>)}</ul>
    <button className="btn secondary" onClick={() => setAttempt(attempt + 1)}>Run checks again</button>
    <p>These checks do not run models or jobs. Before deployment, confirm private access, test a backup restore and verify a chat and worker result. See Help → Deployment reference.</p>
  </section>;
}
