import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { detectRuntimeMode, getCapabilityView } from "./api/capabilityRegistry";
import { compatClient, type AppConfig, type CanvasDocument, type CapabilityState, type NodeStats, type StatsSourceResponse } from "./api/compatClient";
import { ProjectWorkspace } from "./components/ProjectWorkspace";
import { useProjectGit } from "./components/useProjectGit";
import { GitCredentialsDialog } from "./components/GitCredentialsDialog";
import { SourceControlWorkbench } from "./components/SourceControlWorkbench";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { WikiWorkbench } from "./components/WikiWorkbench";
import { AgentWorkbench } from "./components/AgentWorkbench";
import { SessionsWorkbench } from "./components/SessionsWorkbench";
import { AgentChat } from "./components/AgentChat";
import { HermesActivity } from "./components/HermesActivity";
import type { HermesActivity as HermesActivityState } from "./agent/hermesActivity";
import { DocumentCanvas } from "./components/DocumentCanvas";
import type { ActiveCanvasContext } from "./agent/activeCanvasContext";
import { CANVAS_ITEM_CREATED_EVENT } from "./agent/chatSessions";
import { CanvasCreationTracker } from "./agent/canvasCreationTracker";
import { useMobileChat } from "./lib/useMobileChat";
import { GuardrailsWorkbench } from "./components/GuardrailsWorkbench";
import { JobsBoard } from "./components/JobsBoard";
import { FreeModelsMenu } from "./components/FreeModelsMenu";
import { HelpMenu } from "./components/HelpMenu";
import { TerminalWorkbench, countUpdates, loadUpdates } from "./components/TerminalWorkbench";
import OperationsWorkbench from "./components/OperationsWorkbench";
import { SetupPanel } from "./components/SetupPanel";
import type { UpdatesStatus } from "./api/compatClient";
import {
  executeShellCommand,
  getDesktopRuntimeInfo,
  getRuntimeConfig,
  startShellCommandStream,
  startWorkspaceWatch,
  stopWorkspaceWatch,
  subscribeShellCommandOutput,
  subscribeWorkspaceFileEvents,
  type DesktopRuntimeInfo,
  type RuntimeConfig,
  type ShellCommandResult,
  type ShellCommandStreamEvent,
  type WorkspaceFileEvent,
} from "./api/tauriCommands";

// Node stats are cached server-side for 3s (dashboard_server.py stats_ttl_seconds).
// Polling at the same cadence keeps the hero metrics near-live without hammering the SSH fetch.
const STATS_POLL_MS = 3000;

interface CapabilityCardProps {
  label: string;
  state: CapabilityState;
  detail: string;
}

function CapabilityCard({ label, state, detail }: CapabilityCardProps) {
  return (
    <article className="capability-card">
      <div>
        <h3>{label}</h3>
        <p>{detail}</p>
      </div>
      <span className={`status-pill ${state}`}>{state}</span>
    </article>
  );
}

function formatPercent(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "--";
  }
  return `${value.toFixed(1)}%`;
}

function formatTemperature(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "--";
  }
  return `${value.toFixed(1)} C`;
}

function formatCapacity(gbValue: number | undefined) {
  if (typeof gbValue !== "number" || !Number.isFinite(gbValue)) {
    return "--";
  }
  return gbValue >= 1000 ? `${(gbValue / 1024).toFixed(1)} TB` : `${gbValue.toFixed(0)} GB`;
}

function firstTemperature(temperatures: Record<string, number> | undefined) {
  if (!temperatures) {
    return undefined;
  }
  return temperatures.thermal_zone0 ?? Object.values(temperatures)[0];
}

function gpuMemoryPercent(stats: NodeStats | null) {
  const used = stats?.gpu?.memory_used_gb;
  const total = stats?.gpu?.memory_total_gb;
  if (typeof used !== "number" || typeof total !== "number" || total <= 0) {
    return stats?.gpu?.memory_percent ?? undefined;
  }
  return (used / total) * 100;
}

interface MetricPillProps {
  label: string;
  value: string;
  reading?: number | null;
  detail?: string;
}

type WorkspaceTab = "documents" | "sessions" | "project" | "source-control" | "jobs" | "board" | "wiki" | "agent" | "terminal" | "guardrails" | "operations" | "settings";

const SpatialBoard = lazy(() => import("./components/SpatialBoard").then((module) => ({ default: module.SpatialBoard })));

