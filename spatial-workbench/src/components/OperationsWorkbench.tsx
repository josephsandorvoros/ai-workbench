import { useEffect, useMemo, useState } from "react";
import { fetchAgentSessions, type AgentSession } from "../agent/agentData";
import { CHAT_SESSIONS_CHANGED_EVENT, loadSavedChatSessions } from "../agent/chatSessions";
import { detailLimit, loadJobActivity, report, sessionActivity, type Activity } from "../lib/operations";
import "./OperationsWorkbench.css";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const sessionLimit = 100;
const pageSize = 100;

export default function OperationsWorkbench() {
  const [saved, setSaved] = useState(loadSavedChatSessions);
  const [agents, setAgents] = useState<AgentSession[]>([]);
  const [jobs, setJobs] = useState<Activity[]>([]);
  const [jobError, setJobError] = useState("");
  const [sessionError, setSessionError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [asOf, setAsOf] = useState(Date.now);
  const [source, setSource] = useState("");
  const [query, setQuery] = useState("");
  const [days, setDays] = useState(0);
  const [limit, setLimit] = useState(pageSize);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const updateSaved = () => setSaved(loadSavedChatSessions());
    updateSaved();
    window.addEventListener(CHAT_SESSIONS_CHANGED_EVENT, updateSaved);
    setLoading(true);
    const loadJobs = loadJobActivity(signal).then(({ rows, failed }) => {
      if (controller.signal.aborted) return;
      setJobs(rows);
      setJobError(failed ? `Missing details for ${failed} jobs. Usage is incomplete.` : "");
    }).catch(() => {
      if (!controller.signal.aborted) setJobError("Jobs unavailable. Any previous job data is stale.");
    });
    const loadSessions = fetchAgentSessions(sessionLimit).then(result => {
      if (!result.ok || !Array.isArray(result.sessions)) throw new Error();
      if (signal.aborted) return;
      setAgents(result.sessions);
      setSessionError("");
    }).catch(() => {
      if (!signal.aborted) setSessionError("Agent sessions unavailable. Any previous sessions are stale.");
    });
    function finish() {
      if (!controller.signal.aborted) {
        setLoading(false);
        setAsOf(Date.now());
      }
    }
    const timeout = window.setTimeout(() => {
      setSessionError("Refresh timed out. Results may be incomplete or stale.");
      finish();
      controller.abort();
    }, 20000);
    void Promise.all([loadJobs, loadSessions]).then(() => {
      window.clearTimeout(timeout);
      finish();
    });
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
      window.removeEventListener(CHAT_SESSIONS_CHANGED_EVENT, updateSaved);
    };
  }, [refresh]);

  const rows = useMemo(() => jobs.concat(sessionActivity(agents, saved)), [jobs, agents, saved]);
  const { matches, attempts, input, output, cost } = useMemo(() =>
    report(rows, source, query, days ? asOf - days * 86400000 : 0), [rows, source, query, days, asOf]);

  return <section className="ops-workbench" aria-label="Operations">
    <div className="ops-toolbar">
      <h2>Usage &amp; cost</h2>
      <span role="status">{loading ? "Refreshing…" : `Last check ${new Date(asOf).toLocaleTimeString()}`}</span>
      <button disabled={loading} onClick={() => setRefresh(n => n + 1)}>Refresh</button>
    </div>
    {(jobError || sessionError) && <p role="alert">{jobError} {sessionError} Refresh to retry.</p>}
    <div className="ops-toolbar" onChange={() => setLimit(pageSize)}>
      <input type="search" aria-label="Search activity" placeholder="Search title, status, model or ID"
        value={query} onChange={e => setQuery(e.target.value)} />
      <select aria-label="Activity source" value={source} onChange={e => setSource(e.target.value)}>
        <option value="">All sources</option>
        {["Job", "Event", "Worker", "Workbench", "Tool", "Hermes", "OpenCode"].map(name =>
          <option key={name}>{name}</option>)}
      </select>
      <select aria-label="Time range" value={days} onChange={e => setDays(Number(e.target.value))}>
        <option value="0">All loaded dates</option>
        <option value="1">Last 24 hours</option>
        <option value="7">Last 7 days</option>
        <option value="30">Last 30 days</option>
      </select>
      <button onClick={() => { setSource(""); setQuery(""); setDays(0); setLimit(pageSize); }}>Reset</button>
    </div>
    <dl className="ops-meter">
      {Object.entries({ "Input tokens": input, "Output tokens": output, "Reported cost": cost }).map(([label, value]) =>
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value.total === null ? "Unavailable" : value === cost ? usd.format(value.total) : value.total.toLocaleString()}</dd>
          <small>{value.count} of {attempts} matching attempts reported</small>
        </div>)}
    </dl>
    <p>Totals cover matching worker attempts only. Job events and attempts come from the {detailLimit} most recently updated jobs, including archived jobs. Sessions don’t report usage.</p>
    <h3>Activity history · {matches.length.toLocaleString()}</h3>
    <p>Job and session snapshots, job events, attempts and saved chat tools. Up to {sessionLimit} agent sessions, excluding linked chats. Times are local.</p>
    {!matches.length && !loading && <p>No matching activity. Reset filters or refresh.</p>}
    <ol>
      {matches.slice(0, limit).map((row, index) => <li key={index}>
        <div><strong>{row.source}</strong><small>{row.time ? new Date(row.time).toLocaleString() : "Time unknown"}</small></div>
        <div>{row.title}<small>{row.detail}</small>
          {row.source === "Worker" && <small>In: {row.input?.toLocaleString() ?? "Unavailable"} · Out: {row.output?.toLocaleString() ?? "Unavailable"} · Cost: {row.cost == null ? "Unavailable" : usd.format(row.cost)}</small>}
        </div>
        <span>{row.status}</span>
      </li>)}
    </ol>
    {matches.length > limit && <button onClick={() => setLimit(limit + pageSize)}>Show more</button>}
  </section>;
}