const workspaceTabs: Array<{
  id: WorkspaceTab;
  label: string;
  detail: string;
  icon: string;
}> = [
  {
    id: "settings",
    label: "Settings",
    detail: "Get started, check readiness and configure services.",
    icon: "M4 7h5m4 0h7M4 17h9m4 0h3M9 5h4v4H9zM13 15h4v4h-4z",
  },
  {
    id: "operations",
    label: "Operations",
    detail: "Activity history, usage and costs.",
    icon: "M4 19V9m6 10V4m6 15v-6m4 6H2",
  },
  {
    id: "documents",
    label: "Documents",
    detail: "Write and revisit documents linked to chats and projects.",
    icon: "M6 3h8l4 4v14H6V3Zm8 0v5h5M9 12h6m-6 4h6",
  },
  {
    id: "project",
    label: "Projects",
    detail: "Project explorer and Monaco file view.",
    icon: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z",
  },
  {
    id: "sessions",
    label: "Sessions",
    detail: "Browse and manage saved conversations.",
    icon: "M4 5h16v12H7l-3 3V5Zm4 4h8m-8 4h5",
  },
  {
    id: "source-control",
    label: "Source Control",
    detail: "Review repository changes, commit selected files, and sync with origin.",
    icon: "M6 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm12 12a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM6 3v18m0-12c0 3 12 3 12 3v3",
  },
  {
    id: "jobs",
    label: "Job Board",
    detail: "Review plans, track workers, and inspect completed jobs.",
    icon: "M4 5h16v14H4V5Zm3 3h4v3H7V8Zm6 1h4m-10 5h4v3H7v-3Zm6 1h4",
  },
  {
    id: "board",
    label: "Spatial Board",
    detail: "Excalidraw canvas with local persistence and compact context manifest.",
    icon: "M4 4h16v16H4V4Zm4 4h3v3H8V8Zm5 5h3v3h-3v-3Z",
  },
  {
    id: "wiki",
    label: "Wiki",
    detail: "Wiki browse, edit, save, and search through companion routes.",
    icon: "M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2V5Zm2 0v12m3-9h7m-7 4h7",
  },
  {
    id: "agent",
    label: "Agent Workbench",
    detail: "Agent endpoints, skills, memory, sessions, and tools.",
    icon: "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Zm7 10l.9 2.1L22 16l-2.1.9L19 19l-.9-2.1L16 16l2.1-.9L19 13Z",
  },
  {
    id: "terminal",
    label: "Terminal",
    detail: "Shell on the agent host: Hermes, OpenCode, and in-place updates.",
    icon: "M4 5h16v14H4V5Zm3 4l3 3-3 3m5 0h5",
  },
  {
    id: "guardrails",
    label: "Policy Settings",
    detail: "Execution policy controls, approval queue, and audit log.",
    icon: "M12 3l8 3v6c0 4.5-3.2 7.7-8 9-4.8-1.3-8-4.5-8-9V6l8-3Zm-3 9l2.2 2.2L15.5 10",
  },
];

const WORKSPACE_TAB_STORAGE_KEY = "homelabSpatialWorkbench.activeWorkspaceTab";
const groups: Record<string, WorkspaceTab[]> = {
  Workspace: ["sessions", "documents", "project", "wiki", "board"],
  Development: ["source-control", "terminal"],
  Automation: ["jobs", "agent"],
  System: ["operations", "settings", "guardrails"],
};

function tool(id: WorkspaceTab) {
  return workspaceTabs.find((tab) => tab.id === id)!;
}

function readTools(key: string): WorkspaceTab[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(saved)) return saved.filter(isWorkspaceTab);
    throw new Error("Invalid tool list");
  } catch (error) {
    console.warn("Cannot read workspace shortcuts", error);
    return [];
  }
}

function WorkspaceCommands({ current, navigate }: { current: WorkspaceTab | null; navigate: (tab: WorkspaceTab | null) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [pins, setPins] = useState(() => readTools("workbench.pins"));
  const [recent, setRecent] = useState(() => readTools("workbench.recent"));
  const [error, setError] = useState("");
  useEffect(() => {
    if (current) setRecent((items) => [current, ...items.filter((id) => id !== current)].slice(0, 5));
  }, [current]);
  useEffect(() => {
    try {
      localStorage.setItem("workbench.pins", JSON.stringify(pins));
      localStorage.setItem("workbench.recent", JSON.stringify(recent));
      setError("");
    } catch {
      setError("Shortcuts are only available until reload. Browser storage is unavailable.");
    }
  }, [pins, recent]);
  function open() {
    setQuery("");
    setIndex(0);
    dialog.current?.showModal();
    input.current?.focus();
  }
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if ((!e.ctrlKey && !e.metaKey) || e.key.toLowerCase() !== "k" || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      open();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  const commands = [
    ...new Set([...pins, ...recent, ...Object.values(groups).flat()]),
  ].map(tool).filter((tab) => `${tab.label} ${tab.detail}`.toLowerCase().includes(query.trim().toLowerCase()));
  function choose(tab: WorkspaceTab | null) {
    dialog.current?.close();
    navigate(tab);
  }
  const chat = "chat".includes(query.trim().toLowerCase());
  const count = commands.length + Number(chat);
  const selected = Math.min(index, count - 1);
  useEffect(() => {
    dialog.current?.querySelector(".highlight")?.scrollIntoView({ block: "nearest" });
  }, [selected, query]);
  return <>
    <button className="canvas-trigger" type="button" aria-label="Commands" onClick={open}>Commands <kbd>Ctrl K</kbd></button>
    <dialog ref={dialog} className="command-dialog" aria-label="Workspace commands">
      <div className="command-line">
        <input ref={input} aria-label="Search commands" placeholder="Find a workspace or action" value={query}
          onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
          onKeyDown={(e) => {
            if (!count) return;
            if (e.key === "Enter") choose(commands[selected]?.id ?? null);
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setIndex((selected + (e.key === "ArrowDown" ? 1 : -1) + count) % count);
            }
          }} />
        <button type="button" className="btn secondary" onClick={() => dialog.current?.close()}>Close</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!count && <p>No matching commands.</p>}
      {commands.map(({ id, label, detail }, i) => <div key={id} className={`command-line ${selected === i ? "highlight" : ""}`}>
        <button type="button" title={detail} onClick={() => choose(id)}>{label}
          <small>{pins.includes(id) ? "Pinned" : recent.includes(id) ? "Recent" : ""}</small>
        </button>
        <button type="button" aria-label={`${pins.includes(id) ? "Unpin" : "Pin"} ${label}`}
          onClick={() => setPins(pins.includes(id) ? pins.filter((item) => item !== id) : [...pins, id])}>
          {pins.includes(id) ? "Unpin" : "Pin"}
        </button>
      </div>)}
      {chat && <div className={`command-line ${selected === commands.length ? "highlight" : ""}`}><button type="button" onClick={() => choose(null)}>Chat</button></div>}
    </dialog>
  </>;
}

function isWorkspaceTab(value: string | null): value is WorkspaceTab {
  return Boolean(value && workspaceTabs.some((tab) => tab.id === value));
}

function workspaceFromUrl(): WorkspaceTab | null {
  const tab = new URLSearchParams(window.location.search).get("tab");
  if (tab === "chat") return "sessions";
  if (tab === "artifacts") return "project";
  return isWorkspaceTab(tab) ? tab : null;
}

function pushWorkspace(tab: WorkspaceTab | null) {
  if (workspaceFromUrl() === tab) return;
  const url = new URL(window.location.href);
  if (tab) url.searchParams.set("tab", tab);
  else url.searchParams.delete("tab");
  if (tab !== "project") url.searchParams.delete("preview");
  window.history.pushState(null, "", url);
}

function getInitialWorkspaceTab(): WorkspaceTab {
  const requested = workspaceFromUrl();
  if (requested) return requested;
  try {
    const fromStorage = window.localStorage.getItem(WORKSPACE_TAB_STORAGE_KEY);
    if (fromStorage === "chat") return "sessions";
    if (fromStorage === "artifacts") return "project";
    if (isWorkspaceTab(fromStorage)) return fromStorage;
  } catch (_error) {
    // Ignore restricted storage or URL access.
  }
  return "project";
}

function persistWorkspaceTab(tab: WorkspaceTab) {
  try {
    window.localStorage.setItem(WORKSPACE_TAB_STORAGE_KEY, tab);
  } catch (_error) {
    // Ignore restricted storage access.
  }
}

function MetricPill({ label, value, reading, detail, status }: MetricPillProps & { status?: "warning" | "critical" }) {
  const statusText = status === "critical" ? "Critical" : status === "warning" ? "High" : "";
  const fill = typeof reading === "number" && Number.isFinite(reading) ? Math.min(100, Math.max(0, reading)) : 0;
  return (
    <span className={`metric-gauge${status ? ` ${status}` : ""}`} aria-label={`${label}: ${value}${statusText ? `, ${statusText} usage` : ""}`} title={`${label}: ${value}${detail ? ` (${detail})` : ""}${statusText ? ` - ${statusText} usage` : ""}`}>
      <span className="metric-gauge-dial">
        <svg viewBox="0 0 72 58" aria-hidden="true">
          <path className="metric-gauge-track" d="M14.8 53.2 A30 30 0 1 1 57.2 53.2" pathLength="100" />
          <path className="metric-gauge-fill" d="M14.8 53.2 A30 30 0 1 1 57.2 53.2" pathLength="100" strokeDasharray="100 100" strokeDashoffset={100 - fill} visibility={fill > 0 ? "visible" : "hidden"} />
        </svg>
        <strong className="metric-gauge-value">{value}</strong>
      </span>
      <span className="metric-gauge-label">{label}</span>
    </span>
  );
}

function PlannedWorkspacePane({ label, detail, state }: { label: string; detail: string; state: CapabilityState }) {
  return (
    <section className="planned-pane" aria-label={label}>
      <div>
        <h2>{label}</h2>
        <p>{detail}</p>
      </div>
      <span className={`status-pill ${state}`}>{state}</span>
    </section>
  );
}

function formatShellEvent(event: ShellCommandStreamEvent) {
  const chunk = event.chunk.trim() || (event.done ? "done" : "...");
  const exit = event.exit_code === null ? "" : ` exit=${event.exit_code}`;
  return `[${event.stream}${exit}] ${chunk}`;
}

function formatWorkspaceEvent(event: WorkspaceFileEvent) {
  const paths = event.paths.length > 0 ? event.paths.join(", ") : "workspace";
  return `[${event.kind}] ${paths}`;
}

export function App() {
  const mobileChat = useMobileChat();
  const runtimeMode = detectRuntimeMode();
  const capabilityView = getCapabilityView(runtimeMode);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [stats, setStats] = useState<NodeStats | null>(null);
  const [statsSourceInfo, setStatsSourceInfo] = useState<StatsSourceResponse | null>(null);
  const [runtimeInfo, setRuntimeInfo] = useState<DesktopRuntimeInfo | null>(null);
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeConfig | null>(null);
  const [shellProbe, setShellProbe] = useState<ShellCommandResult | null>(null);
  const [desktopStatus, setDesktopStatus] = useState<CapabilityState>("unavailable");
  const [shellStatus, setShellStatus] = useState<CapabilityState>("unavailable");
  const [runtimeLog, setRuntimeLog] = useState<ShellCommandStreamEvent[]>([]);
  const [streamStatus, setStreamStatus] = useState<CapabilityState>("unavailable");
  const [activeWorkspaceTab, setActiveWorkspaceTab] = useState<WorkspaceTab>(() => getInitialWorkspaceTab());
  const [canvasOpen, setCanvasOpen] = useState(() => !mobileChat && !!workspaceFromUrl());
  const [visitedTabs, setVisitedTabs] = useState<WorkspaceTab[]>(() => canvasOpen ? [activeWorkspaceTab] : []);
  const [lastCanvasView, setLastCanvasView] = useState<"documents" | "project">(
    () => activeWorkspaceTab === "project" ? "project" : "documents",
  );
  const [canvasExpanded, setCanvasExpanded] = useState(false);
  const [canvasHeaderSlot, setCanvasHeaderSlot] = useState<HTMLDivElement | null>(null);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [hermesActivity, setHermesActivity] = useState<HermesActivityState>({
    enabled: false, running: false, startedAt: null, lastEventAt: null, turn: null, error: "",
  });
  const [documentContext, setDocumentContext] = useState<ActiveCanvasContext>({ space: "Documents" });
  const [projectContext, setProjectContext] = useState<ActiveCanvasContext>({ space: "Projects" });
  const [wikiContext, setWikiContext] = useState<ActiveCanvasContext>({ space: "Wiki" });
  const showCanvas = canvasOpen && !mobileChat;
  const canvasTriggerRef = useRef<HTMLButtonElement>(null);
  const [projectFocus, setProjectFocus] = useState<{ path: string; request: number } | null>(null);
  const [projectFileRequest, setProjectFileRequest] = useState<{ path: string; request: number } | null>(null);
  const [projectBrowseRequest, setProjectBrowseRequest] = useState(0);
  const [gitCredentialsOpen, setGitCredentialsOpen] = useState(false);
  const [createdCanvasItem, setCreatedCanvasItem] = useState<CanvasDocument | null>(null);
  const [openCreatedRequest, setOpenCreatedRequest] = useState(0);
  const [canvasItemNotice, setCanvasItemNotice] = useState(false);
  const [canvasSyncError, setCanvasSyncError] = useState("");
  const [configError, setConfigError] = useState("");
  const [monitorError, setMonitorError] = useState("");
  const [retry, setRetry] = useState(0);
  const [sourceControlPath, setSourceControlPath] = useState("");
  const [reviewRequest, setReviewRequest] = useState<{ path: string } | null>(null);
  const filesVisible = showCanvas && activeWorkspaceTab === "project";
  const git = useProjectGit(filesVisible);
  const writeCount = hermesActivity.turn?.tools.filter(tool => tool.writes?.length).length ?? 0;
  useEffect(() => {
    if ((!git.root && !filesVisible) || (hermesActivity.running && !writeCount)) return;
    const timer = window.setTimeout(git.refreshStatus, 300);
    return () => window.clearTimeout(timer);
  }, [writeCount, hermesActivity.running]);
  const gitSummary = git.error || (git.loading ? "Checking Git changes…" : git.hasRepositories ? `${git.root ?? "All projects"}: ${git.changes.size} changed` : "");
  const [settingsRequest, setSettingsRequest] = useState(0);
  const [updates, setUpdates] = useState<UpdatesStatus | null>(null);
  const refreshUpdates = useCallback((force = false) => {
    loadUpdates(force).then(setUpdates).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (mobileChat) return;
    refreshUpdates();
    const timer = window.setInterval(() => refreshUpdates(), 6 * 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [refreshUpdates, mobileChat]);
  const updateCount = countUpdates(updates);
  const [watchId, setWatchId] = useState<string | null>(null);
  const [watchStatus, setWatchStatus] = useState<CapabilityState>("unavailable");
  const [watchLog, setWatchLog] = useState<WorkspaceFileEvent[]>([]);

  useEffect(() => {
    if (mobileChat) return;
    let live = true;
    void compatClient.getStatsSource().then((result) => {
      if (live) setStatsSourceInfo(result);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [mobileChat]);

  const [sidePanelWidth, setSidePanelWidth] = useState<number>(() => {
    try {
      const stored = Number(localStorage.getItem("spatial-workbench.canvasWidth"));
      return Number.isFinite(stored) && stored >= 360 ? stored : 640;
    } catch {
      return 640;
    }
  });
  const [resizing, setResizing] = useState(false);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [canvasMaxWidth, setCanvasMaxWidth] = useState(960);

  useEffect(() => {
    if (mobileChat) return;
    const grid = gridRef.current;
    if (!grid) return;
    const observer = new ResizeObserver(() => {
      const railWidth = grid.querySelector("nav")?.clientWidth ?? 164;
      const max = Math.max(360, grid.clientWidth - railWidth - 356);
      setCanvasMaxWidth(max);
      setSidePanelWidth((width) => Math.min(width, max));
    });
    observer.observe(grid);
    return () => observer.disconnect();
  }, [mobileChat]);

  function resizeCanvas(width: number) {
    const next = Math.min(canvasMaxWidth, Math.max(360, width));
    setSidePanelWidth(next);
    try {
      localStorage.setItem("spatial-workbench.canvasWidth", String(next));
    } catch {
      // The canvas remains resizable when browser storage is restricted.
    }
  }

  useEffect(() => {
    let cancelled = false;
    let statsInFlight = false;
    let statsTimer: number | undefined;

    async function loadConfig() {
      try {
        const nextConfig = await compatClient.getConfig();
        if (cancelled) return;
        setConfig(nextConfig);
        setConfigError("");
      } catch (reason) {
        if (!cancelled) setConfigError(`Configuration unavailable: ${String(reason)}`);
      }
    }

    async function pollStats() {
      if (statsInFlight) return;
      statsInFlight = true;
      try {
        const nextStats = await compatClient.getStats();
        if (cancelled) return;
        setStats(nextStats);
        setMonitorError(nextStats.status === "error" ? nextStats.message || "Monitor unavailable." : "");
      } catch (reason) {
        if (!cancelled) setMonitorError(`Monitor unavailable: ${String(reason)}`);
      } finally {
        statsInFlight = false;
        if (!cancelled) {
          statsTimer = window.setTimeout(pollStats, STATS_POLL_MS);
        }
      }
    }

    async function loadDesktopState() {
      try {
        const [info, nextRuntimeConfig] = await Promise.all([
          getDesktopRuntimeInfo(),
          getRuntimeConfig(),
        ]);
        if (cancelled) return;
        setRuntimeInfo(info);
        setRuntimeConfig(nextRuntimeConfig);
        setDesktopStatus(info ? "available" : "unavailable");
        if (!info) {
          setShellStatus("unavailable");
          return;
        }
        const probe = await executeShellCommand({ command: "printf spatial-runtime-ready" });
        if (cancelled) return;
        setShellProbe(probe);
        setShellStatus(probe?.ok ? "available" : "error");
      } catch (_error) {
        if (cancelled) return;
        setDesktopStatus("error");
        setShellStatus("error");
      }
    }

    void loadConfig();
    if (!mobileChat) {
      void pollStats();
      void loadDesktopState();
    }

    return () => {
      cancelled = true;
      if (statsTimer !== undefined) {
        window.clearTimeout(statsTimer);
      }
    };
  }, [mobileChat, retry]);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;

    void subscribeShellCommandOutput((event) => {
      setRuntimeLog((current) => [...current, event].slice(-24));
      if (event.done) {
        setStreamStatus(event.exit_code === 0 ? "available" : "error");
      }
    }).then((nextUnsubscribe) => {
      if (disposed) {
        nextUnsubscribe();
        return;
      }
      unsubscribe = nextUnsubscribe;
    });

    return () => {
      disposed = true;
      if (unsubscribe) {
        unsubscribe();
      }
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;

    void subscribeWorkspaceFileEvents((event) => {
      setWatchLog((current) => [...current, event].slice(-16));
      setWatchStatus(event.kind === "Error" ? "error" : "available");
    }).then((nextUnsubscribe) => {
      if (disposed) {
        nextUnsubscribe();
        return;
      }
      unsubscribe = nextUnsubscribe;
    });

    return () => {
      disposed = true;
      if (unsubscribe) {
        unsubscribe();
      }
    };
  }, []);

  async function runStreamProbe() {
    if (!runtimeInfo) {
      setStreamStatus("unavailable");
      return;
    }

    setRuntimeLog([]);
    setStreamStatus("degraded");
    try {
      const jobId = await startShellCommandStream({
        command: "printf 'stream probe start\\n' && printf 'stream probe done\\n'",
      });
      if (!jobId) {
        setStreamStatus("unavailable");
      }
    } catch (_error) {
      setStreamStatus("error");
    }
  }

  async function toggleWorkspaceWatch() {
    if (!runtimeInfo) {
      setWatchStatus("unavailable");
      return;
    }

    if (watchId) {
      try {
        await stopWorkspaceWatch(watchId);
        setWatchId(null);
        setWatchStatus("degraded");
      } catch (_error) {
        setWatchStatus("error");
      }
      return;
    }

    setWatchStatus("degraded");
    try {
      const nextWatchId = await startWorkspaceWatch("");
      setWatchId(nextWatchId);
      setWatchStatus(nextWatchId ? "available" : "unavailable");
    } catch (_error) {
      setWatchStatus("error");
    }
  }

  const showWorkspace = useCallback((tab: WorkspaceTab | null) => {
    setCanvasOpen(!!tab);
    if (!tab) return;
    setActiveWorkspaceTab(tab);
    if (tab === "documents" || tab === "project") setLastCanvasView(tab);
    setVisitedTabs((current) => current.includes(tab) ? current : [...current, tab]);
    persistWorkspaceTab(tab);
  }, []);

  useEffect(() => {
    if (mobileChat) return;
    const restore = () => showWorkspace(workspaceFromUrl());
    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [mobileChat, showWorkspace]);

  function selectWorkspaceTab(tab: WorkspaceTab, repository = git.root) {
    if (mobileChat) return;
    if (tab === "source-control") {
      setReviewRequest(null);
      setSourceControlPath(repository ?? "");
    }
    pushWorkspace(tab);
    showWorkspace(tab);
  }

  function openProjectFile(path: string) {
    setProjectFileRequest(current => ({ path, request: (current?.request ?? 0) + 1 }));
    selectWorkspaceTab("project");
  }

  type Notice = Pick<CanvasDocument, "id" | "title" | "chat_id">;
  const [canvasNotices, setCanvasNotices] = useState<Notice[]>([]);
  const [openNotice, setOpenNotice] = useState<{ item: Notice; automatic: boolean; document?: CanvasDocument } | null>(null);
  const [noticeError, setNoticeError] = useState("");
  const activeDirty = documentContext.dirty || (showCanvas && (
    (activeWorkspaceTab === "project" && projectContext.dirty) ||
    (activeWorkspaceTab === "wiki" && wikiContext.dirty)
  ));

  useEffect(() => {
    if (!openNotice || openNotice.item.chat_id !== activeChatId) return;
    if (mobileChat || (openNotice.automatic && activeDirty)) {
      setOpenNotice(null);
      return;
    }
    let active = true;
    async function open(request: NonNullable<typeof openNotice>) {
      try {
        const item = request.document ?? (await compatClient.getCanvasDocument(request.item.chat_id, request.item.id)).documents[0];
        if (!active) return;
        if (!item) throw new Error("This item is no longer in the chat.");
        setCreatedCanvasItem(item);
        setCanvasItemNotice(true);
        setOpenCreatedRequest((current) => current + 1);
        selectWorkspaceTab("documents");
        setNoticeError("");
      } catch (reason) {
        if (active) setNoticeError(`Could not open Canvas item: ${reason instanceof Error ? reason.message : String(reason)}`);
      } finally {
        if (active) setOpenNotice(null);
      }
    }
    void open(openNotice);
    return () => { active = false; };
  }, [openNotice, activeChatId, activeDirty, mobileChat]);

  useEffect(() => {
    // DocumentCanvas acknowledges only after the user accepts any discard prompt.
    if (!canvasItemNotice && createdCanvasItem) {
      setCanvasNotices((items) => items.filter((item) => item.id !== createdCanvasItem.id));
    }
  }, [canvasItemNotice, createdCanvasItem]);

  useEffect(() => {
    setOpenNotice(null);
    setCanvasNotices([]);
    setNoticeError("");
    setCanvasSyncError("");
    if (!activeChatId) return;
    const chatId = activeChatId;
    let active = true;
    let inFlight = false;
    const tracker = new CanvasCreationTracker();
    const onCreated = (event: Event) => {
      const detail = (event as CustomEvent<{ chatId: string; document: CanvasDocument }>).detail;
      if (detail?.chatId !== chatId || detail.document?.chat_id !== chatId || !tracker.remember(detail.document.id)) return;
      const { id, title, chat_id } = detail.document;
      const item = { id, title, chat_id };
      setCanvasNotices((items) => [item, ...items]);
      setOpenNotice((pending) => pending ?? { item, automatic: true, document: detail.document });
    };
    async function syncCreatedItems() {
      if (inFlight || (document.hidden && trackerReady)) return;
      inFlight = true;
      try {
        const result = await compatClient.listCanvasSummaries(chatId);
        if (!result.ok) throw new Error("The document library is unavailable.");
        if (!active) return;
        const created = tracker.update(result.documents, chatId);
        trackerReady = true;
        setCanvasSyncError("");
        if (created.length) setCanvasNotices((items) => [...created, ...items]);
        if (created.length === 1) setOpenNotice((pending) => pending ?? { item: created[0], automatic: true });
      } catch (reason) {
        if (active) setCanvasSyncError(`Could not check for new Canvas items: ${reason instanceof Error ? reason.message : String(reason)}`);
      } finally {
        inFlight = false;
      }
    }
    let trackerReady = false;
    window.addEventListener(CANVAS_ITEM_CREATED_EVENT, onCreated);
    void syncCreatedItems();
    const timer = window.setInterval(() => void syncCreatedItems(), 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener(CANVAS_ITEM_CREATED_EVENT, onCreated);
    };
  }, [activeChatId]);

  function closeCanvas() {
    pushWorkspace(null);
    showWorkspace(null);
    canvasTriggerRef.current?.focus();
  }

  const statsSource = "AI node monitor";
  async function changeStatsSource(source: StatsSourceResponse["selected"]) {
    try {
      const result = await compatClient.setStatsSource(source);
      setStatsSourceInfo(result);
      const refreshed = await compatClient.getStats();
      setStats(refreshed);
    } catch (_error) {
      // Keep the current monitor selection and metrics visible if the change fails.
    }
  }
  const cpuTemp = firstTemperature(stats?.temperatures);
  const gpuVramPercent = gpuMemoryPercent(stats);
  const hermesDetail = runtimeConfig
    ? `CLI: ${runtimeConfig.hermes_cli_path}; endpoint: ${runtimeConfig.hermes_endpoint_url || "not configured"}`
    : "Runtime config is available in Tauri desktop mode.";
  return (
    <main className="app-shell chat-first-shell">
      <header className="hero-card">
        <div className="hero-title">
          <h1>AI Workbench</h1>
          <p className="hero-tagline">Your models. Your rules.</p>
        </div>
        <div className="hero-status">
          {!mobileChat && <WorkspaceCommands current={showCanvas ? activeWorkspaceTab : null} navigate={(tab) => tab ? selectWorkspaceTab(tab) : closeCanvas()} />}
          {!mobileChat && <FreeModelsMenu />}
          <HelpMenu />
          {!mobileChat && <button
            ref={canvasTriggerRef}
            className="canvas-trigger"
            type="button"
            aria-expanded={showCanvas}
            aria-controls="workbench-canvas"
            onClick={() => canvasOpen ? closeCanvas() : selectWorkspaceTab(lastCanvasView)}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M14 4v16" /></svg>
            Canvas
          </button>}
        </div>
        {!mobileChat && <div className="hero-metrics" aria-label="Node monitor">
          <MetricPill label="CPU" value={formatPercent(stats?.cpu?.usage_percent)} reading={stats?.cpu?.usage_percent} detail={`${stats?.cpu?.core_count ?? "--"} vCPU`} />
          <MetricPill label="CPU T" value={formatTemperature(cpuTemp)} reading={cpuTemp} detail="Scale: 0-100 C" />
          <MetricPill label="GPU" value={formatPercent(stats?.gpu?.utilization_gpu)} reading={stats?.gpu?.utilization_gpu} detail={stats?.gpu ? "NVIDIA source" : "No GPU data"} />
          <MetricPill
            label="VRAM"
            value={formatPercent(gpuVramPercent)}
            reading={gpuVramPercent}
            detail={stats?.gpu ? `${formatCapacity(stats.gpu.memory_used_gb)} / ${formatCapacity(stats.gpu.memory_total_gb)}` : "No GPU data"}
          />
          <MetricPill label="GPU T" value={formatTemperature(stats?.gpu?.temperature_gpu)} reading={stats?.gpu?.temperature_gpu} detail="Scale: 0-100 C" />
          <MetricPill
            label="RAM"
            value={formatPercent(stats?.memory?.percentage)}
            reading={stats?.memory?.percentage}
            detail={`${formatCapacity(stats?.memory?.used_gb)} / ${formatCapacity(stats?.memory?.total_gb)}`}
          />
          <MetricPill
            label="Disk"
            value={formatPercent(stats?.disk?.percentage)}
            reading={stats?.disk?.percentage}
            detail={`${formatCapacity(stats?.disk?.used_gb)} / ${formatCapacity(stats?.disk?.total_gb)}`}
            status={typeof stats?.disk?.percentage === "number" && stats.disk.percentage >= 95 ? "critical" : typeof stats?.disk?.percentage === "number" && stats.disk.percentage >= 85 ? "warning" : undefined}
          />
          <MetricPill label="Proc" value={typeof stats?.process_count === "number" ? String(stats.process_count) : "--"} detail="Process count; no fixed maximum" />
          <label className="hero-metrics-source" title={statsSourceInfo?.source_label || statsSource}>
            <span>Monitor</span>
            <select aria-label="Stats monitor source" value={statsSourceInfo?.selected || "configured"} onChange={(event) => void changeStatsSource(event.target.value as StatsSourceResponse["selected"])}>
              {(statsSourceInfo?.options || []).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              {!statsSourceInfo && <option value="configured">{statsSource}</option>}
            </select>
          </label>
          {updateCount > 0 ? (
            <button
              className="status-pill degraded update-pill"
              type="button"
              title="Updates available — open the CLI tab for details"
              onClick={() => selectWorkspaceTab("terminal")}
            >
              {updateCount} update{updateCount > 1 ? "s" : ""}
            </button>
          ) : null}
        </div>}
      </header>

      <div
        className={`main-grid conversation-layout${showCanvas ? " canvas-open" : ""}${canvasExpanded ? " canvas-expanded" : ""}${resizing ? " resizing" : ""}`}
        ref={gridRef}
        style={{ "--canvas-width": `${sidePanelWidth}px` } as React.CSSProperties}
      >
        {!mobileChat && <nav className="activity-bar" aria-label="Workspace tools">
          <button
            className={`activity-btn conversation-home${!canvasOpen ? " active" : ""}`}
            type="button"
            aria-label="Chat"
            aria-current={!canvasOpen ? "page" : undefined}
            onClick={() => {
              closeCanvas();
              document.querySelector<HTMLTextAreaElement>(".agent-chat-input")?.focus();
            }}
            title="Chat"
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M4 5h16v12H7l-3 3V5Zm4 4h8m-8 4h5" /></svg>
            <span>Chat</span>
          </button>
          {Object.entries(groups).map(([group, ids]) => <div role="group" aria-label={group} key={group}>
          <span className="activity-label">{group}</span>
          {ids.map(tool).map((tab) => (
            <div className="activity-group-item" key={tab.id}>
              <button
                aria-current={canvasOpen && activeWorkspaceTab === tab.id ? "page" : undefined}
                aria-label={tab.label}
                className={`activity-btn ${canvasOpen && activeWorkspaceTab === tab.id ? "active" : ""}`}
                onClick={() => selectWorkspaceTab(tab.id)}
                title={tab.id === "source-control" && gitSummary ? gitSummary : tab.label}
                type="button"
              >
                <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d={tab.icon} />
                </svg>
                <span>{tab.label}</span>
                {tab.id === "source-control" && (git.error || git.changes.size > 0) &&
                  <b className="git-count">{git.error ? "!" : git.changes.size}</b>}
              </button>
            </div>
          ))}
          </div>)}
          <HermesActivity activity={hermesActivity} />
        </nav>}

        <section className="conversation-stage" aria-label="Conversation">
          <AgentChat onActiveSessionChange={setActiveChatId} onHermesActivityChange={setHermesActivity}
            workspaceRoot={config?.workspace_root}
            repository={showCanvas && (activeWorkspaceTab === "project" || activeWorkspaceTab === "source-control") ? git.status ?? undefined : undefined}
            onReviewFile={mobileChat ? undefined : path => {
              git.select(path);
              selectWorkspaceTab("source-control", path);
              setReviewRequest({ path });
            }}
            onSetup={() => selectWorkspaceTab("settings")}
            onRetryServices={() => setRetry((n) => n + 1)}
            canvasSyncError={[configError, !mobileChat && monitorError, canvasSyncError].filter(Boolean).join(" ")}
            canvasNotice={canvasNotices.filter((item) => item.chat_id === activeChatId)} canvasNoticeError={noticeError} onOpenCanvasItem={(id) => {
            const item = canvasNotices.find((notice) => notice.id === id);
            if (item) setOpenNotice({ item, automatic: false });
          }} canvasContext={!showCanvas ? null
            : activeWorkspaceTab === "documents" ? documentContext
              : activeWorkspaceTab === "project" ? projectContext
                : activeWorkspaceTab === "wiki" ? wikiContext
                  : { space: workspaceTabs.find((tab) => tab.id === activeWorkspaceTab)?.label || "Workspace" }} />
        </section>

        <section
          id="workbench-canvas"
          className="workspace-panel workbench-canvas"
          aria-label="Workspace canvas"
          hidden={!showCanvas}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.defaultPrevented) {
              if (event.target instanceof Element && event.target.closest("dialog[open], [role='dialog']")) return;
              event.stopPropagation();
              closeCanvas();
            }
          }}
        >
          <div
            className="panel-resize-handle"
            role="separator"
            tabIndex={canvasExpanded ? -1 : 0}
            aria-orientation="vertical"
            aria-label="Resize canvas"
            aria-valuemin={360}
            aria-valuemax={canvasMaxWidth}
            aria-valuenow={sidePanelWidth}
            onPointerDown={(event) => {
              event.preventDefault();
              event.currentTarget.focus();
              event.currentTarget.setPointerCapture(event.pointerId);
              setResizing(true);
            }}
            onPointerMove={(event) => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
              const rect = gridRef.current?.getBoundingClientRect();
              if (rect) resizeCanvas(rect.right - event.clientX);
            }}
            onPointerUp={(event) => {
              event.currentTarget.releasePointerCapture(event.pointerId);
              setResizing(false);
            }}
            onLostPointerCapture={() => setResizing(false)}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                resizeCanvas(sidePanelWidth + (event.key === "ArrowLeft" ? 40 : -40));
              }
            }}
            title="Drag or use arrow keys to resize"
          />
          <header className="canvas-header">
            <div className="canvas-header-main">
              {["project", "source-control", "terminal"].includes(activeWorkspaceTab) ?
                <nav className="project-tabs" aria-label="Project tools">
                  {(["project", "source-control", "terminal"] as const).map(tab =>
                    <button type="button" key={tab} aria-current={tab === activeWorkspaceTab ? "page" : undefined}
                      onClick={() => { if (tab !== activeWorkspaceTab) selectWorkspaceTab(tab); }}>
                      {tab === "project" ? "Files" : tab === "source-control" ? "Changes" : "Terminal"}
                      {tab === "source-control" && git.changes.size > 0 && <small>{git.changes.size}</small>}
                    </button>)}
                </nav>
                : <span className="canvas-heading">{activeWorkspaceTab === "documents"
                  ? "Canvas" : workspaceTabs.find((item) => item.id === activeWorkspaceTab)?.label}</span>}
              <div ref={setCanvasHeaderSlot} className="canvas-header-slot" hidden={activeWorkspaceTab !== "documents" && activeWorkspaceTab !== "project"} />
            </div>
            <div className="canvas-actions">
              <button className="canvas-icon-btn" type="button" aria-label={canvasExpanded ? "Restore canvas size" : "Expand canvas"} aria-pressed={canvasExpanded} onClick={() => setCanvasExpanded((value) => !value)}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d={canvasExpanded ? "M4 9h5V4m11 11h-5v5M9 9 3 3m12 12 6 6" : "M9 4H4v5m11 11h5v-5M4 4l6 6m10 10-6-6"} /></svg>
              </button>
              <button className="canvas-icon-btn" type="button" aria-label="Close canvas" onClick={closeCanvas}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
              </button>
            </div>
          </header>
          <div className="workspace-tab-panels">
            <div className="canvas-content-panel" hidden={activeWorkspaceTab !== "documents" && activeWorkspaceTab !== "project"}>
              {(visitedTabs.includes("documents") || visitedTabs.includes("project")) && <DocumentCanvas
                chatId={activeChatId}
                headerSlot={canvasHeaderSlot}
                active={showCanvas && (activeWorkspaceTab === "documents" || activeWorkspaceTab === "project")}
                onContextChange={setDocumentContext}
                createdItem={createdCanvasItem}
                openCreatedRequest={openCreatedRequest}
                onCreatedItemOpened={() => setCanvasItemNotice(false)}
                projectMode={activeWorkspaceTab === "project"}
                activeProjectPath={projectContext.detail}
                onOpenProjects={() => {
                  setProjectBrowseRequest((current) => current + 1);
                  selectWorkspaceTab("project");
                }}
                onOpenDocuments={() => selectWorkspaceTab("documents")}
                onOpenProjectFile={openProjectFile}
                projectContent={<ProjectWorkspace
                  git={git}
                  chatId={activeChatId}
                  focusPath={projectFocus?.path}
                  focusRequest={projectFocus?.request}
                  openFileRequest={projectFileRequest}
                  browseRequest={projectBrowseRequest}
                  onOpenSourceControl={(path) => selectWorkspaceTab("source-control", path)}
                  onOpenGitCredentials={() => setGitCredentialsOpen(true)}
                  onContextChange={setProjectContext}
                />}
              />}
            </div>
            <div
              hidden={activeWorkspaceTab !== "sessions"}
              id="workspace-panel-sessions"
              role="region"
              aria-label="Sessions"
            >
              {visitedTabs.includes("sessions") && <SessionsWorkbench />}
            </div>
            <div
              hidden={activeWorkspaceTab !== "source-control"}
              id="workspace-panel-source-control"
              role="region"
              aria-label="Source Control"
            >
              {visitedTabs.includes("source-control") && <SourceControlWorkbench
                active={showCanvas && activeWorkspaceTab === "source-control"}
                initialPath={sourceControlPath}
                reviewRequest={reviewRequest}
                onOpenFile={openProjectFile}
                onRepositoryChange={git.select}
                onOpenProjects={() => selectWorkspaceTab("project")}
                onOpenGitCredentials={() => setGitCredentialsOpen(true)}
              />}
            </div>
            <div
              hidden={activeWorkspaceTab !== "wiki"}
              id="workspace-panel-wiki"
              role="region"
              aria-label="Wiki"
            >
              {visitedTabs.includes("wiki") && <WikiWorkbench onContextChange={setWikiContext} />}
            </div>
            <div
              hidden={activeWorkspaceTab !== "board"}
              id="workspace-panel-board"
              role="region"
              aria-label="Spatial Board"
            >
              {visitedTabs.includes("board") && <ErrorBoundary label="Spatial Board">
                <Suspense fallback={<PlannedWorkspacePane label="Spatial Board" detail="Loading canvas..." state="degraded" />}>
                  <SpatialBoard />
                </Suspense>
              </ErrorBoundary>}
            </div>
            <div hidden={activeWorkspaceTab !== "jobs"} id="workspace-panel-jobs" role="region" aria-label="Job Board">
              {visitedTabs.includes("jobs") && <JobsBoard active={showCanvas && activeWorkspaceTab === "jobs"} onOpenFiles={(jobId) => {
                setProjectFocus({ path: `jobs/${jobId}`, request: Date.now() });
                selectWorkspaceTab("project");
              }} />}
            </div>
            <div
              hidden={activeWorkspaceTab !== "agent"}
              id="workspace-panel-agent"
              role="region"
              aria-label="Agent Workbench"
            >
              {visitedTabs.includes("agent") && <AgentWorkbench settingsRequest={settingsRequest} />}
            </div>
            <div
              hidden={activeWorkspaceTab !== "terminal"}
              id="workspace-panel-terminal"
              role="region"
              aria-label="Terminal"
            >
              {hermesActivity.turn?.approvals.length ? <div className="terminal-approval" role="status">
                Waiting for approval in chat · {hermesActivity.turn.approvals[0].command || hermesActivity.turn.approvals[0].toolName}
              </div> : null}
              {visitedTabs.includes("terminal") && <TerminalWorkbench
                active={showCanvas && activeWorkspaceTab === "terminal"}
                updates={updates}
                onRefreshUpdates={() => refreshUpdates(true)}
              />}
            </div>
            <div
              hidden={activeWorkspaceTab !== "guardrails"}
              id="workspace-panel-guardrails"
              role="region"
              aria-label="Policy Settings"
            >
              {visitedTabs.includes("guardrails") && <GuardrailsWorkbench />}
            </div>
            {showCanvas && activeWorkspaceTab === "operations" && <div role="region" aria-label="Operations"><OperationsWorkbench /></div>}
            {showCanvas && activeWorkspaceTab === "settings" && <div role="region" aria-label="Settings"><SetupPanel navigate={(tab) => {
              if (tab === "agent") setSettingsRequest((n) => n + 1);
              selectWorkspaceTab(tab);
            }} /></div>}
          </div>
        </section>

      </div>
      <GitCredentialsDialog open={gitCredentialsOpen} onClose={() => setGitCredentialsOpen(false)} />
    </main>
  );
}