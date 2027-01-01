import { useEffect, useRef, useState } from "react";

import { HermesClient, type HermesContextUsage } from "../agent/hermesClient";
import { endpointFor, loadProviderProfiles, providerLabel } from "../agent/providers";
import {
  PROVIDER_SETTINGS_READY_EVENT,
  applyProviderProfile,
  saveAgentProviderNow,
  useAgentProvider,
  updateAgentProvider,
} from "../agent/agentStore";
import { fetchAgentSkills, type AgentSkill } from "../agent/agentData";
import {
  estimateTokens,
  formatTokenCount,
} from "../agent/contextBudget";
import {
  BUILTIN_SLASH_ITEMS,
  buildHelpText,
  buildSkillPrompt,
  filterSlashItems,
  parseGatewaySlashCommand,
  parseSlashQuery,
  type SlashItem,
} from "../agent/slashMenu";
import { openUIActionDraft, withOpenUI, type OpenUIMode } from "../agent/openui";
import { canvasContextPrompt, type ActiveCanvasContext } from "../agent/activeCanvasContext";
import { compatClient } from "../api/compatClient";
import { followHermesTurn, hermesLive } from "../api/hermesLiveClient";
import type { HermesActivity } from "../agent/hermesActivity";
import { applyHermesEvent, emptyHermesTurn, type HermesLiveTurn } from "../agent/hermesLiveEvents";
import { fetchSpeechVoices, synthesizeSpeech, transcribeSpeech } from "../api/speechClient";
import { LiveSpeech } from "../agent/liveSpeech";
import { MAX_SPEECH_RECORDING_BYTES, MAX_SPEECH_RECORDING_MS, recordingMimeType, textForSpeech, type SpeechVoice } from "../agent/speech";
import { browserRecognitionConstructor, browserSpeechChunks, startBrowserDictation } from "../agent/browserSpeech";
import { useMobileChat } from "../lib/useMobileChat";
import { buildAttachmentPrompt, prepareAttachment, type ChatAttachment } from "../agent/attachments";
import { loadRemoteWorkbenchState, saveRemoteWorkbenchField } from "../agent/workbenchRemote";
import {
  CHAT_SESSIONS_CHANGED_EVENT,
  CANVAS_DOCUMENT_CREATED_EVENT,
  CANVAS_PROJECT_FILE_LINKED_EVENT,
  LOAD_CHAT_SESSION_EVENT,
  loadSavedChatSessions,
  persistSavedChatSessions,
  type ContextChip,
  type SavedChatMessage,
  type SavedChatSession,
  type ToolCallRecord,
} from "../agent/chatSessions";
import {
  applyMentionToInput,
  buildContextPrompt,
  buildFollowUps,
  filterMentionItems,
  parseContextChips,
  parseMentionQuery,
  type MentionItem,
} from "../agent/toolCallSummary";
import { Markdown } from "./Markdown";
import { ToolCallCard } from "./ToolCallCard";
import { projectWritePath, type ToolWrite } from "../agent/hermesLiveEvents";
import { MentionMenu } from "./MentionMenu";
import { ModelPicker } from "./ChatPickers";
import { Icon, type IconName } from "./Icon";
import { HermesRequestCard } from "./HermesRequestCard";
import { useProviderCatalog } from "./ProviderModelPicker";

type ChatMessage = SavedChatMessage;

const CHIP_ICONS: Record<ContextChip["kind"], IconName> = {
  board: "board",
  file: "file",
  web: "globe",
  note: "note",
  upload: "file",
  image: "image",
};

function chipIcon(kind: ContextChip["kind"]): IconName {
  return CHIP_ICONS[kind] ?? "note";
}

const CHAT_SESSION_STORAGE_KEY = "homelabSpatialWorkbench.agentChatSession.v1";
const ACTIVE_CHAT_SESSION_KEY = "homelabSpatialWorkbench.activeChatSession.v1";
const ACTIVE_HERMES_RUNS_KEY = "homelabSpatialWorkbench.activeHermesRuns.v1";
const SPEECH_REPLIES_STORAGE_KEY = "homelabSpatialWorkbench.speechReplies.v1";
const SPEECH_VOICE_STORAGE_KEY = "homelabSpatialWorkbench.speechVoice.v1";
const BROWSER_SPEECH_VOICE_STORAGE_KEY = "homelabSpatialWorkbench.browserSpeechVoice.v1";

interface ActiveHermesRun {
  runId: string;
  assistantId: string;
  userId: string;
  userText: string;
}

function loadActiveHermesRuns(): Record<string, ActiveHermesRun> {
  try {
    const runs = JSON.parse(window.localStorage.getItem(ACTIVE_HERMES_RUNS_KEY) || "{}");
    return runs && typeof runs === "object" && !Array.isArray(runs) ? runs as Record<string, ActiveHermesRun> : {};
  } catch {
    return {};
  }
}

function saveActiveHermesRun(sessionId: string, run: ActiveHermesRun | null) {
  const runs = loadActiveHermesRuns();
  if (run) runs[sessionId] = run;
  else delete runs[sessionId];
  window.localStorage.setItem(ACTIVE_HERMES_RUNS_KEY, JSON.stringify(runs));
}

function loadSessionMessages(): ChatMessage[] {
  try {
    const raw = window.sessionStorage.getItem(CHAT_SESSION_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as ChatMessage[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (message) =>
        message &&
        typeof message.id === "string" &&
        (message.role === "user" || message.role === "assistant" || message.role === "system") &&
        typeof message.content === "string" &&
        typeof message.timestamp === "number",
    );
  } catch (_error) {
    return [];
  }
}

function createChatSessionId() {
  return `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

interface AgentChatProps {
  repository?: { path: string; branch: string };
  workspaceRoot?: string;
  onReviewFile?: (path: string) => void;
  /** Optional override for the provider label (defaults to the live shared provider). */
  labelOverride?: string;
  onActiveSessionChange?: (id: string) => void;
  onHermesActivityChange?: (activity: HermesActivity) => void;
  canvasContext?: ActiveCanvasContext | null;
  canvasNotice?: { id: string; title: string }[];
  canvasNoticeError?: string;
  canvasSyncError?: string;
  onSetup?: () => void;
  onRetryServices?: () => void;
  onOpenCanvasItem?: (id: string) => void;
}

function formatTime(timestamp: number) {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// ---------------------------------------------------------------------------
// Chat slash commands — typed in the chat input, handled locally (no model).
// ---------------------------------------------------------------------------

const SLASH_MENU_MAX_ITEMS = 12;

/** @-mention context items (VS Code style): board, files, web, notes. */
const MENTION_ITEMS: MentionItem[] = [
  { kind: "upload", label: "upload", description: "Upload files or images from this computer" },
  { kind: "board", label: "board", description: "Attach the current Spatial Board layout" },
  { kind: "file", label: "file", description: "Attach a file — type its path after @file" },
  { kind: "web", label: "web", description: "Attach a web page — type its URL after @web" },
  { kind: "note", label: "note", description: "Attach a note for the agent to remember" },
];

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_error) {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      document.body.removeChild(area);
      return true;
    } catch (_fallbackError) {
      return false;
    }
  }
}

/**
 * Build the full slash menu: built-in commands first, then the agent's
 * skills (/skill:<name>), saved provider profiles (/profile:<name>), and
 * models from the active API endpoint (/model:<name>).
 */
function buildSlashItems(
  skills: AgentSkill[],
  profiles: { name: string }[],
  models: string[],
): SlashItem[] {
  const items: SlashItem[] = [...BUILTIN_SLASH_ITEMS];
  for (const skill of skills) {
    items.push({
      kind: "skill",
      label: `/skill:${skill.name}`,
      description: skill.description || "Agent skill",
      skillName: skill.name,
      skillPath: skill.path,
    });
  }
  for (const profile of profiles) {
    items.push({
      kind: "profile",
      label: `/profile:${profile.name}`,
      description: "Apply saved provider profile",
      profileName: profile.name,
    });
  }
  for (const model of models) {
    items.push({
      kind: "model",
      label: `/model:${model}`,
      description: "Switch the active model",
      modelName: model,
    });
  }
  return items;
}

function providerInfoText(config: ReturnType<typeof useAgentProvider>): string {
  const lines = [
    `Provider: ${providerLabel(config)}`,
    "  Tool runner: Hermes (shared service)",
    `  Base URL:  ${config.baseUrl || "—"}`,
    `  Model:     ${config.model || "—"}`,
    `  API key:   ${config.apiKeySet ? "set (server-side)" : "not set"}`,
    "  Tools and approvals: native Hermes configuration; /tools lists the inventory",
  ];
  return lines.join("\n");
}

/**
 * Handle a slash command typed in the chat input. Returns the assistant
 * reply text, or `null` when the command has no textual reply (e.g. /clear,
 * /new, /stop) or the input is not a recognized command (send to the model).
 */
function handleSlashCommand(
  text: string,
  config: ReturnType<typeof useAgentProvider>,
  actions: { clear: () => void; newChat: () => void; stop: () => void },
): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const [rawName, ...rest] = trimmed.split(/\s+/);
  const name = rawName.toLowerCase();
  const arg = rest.join(" ").trim();

  switch (name) {
    case "/help":
    case "/?":
      return buildHelpText();
    case "/clear":
      actions.clear();
      return "";
    case "/new":
      actions.newChat();
      return "";
    case "/provider":
    case "/status":
      return providerInfoText(config);
    case "/stop":
      actions.stop();
      return "";
    default:
      if (arg) return null; // "/foo bar" — not a command, send to the model
      return `Unknown command "${rawName}". Type /help to list available commands.`;
  }
}

function TurnWrites({ calls, workspaceRoot, onReviewFile }: Pick<AgentChatProps, "workspaceRoot" | "onReviewFile"> & { calls: ToolCallRecord[] }) {
  const files = new Map<string, ToolWrite>();
  for (const call of calls) {
    if (call.status !== "done") continue;
    for (const write of call.writes ?? []) {
      const key = projectWritePath(write.path, workspaceRoot) ?? write.path;
      files.set(key, files.has(key) ? { path: write.path, action: write.action } : write);
    }
  }
  if (!files.size) return null;
  return <details className="turn-writes" open>
    <summary>{files.size} {files.size === 1 ? "file" : "files"} touched</summary>
    {[...files].map(([path, write]) => {
      const projectPath = projectWritePath(path, workspaceRoot);
      return <div className="turn-write" key={path}>
        <Icon name="file" size={14} />{write.action}
        {projectPath && onReviewFile
          ? <button type="button" title={`Review current Git changes: ${path}`} onClick={() => onReviewFile(projectPath)}>{path}</button>
          : <span>{path}</span>}
        {write.added !== undefined && <small>+{write.added} <b>−{write.removed}</b></small>}
      </div>;
    })}
  </details>;
}

export function AgentChat({ repository, workspaceRoot, onReviewFile, labelOverride, onActiveSessionChange, onHermesActivityChange, canvasContext = null, canvasNotice, canvasNoticeError, canvasSyncError, onOpenCanvasItem, onSetup, onRetryServices }: AgentChatProps) {
  const providerConfig = useAgentProvider();
  const nativeInference = providerConfig.kind === "hermes" || providerConfig.baseUrl.replace(/\/+$/, "") === "/hermes-gw";
  const nativeCatalog = useProviderCatalog("hermes", nativeInference);
  const [savedSessions, setSavedSessions] = useState<SavedChatSession[]>(loadSavedChatSessions);
  const [activeSessionId, setActiveSessionId] = useState(() => {
    try {
      return window.sessionStorage.getItem(ACTIVE_CHAT_SESSION_KEY)
        || Object.keys(loadActiveHermesRuns()).at(-1)
        || createChatSessionId();
    } catch (_error) {
      return createChatSessionId();
    }
  });
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    try {
      const activeId = window.sessionStorage.getItem(ACTIVE_CHAT_SESSION_KEY);
      if (activeId && loadActiveHermesRuns()[activeId]) return loadSessionMessages();
      const saved = loadSavedChatSessions().find((session) => session.id === activeId);
      return saved?.messages ?? loadSessionMessages();
    } catch (_error) {
      return loadSessionMessages();
    }
  });
  useEffect(() => { onActiveSessionChange?.(activeSessionId); }, [activeSessionId, onActiveSessionChange]);
  const [input, setInput] = useState("");
  const [openUIMode, setOpenUIMode] = useState<OpenUIMode>("auto");
  const [isThinking, setIsThinking] = useState(false);
  const mobileChat = useMobileChat();
  const [speechEngineOverride, setSpeechEngineOverride] = useState<"browser" | "service" | null>(null);
  const speechEngine = speechEngineOverride ?? (mobileChat ? "browser" : "service");
  const [isStartingSpeech, setIsStartingSpeech] = useState(false);
  const [isRecordingSpeech, setIsRecordingSpeech] = useState(false);
  const [isTranscribingSpeech, setIsTranscribingSpeech] = useState(false);
  const [speechRepliesEnabled, setSpeechRepliesEnabled] = useState(() => {
    try { return window.localStorage.getItem(SPEECH_REPLIES_STORAGE_KEY) === "true"; } catch { return false; }
  });
  const [speechVoices, setSpeechVoices] = useState<SpeechVoice[]>([]);
  const [browserVoices, setBrowserVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [browserSpeechVoice, setBrowserSpeechVoice] = useState(() => {
    try { return window.localStorage.getItem(BROWSER_SPEECH_VOICE_STORAGE_KEY) || ""; } catch { return ""; }
  });
  const [selectedSpeechVoice, setSelectedSpeechVoice] = useState(() => {
    try { return window.localStorage.getItem(SPEECH_VOICE_STORAGE_KEY) || "af_heart"; } catch { return "af_heart"; }
  });
  const [speechNotice, setSpeechNotice] = useState("");
  const liveRef = useRef<LiveSpeech | null>(null);
  const [live, setLive] = useState(false);
  const [handsFree, setHandsFree] = useState(false);
  const [liveReady, setLiveReady] = useState(false);
  const [holdingMic, setHoldingMic] = useState(false);
  const micOwner = useRef<number | string | null>(null);
  const [livePrompt, setLivePrompt] = useState("");
  const interruptRef = useRef<() => void>(() => {});
  const [voiceLoadError, setVoiceLoadError] = useState("");
  const [voiceSettings, setVoiceSettings] = useState(false);
  const project = canvasContext?.project;
  const [rules, setRules] = useState({ project: "", text: "" });
  const instructions = project === rules.project ? rules.text : "";
  const [speechBusyMessageId, setSpeechBusyMessageId] = useState<string | null>(null);
  const [speechAudio, setSpeechAudio] = useState<{ messageId: string; voice: string; blob: Blob } | null>(null);
  const [playingSpeechMessageId, setPlayingSpeechMessageId] = useState<string | null>(null);
  const [reasoningText, setReasoningText] = useState("");
  const [liveActivity, setLiveActivity] = useState<(HermesActivity & { chatId: string }) | null>(null);
  const [subagentActivity, setSubagentActivity] = useState<{
    chatId: string; turn: HermesLiveTurn; lastEventAt: number | null; error: string; notice: string;
  } | null>(null);
  const hasMessages = messages.length > 0;
  useEffect(() => {
    const controller = new AbortController();
    const chatId = activeSessionId;
    let cursor = 0;
    let turn = emptyHermesTurn();
    let lastEventAt: number | null = null;
    let warning = "";
    async function watch() {
      try {
        let initial = true;
        do {
          const batch = await hermesLive.events(chatId, cursor, initial ? 0 : 25, controller.signal);
          initial = false;
          cursor = batch.cursor;
          const events = batch.events.filter((event) => event.type.startsWith("subagent.")
            || ["input.request", "approval.request", "request.cancel", "client.unsupported",
              "message.start", "message.complete", "connection.closed", "session.info"].includes(event.type));
          for (const event of events) turn = applyHermesEvent(turn, event);
          if (events.length) lastEventAt = Date.now();
          if (batch.truncated) warning = "Older Hermes activity may no longer be available.";
          const error = batch.closed ? "Connection to Hermes closed; activity may be out of date." : "";
          setSubagentActivity({ chatId, turn, lastEventAt, error, notice: warning });
          if (batch.closed) return;
          if (!isThinking && !batch.running && !turn.inputs.length && !turn.approvals.length
            && !turn.subagents.some((agent) => agent.status === "queued" || agent.status === "running")) return;
        } while (!controller.signal.aborted);
      } catch (error) {
        if (!controller.signal.aborted) {
          setSubagentActivity({ chatId, turn, lastEventAt, error: `Hermes activity unavailable: ${String(error)}`, notice: warning });
        }
      }
    }
    void watch();
    return () => controller.abort();
  }, [activeSessionId, hasMessages, isThinking]);
  useEffect(() => {
    const current = liveActivity?.chatId === activeSessionId ? liveActivity : null;
    const subagents = subagentActivity?.chatId === activeSessionId ? subagentActivity : null;
    const turn = current?.turn ?? subagents?.turn ?? null;
    onHermesActivityChange?.({
      enabled: true,
      running: isThinking,
      startedAt: current?.startedAt ?? null,
      lastEventAt: Math.max(current?.lastEventAt ?? 0, subagents?.lastEventAt ?? 0) || null,
      turn: turn && subagents ? { ...turn, subagents: subagents.turn.subagents, approvals: subagents.turn.approvals } : turn,
      error: current?.error || subagents?.error || "",
      notice: subagents?.notice || "",
    });
  }, [activeSessionId, isThinking, liveActivity, subagentActivity, onHermesActivityChange]);
  const [steerBusy, setSteerBusy] = useState(false);
  const [steerMessage, setSteerMessage] = useState<string | null>(null);
  const [showSavedChats, setShowSavedChats] = useState(false);
  /** Context chips attached to the next user message (via @-mentions). */
  const [contextChips, setContextChips] = useState<ContextChip[]>([]);
  /** Files/images uploaded from this computer, attached to the next message. */
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  /** Image data URLs per user message id (kept in memory only, never persisted). */
  const imagesByMessage = useRef(new Map<string, string[]>());
  /** Follow-up suggestion chips shown after the last assistant answer. */
  const [followUps, setFollowUps] = useState<string[]>([]);
  /** Prompt-token usage reported by Hermes for the last completed gateway turn. */
  const [lastTurnInputTokens, setLastTurnInputTokens] = useState<number | null>(null);
  /** Current context occupancy reported by the Hermes gateway, when available. */
  const [gatewayContext, setGatewayContext] = useState<HermesContextUsage | null>(null);
  /** "Jump to latest" pill: shown when the user scrolled up during a stream. */
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const speechRecorderRef = useRef<MediaRecorder | null>(null);
  const speechStreamRef = useRef<MediaStream | null>(null);
  const speechChunksRef = useRef<Blob[]>([]);
  const speechRecordingBytesRef = useRef(0);
  const speechRecordingTooLargeRef = useRef(false);
  const speechTimerRef = useRef<number | null>(null);
  const speechTranscriptionAbortRef = useRef<AbortController | null>(null);
  const speechSynthesisAbortRef = useRef<AbortController | null>(null);
  const speechAudioRef = useRef<HTMLAudioElement | null>(null);
  const speechObjectUrlRef = useRef<string | null>(null);
  const browserDictationRef = useRef<ReturnType<typeof startBrowserDictation> | null>(null);
  const browserUtteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const speechLifecycleRef = useRef(0);
  const speechEngineRef = useRef(speechEngine);
  const browserSpeechVoiceRef = useRef(browserSpeechVoice);
  const speechRepliesEnabledRef = useRef(speechRepliesEnabled);
  const selectedSpeechVoiceRef = useRef(selectedSpeechVoice);
  speechRepliesEnabledRef.current = speechRepliesEnabled;
  selectedSpeechVoiceRef.current = selectedSpeechVoice;
  speechEngineRef.current = speechEngine;
  browserSpeechVoiceRef.current = browserSpeechVoice;
  const remoteSessionsLoaded = useRef(false);
  /** Abort controller for the in-flight turn; the Stop button aborts it. */
  const abortRef = useRef<AbortController | null>(null);
  const stopRequestedRef = useRef(false);
  /** Last user message text, for the "regenerate" action. */
  const lastUserTextRef = useRef("");

  // ---- Slash command menu (OpenCode / Copilot style) ---------------------
  const [menuSkills, setMenuSkills] = useState<AgentSkill[]>([]);
  const [menuModels, setMenuModels] = useState<string[]>([]);
  const [menuProfiles, setMenuProfiles] = useState<{ name: string }[]>([]);
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuNotice, setMenuNotice] = useState<string | null>(null);
  useEffect(() => setMenuNotice(null), [activeSessionId]);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const slashQuery = parseSlashQuery(input);
  const slashItems = buildSlashItems(menuSkills, menuProfiles, menuModels);
  const visibleSlashItems = filterSlashItems(slashQuery, slashItems, SLASH_MENU_MAX_ITEMS);
  const slashMenuOpen = slashQuery.active && visibleSlashItems.length > 0;

  // ---- @-mention context menu (VS Code style) ----------------------------
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionQuery = parseMentionQuery(input);
  const visibleMentionItems = filterMentionItems(mentionQuery.token, MENTION_ITEMS);
  const mentionMenuOpen = mentionQuery.active && visibleMentionItems.length > 0;

  useEffect(() => {
    setMentionIndex(0);
  }, [input]);

  function applyMentionItem(item: MentionItem) {
    if (item.kind === "upload") {
      setInput((current) => current.replace(/@([^\s@]*)$/, ""));
      fileInputRef.current?.click();
      return;
    }
    // @board attaches immediately; @file/@web/@note keep the token in the
    // input so the user can type the path/URL/note, then send.
    if (item.kind === "board") {
      setInput((current) => applyMentionToInput(current, item));
      setContextChips((chips) =>
        chips.some((chip) => chip.kind === "board") ? chips : [...chips, { kind: "board", label: "Spatial Board" }],
      );
    } else {
      setInput((current) => applyMentionToInput(current, item));
    }
  }

  async function addFiles(files: File[]) {
    if (liveRef.current) {
      setSpeechNotice("End live conversation before attaching files.");
      return;
    }
    if (files.length === 0) return;
    setUploadingCount((count) => count + files.length);
    for (const file of files) {
      try {
        const attachment = await prepareAttachment(file, compatClient.uploadFile);
        setPendingAttachments((current) => [...current, attachment]);
      } catch (error) {
        setMenuNotice(`Upload failed for ${file.name}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        setUploadingCount((count) => count - 1);
      }
    }
    inputRef.current?.focus();
  }

  function handlePaste(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files);
    if (files.length === 0) return;
    event.preventDefault();
    void addFiles(files);
  }

  function handleDrop(event: React.DragEvent<HTMLDivElement>) {
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    event.preventDefault();
    void addFiles(files);
  }

  function handleMentionKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!mentionMenuOpen) return false;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setMentionIndex((index) => (index + 1) % visibleMentionItems.length);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setMentionIndex((index) => (index - 1 + visibleMentionItems.length) % visibleMentionItems.length);
      return true;
    }
    if (event.key === "Tab" || event.key === "Enter") {
      event.preventDefault();
      const item = visibleMentionItems[mentionIndex];
      if (item) applyMentionItem(item);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setInput((current) => current.replace(/@([^\s@]*)$/, ""));
      return true;
    }
    return false;
  }

  // Load the menu's data sources (skills, profiles, models) on mount.
  useEffect(() => {
    let cancelled = false;
    fetchAgentSkills()
      .then((data) => {
        if (!cancelled) setMenuSkills(data.skills);
      })
      .catch(() => {
        // Skills endpoint unavailable (e.g. Tauri shell without the dashboard) —
        // the menu still works with built-in commands.
      });
    setMenuProfiles(loadProviderProfiles().map((profile) => ({ name: profile.name })));
    const onSettingsReady = () => setMenuProfiles(loadProviderProfiles().map((profile) => ({ name: profile.name })));
    window.addEventListener(PROVIDER_SETTINGS_READY_EVENT, onSettingsReady);
    return () => {
      cancelled = true;
      window.removeEventListener(PROVIDER_SETTINGS_READY_EVENT, onSettingsReady);
    };
  }, []);

  // Refresh the model list when the API endpoint changes.
  useEffect(() => {
    if (nativeInference) {
      setMenuModels(nativeCatalog.catalog?.providers.flatMap(provider =>
        provider.models.map(model => `${provider.id}:${model.id}`)) || []);
      return;
    }
    if (providerConfig.kind !== "api" || !providerConfig.baseUrl) {
      setMenuModels([]);
      return;
    }
    let cancelled = false;
    import("../agent/agentData")
      .then(async ({ fetchModels }) => {
        await saveAgentProviderNow();
        if (cancelled) return [];
        const endpoint = endpointFor(providerConfig);
        return fetchModels(endpoint.baseUrl, endpoint.apiKey);
      })
      .then((models) => {
        if (!cancelled) setMenuModels(models);
      })
      .catch(() => {
        if (!cancelled) setMenuModels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [providerConfig.kind, providerConfig.baseUrl, providerConfig.apiKeySet, nativeInference, nativeCatalog.catalog]);

  useEffect(() => {
    setGatewayContext(null);
    setLastTurnInputTokens(null);
  }, [providerConfig.baseUrl, providerConfig.model]);

  // Estimated tokens in the current conversation, recomputed as messages change.
  const estimatedTokens = estimateTokens(
    messages.map((message) => ({ role: message.role, content: message.content })),
  );

  // Keep the highlighted item in range as the filtered list changes.
  useEffect(() => {
    setMenuIndex(0);
  }, [input]);

  // Close the menu when clicking outside of it.
  useEffect(() => {
    if (!slashMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setInput((current) => (parseSlashQuery(current).active ? "" : current));
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [slashMenuOpen]);

  function applySlashItem(item: SlashItem) {
    if (item.kind === "command") {
      setInput(item.label);
      return;
    }
    if (item.kind === "skill") {
      const skill = menuSkills.find((candidate) => candidate.name === item.skillName);
      if (skill) {
        setInput(`/${skill.name} `);
        setMenuNotice(`Hermes will load the "${skill.name}" skill — add your task, then send.`);
      }
      return;
    }
    if (item.kind === "profile") {
      const profile = loadProviderProfiles().find((candidate) => candidate.name === item.profileName);
      if (profile) {
        applyProviderProfile(profile);
        setMenuNotice(`Provider profile "${profile.name}" applied.`);
      } else {
        setMenuNotice(`Provider profile "${item.profileName}" was not found.`);
      }
      setInput("");
      return;
    }
    if (item.kind === "model") {
      updateAgentProvider({ model: item.modelName ?? "" });
      setMenuNotice(`Model switched to "${item.modelName}".`);
      setInput("");
    }
  }

  function handleSlashKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!slashMenuOpen) return false;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setMenuIndex((index) => (index + 1) % visibleSlashItems.length);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setMenuIndex((index) => (index - 1 + visibleSlashItems.length) % visibleSlashItems.length);
      return true;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      const item = visibleSlashItems[menuIndex];
      if (item) applySlashItem(item);
      return true;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const item = visibleSlashItems[menuIndex];
      if (item) {
        applySlashItem(item);
        // Pass the label explicitly — setInput() above is async, so the
        // `input` state read inside sendMessage() would still be stale.
        if (item.kind === "command") void sendMessage(item.label);
      }
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setInput("");
      return true;
    }
    return false;
  }

  interruptRef.current = () => {
    if (isThinking && !stopRequestedRef.current) handleStop();
  };

  function holdMic(owner: number | string) {
    if (!liveReady || micOwner.current !== null) return;
    micOwner.current = owner;
    liveRef.current?.setHeld(true);
    setHoldingMic(true);
  }

  function releaseMic(owner?: number | string) {
    if (micOwner.current === null || (owner !== undefined && owner !== micOwner.current)) return;
    micOwner.current = null;
    liveRef.current?.setHeld(false);
    setHoldingMic(false);
  }

  function closeLiveAudio() {
    liveRef.current?.close();
    liveRef.current = null;
    micOwner.current = null;
    setHoldingMic(false);
    setLiveReady(false);
    setLive(false);
    setLivePrompt("");
  }

  function endLive(message = "Live conversation ended.") {
    closeLiveAudio();
    setSpeechNotice(message);
    interruptRef.current();
  }

  async function startLive() {
    stopSpeechOutput();
    setSpeechNotice("Connecting microphone and speech services…");
    let session: LiveSpeech | undefined;
    try {
      session = new LiveSpeech(selectedSpeechVoice, {
        ready: () => setLiveReady(true),
        status: setSpeechNotice,
        fail: endLive,
        interrupt: () => interruptRef.current(),
        submit: text => setLivePrompt(previous => `${previous} ${text}`.trim()),
      }, handsFree);
      liveRef.current = session;
      setLive(true);
      setVoiceSettings(false);
      await session.start();
    } catch (error) {
      if (!session || liveRef.current === session) endLive(`Cannot start live conversation: ${String(error)}`);
    }
  }

  useEffect(() => {
    const hide = () => {
      if (document.hidden && liveRef.current) endLive("Live conversation ended when the page was hidden.");
    };
    document.addEventListener("visibilitychange", hide);
    const blur = () => releaseMic();
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("blur", blur);
      closeLiveAudio();
    };
  }, [activeSessionId]);

  useEffect(() => {
    if (!liveRef.current || !livePrompt || isThinking || steerBusy || uploadingCount) return;
    setLivePrompt("");
    void sendMessage(livePrompt, "auto", liveRef.current);
  }, [livePrompt, isThinking, steerBusy, uploadingCount]);

  function handleStop() {
    liveRef.current?.silence();
    const run = loadActiveHermesRuns()[activeSessionId];
    if (run?.runId.startsWith("live:") || !run) {
      stopRequestedRef.current = true;
      setReasoningText("Stopping Hermes...");
      setSteerMessage("Stop requested for the current turn.");
      void hermesLive.interrupt(activeSessionId).catch((error) => setSteerMessage(`Stop failed: ${String(error)}. Try Stop again.`));
      return;
    }
    if (run) {
      const endpoint = endpointFor(providerConfig);
      const client = new HermesClient({ baseUrl: endpoint.baseUrl, model: providerConfig.model, apiKey: endpoint.apiKey });
      setReasoningText("Stopping Hermes...");
      void client.stopRun(run.runId).catch((error) => setSteerMessage(`Stop failed: ${String(error)}. Try Stop again.`));
      return;
    }
    abortRef.current?.abort();
  }

  async function refreshSpeechVoices() {
    setVoiceLoadError("");
    if (speechEngine === "browser") {
      if (!("speechSynthesis" in window)) {
        setSpeechNotice("Browser spoken replies are unavailable. Choose Speech service to use the configured server.");
        return;
      }
      setBrowserVoices(window.speechSynthesis.getVoices());
      setSpeechNotice("Browser voices refreshed.");
      return;
    }
    setSpeechNotice("Loading speech voices…");
    try {
      const result = await fetchSpeechVoices();
      setSpeechVoices(result.voices);
      setSpeechNotice(result.warning || "Speech voices loaded.");
      if (result.voices.length > 0 && !result.voices.some((voice) => voice.id === selectedSpeechVoiceRef.current)) {
        setSelectedSpeechVoice(result.voices[0].id);
      }
    } catch (error) {
      setSpeechVoices([]);
      setSpeechNotice("");
      setVoiceLoadError(error instanceof Error ? error.message : "Could not load speech voices");
    }
  }

  function stopSpeechPlayback() {
    const utterance = browserUtteranceRef.current;
    if (utterance) {
      utterance.onend = null;
      utterance.onerror = null;
      browserUtteranceRef.current = null;
      window.speechSynthesis.cancel();
    }
    const player = speechAudioRef.current;
    if (player) {
      player.onended = null;
      player.onerror = null;
      player.pause();
      player.currentTime = 0;
      speechAudioRef.current = null;
    }
    if (speechObjectUrlRef.current) {
      URL.revokeObjectURL(speechObjectUrlRef.current);
      speechObjectUrlRef.current = null;
    }
    setPlayingSpeechMessageId(null);
  }

  function stopSpeechOutput() {
    speechSynthesisAbortRef.current?.abort();
    stopSpeechPlayback();
    setSpeechNotice("Spoken reply stopped.");
  }

  async function playSpeechAudio(messageId: string, blob: Blob) {
    stopSpeechPlayback();
    const objectUrl = URL.createObjectURL(blob);
    speechObjectUrlRef.current = objectUrl;
    const player = new Audio(objectUrl);
    speechAudioRef.current = player;
    player.onended = () => {
      if (speechAudioRef.current === player) {
        speechAudioRef.current = null;
        setPlayingSpeechMessageId(null);
        if (speechObjectUrlRef.current === objectUrl) {
          URL.revokeObjectURL(objectUrl);
          speechObjectUrlRef.current = null;
        }
      }
    };
    player.onerror = () => setSpeechNotice("Could not play the generated WAV audio.");
    try {
      await player.play();
      setPlayingSpeechMessageId(messageId);
      setSpeechNotice("");
    } catch {
      setSpeechNotice("Audio is ready. Select Play on the assistant reply to listen.");
    }
  }

  async function createSpeechReply(messageId: string, markdown: string) {
    const text = textForSpeech(markdown);
    if (!text) {
      setSpeechNotice("This reply has no speakable text outside code blocks.");
      return;
    }
    if (speechEngineRef.current === "browser") {
      if (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") {
        setSpeechNotice("Browser spoken replies are unavailable. Choose Speech service to use the configured server.");
        return;
      }
      stopSpeechPlayback();
      const chunks = browserSpeechChunks(text);
      const voice = window.speechSynthesis.getVoices().find((item) => item.voiceURI === browserSpeechVoiceRef.current);
      const speakNext = () => {
        const chunk = chunks.shift();
        if (!chunk) {
          browserUtteranceRef.current = null;
          setPlayingSpeechMessageId(null);
          return;
        }
        const utterance = new SpeechSynthesisUtterance(chunk);
        if (voice) utterance.voice = voice;
        utterance.lang = voice?.lang || navigator.language;
        utterance.onend = () => {
          if (browserUtteranceRef.current === utterance) speakNext();
        };
        utterance.onerror = (event) => {
          if (browserUtteranceRef.current !== utterance) return;
          browserUtteranceRef.current = null;
          setPlayingSpeechMessageId(null);
          setSpeechNotice(`Browser speech failed (${event.error}). Tap Speak reply to retry or choose Speech service.`);
        };
        browserUtteranceRef.current = utterance;
        setPlayingSpeechMessageId(messageId);
        setSpeechNotice("");
        try {
          window.speechSynthesis.speak(utterance);
        } catch (error) {
          browserUtteranceRef.current = null;
          setPlayingSpeechMessageId(null);
          setSpeechNotice(error instanceof Error ? `Browser speech failed: ${error.message}` : "Browser speech could not start.");
        }
      };
      speakNext();
      return;
    }
    if (speechSynthesisAbortRef.current) return;
    const controller = new AbortController();
    speechSynthesisAbortRef.current = controller;
    setSpeechBusyMessageId(messageId);
    setSpeechNotice("Generating spoken reply…");
    const voice = selectedSpeechVoiceRef.current;
    try {
      const blob = await synthesizeSpeech(text, voice, controller.signal);
      setSpeechAudio({ messageId, voice, blob });
      await playSpeechAudio(messageId, blob);
    } catch (error) {
      if (!controller.signal.aborted) setSpeechNotice(error instanceof Error ? error.message : "Speech synthesis failed");
    } finally {
      if (speechSynthesisAbortRef.current === controller) {
        speechSynthesisAbortRef.current = null;
        setSpeechBusyMessageId(null);
      }
    }
  }

  function speakCompletedReply(messageId: string, content: string) {
    if (speechRepliesEnabledRef.current) void createSpeechReply(messageId, content);
  }

  function handleSpeechMessage(messageId: string, content: string) {
    if (playingSpeechMessageId === messageId) {
      stopSpeechPlayback();
      return;
    }
    if (speechEngineRef.current === "service" && speechAudio?.messageId === messageId && speechAudio.voice === selectedSpeechVoiceRef.current) {
      void playSpeechAudio(messageId, speechAudio.blob);
      return;
    }
    void createSpeechReply(messageId, content);
  }

  function stopSpeechRecording() {
    if (browserDictationRef.current) {
      browserDictationRef.current.stop();
      setSpeechNotice("Finishing dictation…");
      return;
    }
    const recorder = speechRecorderRef.current;
    if (!recorder || recorder.state === "inactive") return;
    if (speechTimerRef.current !== null) window.clearTimeout(speechTimerRef.current);
    speechTimerRef.current = null;
    recorder.stop();
    setIsRecordingSpeech(false);
  }

  async function startSpeechRecording() {
    if (!window.isSecureContext) {
      setSpeechNotice("Microphone access requires HTTPS or localhost. Open the dashboard through its secure URL or an SSH tunnel.");
      return;
    }
    stopSpeechOutput();
    if (speechEngine === "browser") {
      const Recognition = browserRecognitionConstructor();
      if (!Recognition) {
        setSpeechNotice("Browser dictation is unavailable here. Use your keyboard microphone or choose Speech service.");
        return;
      }
      setIsStartingSpeech(true);
      setSpeechNotice("Waiting for microphone permission…");
      const prefix = input.trim();
      try {
        browserDictationRef.current = startBrowserDictation(new Recognition(), {
          language: navigator.language,
          onStart: () => {
            setIsStartingSpeech(false);
            setIsRecordingSpeech(true);
            setSpeechNotice("Listening live… select Stop when finished.");
          },
          onTranscript: (transcript) => {
            setInput([prefix, transcript].filter(Boolean).join("\n"));
          },
          onEnd: (hasTranscript) => {
            browserDictationRef.current = null;
            setIsStartingSpeech(false);
            setIsRecordingSpeech(false);
            setSpeechNotice(hasTranscript
              ? "Dictation ended. Review your message, then Send. Tap Talk to continue."
              : "Dictation ended without a transcript. Tap Talk to try again.");
          },
          onError: (message) => {
            browserDictationRef.current?.abort();
            browserDictationRef.current = null;
            setIsStartingSpeech(false);
            setIsRecordingSpeech(false);
            setSpeechNotice(message);
          },
        });
      } catch (error) {
        browserDictationRef.current = null;
        setIsStartingSpeech(false);
        setSpeechNotice(error instanceof Error ? `Browser dictation could not start: ${error.message}` : "Browser dictation could not start.");
      }
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setSpeechNotice("This browser does not support microphone recording.");
      return;
    }
    let acquiredStream: MediaStream | null = null;
    const lifecycle = speechLifecycleRef.current;
    setIsStartingSpeech(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (lifecycle !== speechLifecycleRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      acquiredStream = stream;
      const mime = recordingMimeType();
      const recorder = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 64_000 });
      speechStreamRef.current = stream;
      speechRecorderRef.current = recorder;
      speechChunksRef.current = [];
      speechRecordingBytesRef.current = 0;
      speechRecordingTooLargeRef.current = false;
      recorder.ondataavailable = (event) => {
        if (!event.data.size) return;
        speechRecordingBytesRef.current += event.data.size;
        if (speechRecordingBytesRef.current > MAX_SPEECH_RECORDING_BYTES) {
          speechRecordingTooLargeRef.current = true;
          setSpeechNotice("Recording exceeds the 8 MB limit. Shorten it and try again.");
          stopSpeechRecording();
          return;
        }
        speechChunksRef.current.push(event.data);
      };
      recorder.onstop = async () => {
        speechStreamRef.current?.getTracks().forEach((track) => track.stop());
        speechStreamRef.current = null;
        speechRecorderRef.current = null;
        const chunks = speechChunksRef.current;
        speechChunksRef.current = [];
        if (speechRecordingTooLargeRef.current) return;
        const blob = new Blob(chunks, { type: recorder.mimeType || mime || "audio/webm" });
        if (!blob.size) {
          setSpeechNotice("No microphone audio was recorded.");
          return;
        }
        setIsTranscribingSpeech(true);
        setSpeechNotice("Transcribing recording…");
        const controller = new AbortController();
        speechTranscriptionAbortRef.current = controller;
        try {
          const transcript = await transcribeSpeech(blob, controller.signal);
          if (!transcript.trim()) {
            setSpeechNotice("No speech was recognized. Try recording again.");
          } else {
            setInput((current) => current.trim() ? `${current.trim()}\n${transcript}` : transcript);
            setSpeechNotice("Transcript ready to review. Select Send when you are ready.");
            inputRef.current?.focus();
          }
        } catch (error) {
          if (!controller.signal.aborted) setSpeechNotice(error instanceof Error ? error.message : "Speech transcription failed");
        } finally {
          if (speechTranscriptionAbortRef.current === controller) speechTranscriptionAbortRef.current = null;
          setIsTranscribingSpeech(false);
        }
      };
      recorder.start(500);
      acquiredStream = null;
      setIsStartingSpeech(false);
      setIsRecordingSpeech(true);
      setSpeechNotice("Recording… up to 3 minutes. Select Stop to transcribe.");
      speechTimerRef.current = window.setTimeout(() => {
        setSpeechNotice("Recording limit reached; transcribing the recording.");
        stopSpeechRecording();
      }, MAX_SPEECH_RECORDING_MS);
    } catch (error) {
      acquiredStream?.getTracks().forEach((track) => track.stop());
      setIsStartingSpeech(false);
      setIsRecordingSpeech(false);
      speechRecorderRef.current = null;
      speechStreamRef.current = null;
      setSpeechNotice(error instanceof Error ? `Microphone unavailable: ${error.message}` : "Microphone access was denied or unavailable.");
    }
  }

  useEffect(() => {
    try {
      window.localStorage.setItem(SPEECH_REPLIES_STORAGE_KEY, String(speechRepliesEnabled));
      window.localStorage.setItem(SPEECH_VOICE_STORAGE_KEY, selectedSpeechVoice);
      window.localStorage.setItem(BROWSER_SPEECH_VOICE_STORAGE_KEY, browserSpeechVoice);
    } catch {
      // Voice preferences are optional; the speech tokens remain server-side.
    }
  }, [speechRepliesEnabled, selectedSpeechVoice, browserSpeechVoice]);

  useEffect(() => {
    setVoiceLoadError("");
    if (speechEngine === "browser") {
      if (!("speechSynthesis" in window)) return;
      const update = () => setBrowserVoices(window.speechSynthesis.getVoices());
      update();
      window.speechSynthesis.addEventListener("voiceschanged", update);
      return () => window.speechSynthesis.removeEventListener("voiceschanged", update);
    }
    let active = true;
    void fetchSpeechVoices().then((result) => {
      if (!active) return;
      setSpeechVoices(result.voices);
      if (result.warning) setSpeechNotice(result.warning);
      if (result.voices.length > 0 && !result.voices.some((voice) => voice.id === selectedSpeechVoiceRef.current)) {
        setSelectedSpeechVoice(result.voices[0].id);
      }
    }).catch((error) => {
      if (active) setVoiceLoadError(error instanceof Error ? error.message : "Speech services are not configured.");
    });
    return () => { active = false; };
  }, [speechEngine]);

  useEffect(() => {
    setIsStartingSpeech(false);
    setIsRecordingSpeech(false);
    setIsTranscribingSpeech(false);
    setSpeechBusyMessageId(null);
    setPlayingSpeechMessageId(null);
    setSpeechNotice("");
    return () => {
      speechLifecycleRef.current++;
      browserDictationRef.current?.abort();
      browserDictationRef.current = null;
      const utterance = browserUtteranceRef.current;
      if (utterance) {
        utterance.onend = null;
        utterance.onerror = null;
        browserUtteranceRef.current = null;
        window.speechSynthesis.cancel();
      }
      if (speechTimerRef.current !== null) window.clearTimeout(speechTimerRef.current);
      speechTimerRef.current = null;
      speechTranscriptionAbortRef.current?.abort();
      speechSynthesisAbortRef.current?.abort();
      speechSynthesisAbortRef.current = null;
      const recorder = speechRecorderRef.current;
      if (recorder && recorder.state !== "inactive") {
        recorder.onstop = null;
        recorder.stop();
      }
      speechStreamRef.current?.getTracks().forEach((track) => track.stop());
      const player = speechAudioRef.current;
      if (player) {
        player.onended = null;
        player.onerror = null;
        player.pause();
      }
      if (speechObjectUrlRef.current) URL.revokeObjectURL(speechObjectUrlRef.current);
      speechAudioRef.current = null;
      speechObjectUrlRef.current = null;
      speechRecorderRef.current = null;
      speechStreamRef.current = null;
    };
  }, [speechEngine]);

  useEffect(() => {
    void loadRemoteWorkbenchState().then((state) => {
      const remoteSessions = Array.isArray(state?.chat_sessions) ? state.chat_sessions as SavedChatSession[] : [];
      if (remoteSessions.length > 0) {
        setSavedSessions((current) => {
          const merged = [...remoteSessions, ...current.filter((item) => !remoteSessions.some((remote) => remote.id === item.id))]
            .sort((left, right) => right.updatedAt - left.updatedAt);
          persistSavedChatSessions(merged);
          return merged;
        });
      } else if (savedSessions.length > 0) {
        void saveRemoteWorkbenchField("chat_sessions", savedSessions);
      }
      remoteSessionsLoaded.current = true;
    });
  }, []);

  // Keep the current conversation in sessionStorage so a mid-turn reload
  // restores it. Local + synchronous, so it's safe to run on every message
  // change (streaming token). No setState here, so it never re-renders.
  useEffect(() => {
    try {
      if (messages.length === 0) {
        window.sessionStorage.removeItem(CHAT_SESSION_STORAGE_KEY);
      } else {
        window.sessionStorage.setItem(CHAT_SESSION_STORAGE_KEY, JSON.stringify(messages.slice(-100)));
      }
      window.sessionStorage.setItem(ACTIVE_CHAT_SESSION_KEY, activeSessionId);
    } catch (_error) {
      // Session storage can be unavailable in restricted browser contexts.
    }
  }, [activeSessionId, messages]);

  // Update the saved-chats list + remote copy only when the turn settles,
  // NOT on every streaming token. Persisting per token was hammering the
  // remote endpoint (a GET+PUT per token) and re-rendering the whole chat
  // twice per token.
  useEffect(() => {
    if (isThinking) return; // don't persist a half-streamed conversation
    try {
      if (messages.length === 0) return;
      const firstUserMessage = messages.find((message) => message.role === "user");
      const nextSession: SavedChatSession = {
        id: activeSessionId,
        title: firstUserMessage?.content.slice(0, 48) || "New chat",
        updatedAt: Date.now(),
        messages: messages.slice(-100),
      };
      setSavedSessions((currentSessions) => {
        const existing = currentSessions.find((session) => session.id === activeSessionId);
        const lastExisting = existing?.messages[existing.messages.length - 1];
        const lastNext = nextSession.messages[nextSession.messages.length - 1];
        // Skip the no-op re-render when the session content is unchanged.
        if (
          existing &&
          existing.messages.length === nextSession.messages.length &&
          lastExisting?.id === lastNext?.id &&
          lastExisting?.content === lastNext?.content
        ) {
          return currentSessions;
        }
        const nextSessions = [nextSession, ...currentSessions.filter((session) => session.id !== activeSessionId)]
          .sort((left, right) => right.updatedAt - left.updatedAt)
          .slice(0, 50);
        persistSavedChatSessions(nextSessions);
        if (remoteSessionsLoaded.current) void saveRemoteWorkbenchField("chat_sessions", nextSessions);
        return nextSessions;
      });
    } catch (_error) {
      // Session storage can be unavailable in restricted browser contexts.
    }
  }, [activeSessionId, messages, isThinking]);

  useEffect(() => {
    window.dispatchEvent(new Event(CHAT_SESSIONS_CHANGED_EVENT));
  }, [savedSessions]);

  useEffect(() => {
    function handleDocumentCreated(event: Event) {
      const detail = (event as CustomEvent<{ chatId: string }>).detail;
      if (detail?.chatId !== activeSessionId || messages.length > 0) return;
      setSavedSessions((current) => {
        if (current.some((session) => session.id === activeSessionId)) return current;
        const title = event.type === CANVAS_PROJECT_FILE_LINKED_EVENT ? "Project file chat" : "Document chat";
        const next = [{ id: activeSessionId, title, updatedAt: Date.now(), messages: [] }, ...current].slice(0, 50);
        persistSavedChatSessions(next);
        if (remoteSessionsLoaded.current) void saveRemoteWorkbenchField("chat_sessions", next);
        return next;
      });
    }
    window.addEventListener(CANVAS_DOCUMENT_CREATED_EVENT, handleDocumentCreated);
    window.addEventListener(CANVAS_PROJECT_FILE_LINKED_EVENT, handleDocumentCreated);
    return () => {
      window.removeEventListener(CANVAS_DOCUMENT_CREATED_EVENT, handleDocumentCreated);
      window.removeEventListener(CANVAS_PROJECT_FILE_LINKED_EVENT, handleDocumentCreated);
    };
  }, [activeSessionId, messages]);

  useEffect(() => {
    const handleLoad = (event: Event) => {
      if (isThinking) return;
      if (isStartingSpeech || isRecordingSpeech || isTranscribingSpeech) {
        setSpeechNotice("Finish dictation or transcription before loading another chat.");
        return;
      }
      const session = (event as CustomEvent<SavedChatSession>).detail;
      if (!session) return;
      speechSynthesisAbortRef.current?.abort();
      stopSpeechPlayback();
      setActiveSessionId(session.id);
      setOpenUIMode("auto");
      setLastTurnInputTokens(null);
      setGatewayContext(null);
      setMessages(session.messages);
      setInput("");
      setReasoningText("");
      setShowSavedChats(false);
    };
    window.addEventListener(LOAD_CHAT_SESSION_EVENT, handleLoad);
    return () => window.removeEventListener(LOAD_CHAT_SESSION_EVENT, handleLoad);
  }, [isThinking, isStartingSpeech, isRecordingSpeech, isTranscribingSpeech]);

  function handleNewChat() {
    if (isThinking || isStartingSpeech || isRecordingSpeech || isTranscribingSpeech) return;
    speechSynthesisAbortRef.current?.abort();
    stopSpeechPlayback();
    const nextId = createChatSessionId();
    setActiveSessionId(nextId);
    setOpenUIMode("auto");
    setLastTurnInputTokens(null);
    setGatewayContext(null);
    setMessages([]);
    setInput("");
    setReasoningText("");
    setSteerMessage(null);
    setShowSavedChats(false);
  }

  function handleLoadChat(session: SavedChatSession) {
    if (isThinking || isStartingSpeech || isRecordingSpeech || isTranscribingSpeech) return;
    speechSynthesisAbortRef.current?.abort();
    stopSpeechPlayback();
    setActiveSessionId(session.id);
    setOpenUIMode("auto");
    setLastTurnInputTokens(null);
    setGatewayContext(null);
    setMessages(session.messages);
    setInput("");
    setReasoningText("");
    setSteerMessage(null);
    setShowSavedChats(false);
  }

  async function watchLiveHermesTurn(chatId: string, run: ActiveHermesRun, signal: AbortSignal, speak?: (text: string, final: boolean) => void) {
    setLiveActivity({ chatId, enabled: true, running: true, startedAt: Date.now(), lastEventAt: null, turn: null, error: "" });
    setMessages((current) => {
      const next = [...current];
      if (!next.some((message) => message.id === run.userId)) next.push({ id: run.userId, role: "user", content: run.userText, timestamp: Date.now() });
      if (!next.some((message) => message.id === run.assistantId)) next.push({ id: run.assistantId, role: "assistant", content: "", timestamp: Date.now() });
      return next;
    });
    setReasoningText("Hermes is working...");
    const turn = await followHermesTurn(chatId, Number(run.runId.slice(5)) || 0, (current, hasEvents) => {
      if (hasEvents && !current.done) speak?.(current.text, false);
      setLiveActivity((previous) => previous?.chatId === chatId ? {
        ...previous,
        lastEventAt: hasEvents ? Date.now() : previous.lastEventAt,
        turn: current,
      } : previous);
      const toolCalls: ToolCallRecord[] = [
        ...current.tools.map((tool) => ({
          id: tool.id,
          name: tool.name,
          summary: tool.args.replace(/\s+/g, " ").slice(0, 90),
          args: tool.args,
          status: tool.status,
          output: tool.output,
          writes: tool.writes,
        })),
      ];
      patchMessage(run.assistantId, {
        content: current.text,
        reasoning: current.reasoning || undefined,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      });
      setReasoningText(current.status || (current.text ? "" : "Hermes is working..."));
      if (current.usage) {
        if (current.usage.inputTokens) setLastTurnInputTokens(current.usage.inputTokens);
        if (current.usage.contextMax > 0) {
          setGatewayContext({
            contextUsed: current.usage.contextUsed,
            contextMax: current.usage.contextMax,
            contextPercent: current.usage.contextPercent,
            source: "hermes",
            estimated: current.usage.estimated,
          });
        }
      }
    }, signal);
    const content = turn.outcome === "complete"
      ? turn.text || "(empty response)"
      : `${turn.text ? `${turn.text}\n\n` : ""}${turn.outcome === "interrupted" ? "⏹ Stopped." : `Hermes ${turn.outcome}: ${turn.error}`}`;
    patchMessage(run.assistantId, { content });
    setReasoningText("");
    if (stopRequestedRef.current) {
      setSteerMessage(turn.outcome === "interrupted" ? "Stopped." : "The turn ended; Stop did not report an interruption.");
    }
    if (turn.outcome === "complete") {
      setSteerMessage((current) => current === "Steer queued for the next tool step." ? "Steer delivered." : current);
      setFollowUps(buildFollowUps(content));
      if (speak) speak(turn.text, true);
      else speakCompletedReply(run.assistantId, content);
    } else if (speak && turn.outcome !== "interrupted") {
      liveRef.current?.silence();
      setSpeechNotice("Hermes could not finish the reply.");
    }
    saveActiveHermesRun(chatId, null);
  }

  async function watchHermesRun(client: HermesClient, sessionId: string, run: ActiveHermesRun, signal: AbortSignal) {
    if (run.runId.startsWith("live:")) return watchLiveHermesTurn(sessionId, run, signal);
    setMessages((current) => {
      const next = [...current];
      if (!next.some((message) => message.id === run.userId)) next.push({ id: run.userId, role: "user", content: run.userText, timestamp: Date.now() });
      if (!next.some((message) => message.id === run.assistantId)) next.push({ id: run.assistantId, role: "assistant", content: "", timestamp: Date.now() });
      return next;
    });
    setReasoningText("Hermes is working...");
    let streamedText = "";
    const result = await client.waitForRun(run.runId, {
      onDelta: (text) => {
        streamedText += text;
        patchMessage(run.assistantId, { content: streamedText });
      },
      onStatus: setReasoningText,
    }, signal);
    const answer = result.output || streamedText;
    if (typeof result.pending_steer === "string" && result.pending_steer.trim()) {
      setInput((current) => [result.pending_steer, current].filter(Boolean).join("\n\n"));
      setSteerMessage("Steer was not delivered. It is ready in the composer.");
    } else if (result.status === "completed") {
      setSteerMessage((current) => current === "Steer queued for the next tool step." ? "Steer delivered." : current);
    }
    const content = result.status === "completed"
      ? answer || "(empty response)"
      : `${answer ? `${answer}\n\n` : ""}Run ${result.status}${result.error ? `: ${result.error}` : ""}`;
    patchMessage(run.assistantId, { content });
    if (result.status === "completed") {
      setFollowUps(buildFollowUps(content));
      speakCompletedReply(run.assistantId, content);
    }
    saveActiveHermesRun(sessionId, null);
  }

  useEffect(() => {
    const run = loadActiveHermesRuns()[activeSessionId];
    if (!run) return;
    const client = new HermesClient({ baseUrl: "/hermes-gw", model: "hermes-agent" });
    const controller = new AbortController();
    abortRef.current = controller;
    setIsThinking(true);
    void watchHermesRun(client, activeSessionId, run, controller.signal)
      .catch((error) => {
        if (controller.signal.aborted) return;
        setLiveActivity((previous) => previous?.chatId === activeSessionId ? { ...previous, error: String(error) } : previous);
        if (/failed with (400|401|403|404|410)/.test(String(error))) {
          saveActiveHermesRun(activeSessionId, null);
          setSteerMessage(null);
          setReasoningText("The saved Hermes run is no longer available. Start a new chat or send a new message.");
          patchMessage(run.assistantId, { content: `Run unavailable: ${String(error)}` });
        } else {
          setReasoningText(`Connection lost: ${String(error)}. The run is still saved.`);
        }
      })
      .finally(() => {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setIsThinking(false);
        }
      });
    return () => controller.abort();
  }, [activeSessionId, providerConfig.kind, providerConfig.baseUrl, providerConfig.model]);

  async function handleSteer(text: string) {
    if (steerBusy) return;
    const run = loadActiveHermesRuns()[activeSessionId];
    if (!run) {
      setSteerMessage("Hermes is still starting. Your guidance is ready in the composer; try again once the turn starts.");
      return;
    }
    if (pendingAttachments.length || contextChips.length) {
      setSteerMessage("Guidance is text-only. Remove attachments and context, or wait until the current turn finishes.");
      return;
    }
    const endpoint = endpointFor(providerConfig);
    const client = new HermesClient({ baseUrl: endpoint.baseUrl, model: providerConfig.model, apiKey: endpoint.apiKey });
    setSteerBusy(true);
    setSteerMessage(null);
    try {
      if (run.runId.startsWith("live:")) {
        const result = await hermesLive.steer(activeSessionId, text);
        if (result.status !== "redirected") throw new Error("Hermes did not confirm an active-turn redirect.");
      } else {
        const result = await client.steerRun(run.runId, text);
        if (!result.accepted) throw new Error("Hermes did not accept the steer.");
      }
      const timestamp = Date.now();
      const guidance: ChatMessage = { id: `steer-${timestamp}`, role: "user", content: text, timestamp };
      setMessages((current) => {
        const index = current.findIndex((message) => message.id === run.assistantId);
        const next = [...current];
        next.splice(index < 0 ? next.length : index, 0, guidance);
        return next;
      });
      setInput((current) => current.trim() === text ? "" : current);
      setSteerMessage(run.runId.startsWith("live:") ? "Guidance sent to the current turn." : "Steer queued for the next tool step.");
    } catch (error) {
      setSteerMessage(`Steer not sent: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSteerBusy(false);
    }
  }

  // Auto-scroll follows the stream, but if the user scrolled up we leave
  // them alone and show a "jump to latest" pill instead (VS Code behavior).
  const nearBottomRef = useRef(true);
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (nearBottomRef.current) {
      node.scrollTop = node.scrollHeight;
    }
  }, [messages, isThinking, reasoningText]);

  function handleMessagesScroll() {
    const node = scrollRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    nearBottomRef.current = distance < 80;
    setShowJumpToBottom(!nearBottomRef.current);
  }

  function jumpToBottom() {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
    nearBottomRef.current = true;
    setShowJumpToBottom(false);
  }

  /** Update one message in place (streaming fills, tool cards, reasoning). */
  function patchMessage(id: string, patch: Partial<SavedChatMessage>) {
    setMessages((current) => current.map((message) => (message.id === id ? { ...message, ...patch } : message)));
  }

  const requestsTurn = subagentActivity?.chatId === activeSessionId ? subagentActivity.turn : null;
  const actualModel = requestsTurn?.model || (liveActivity?.chatId === activeSessionId ? liveActivity.turn?.model : "");
  const label = labelOverride ?? (actualModel ? `Hermes · ${actualModel}` : `Hermes tools · ${providerLabel(providerConfig)}`);

  async function sendMessage(overrideText?: string, mode = openUIMode, conversation?: LiveSpeech) {
    if (liveRef.current && !conversation) {
      setSpeechNotice("End live conversation before sending a typed message.");
      return;
    }
    const attachments = overrideText === undefined ? pendingAttachments : [];
    const rawText = (overrideText ?? input).trim() || (attachments.length > 0 ? "Please look at the attached files." : "");
    if (!rawText || steerBusy || uploadingCount > 0 || isStartingSpeech || isRecordingSpeech || isTranscribingSpeech) return;
    if (isThinking) {
      if (rawText.toLowerCase() === "/stop") {
        handleStop();
        setInput("");
      } else {
        await handleSteer(rawText);
      }
      return;
    }
    const previous = messages.flatMap(message => message.role === "user" || message.role === "assistant"
      ? [{ role: message.role, content: message.content }] : []);

    // A Hermes command can resolve to a prompt (skills, /plan, /queue, ...) that runs as a normal turn.
    let commandPrompt: string | null = null;
    const gatewayCommand = conversation ? null : parseGatewaySlashCommand(rawText);
    if (gatewayCommand) {
      setInput("");
      setFollowUps([]);
      setIsThinking(true);
      setLiveActivity(null);
      setReasoningText(`Running ${gatewayCommand.split(/\s/, 1)[0]} in Hermes...`);
      const reply = (content: string) => {
        const timestamp = Date.now();
        setMessages((current) => [
          ...current,
          { id: `user-${timestamp}`, role: "user", content: rawText, timestamp },
          { id: `assistant-${timestamp}`, role: "assistant", content, timestamp },
        ]);
      };
      try {
        await saveAgentProviderNow();
        const result = await hermesLive.command(activeSessionId, gatewayCommand, previous);
        if (result.type === "send") {
          commandPrompt = result.message;
          if (result.notice) setMenuNotice(result.notice);
        } else if (result.type === "prefill") {
          setInput(result.message);
          if (result.notice) setMenuNotice(result.notice);
        } else {
          const help = /^\/help\s*$/i.test(gatewayCommand) ? `\n\nWorkbench-only commands: /new, /clear, /stop, /provider` : "";
          // Hermes formats command output as fixed-width text tables.
          const body = result.output.includes("\n") ? `\`\`\`text\n${result.output}\n\`\`\`` : result.output;
          reply([body, result.warning ? `Warning: ${result.warning}` : ""].filter(Boolean).join("\n\n") + help);
        }
      } catch (error) {
        reply(`Gateway command failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        setIsThinking(false);
        setReasoningText("");
      }
      if (commandPrompt === null) return;
    }

    // Slash commands are handled locally and never reach the model.
    const slashReply = !conversation && commandPrompt === null
      ? handleSlashCommand(rawText, providerConfig, {
        clear: () => setMessages([]),
        newChat: handleNewChat,
        stop: handleStop,
      })
      : null;
    if (slashReply !== null) {
      setInput("");
      setFollowUps([]);
      if (!slashReply) return;
      setMessages((current) => [
        ...current,
        { id: `user-${Date.now()}`, role: "user", content: rawText, timestamp: Date.now() },
        { id: `assistant-${Date.now()}`, role: "assistant", content: slashReply, timestamp: Date.now() },
      ]);
      return;
    }

    // @-mention context: parse chips out of the text (e.g. "@board …",
    // "@file /path …") and merge with chips attached via the @ menu.
    const { chips: parsedChips, cleanText } = conversation ? { chips: [], cleanText: rawText } : parseContextChips(rawText);
    const attachmentChips: ContextChip[] = attachments.map((item) => ({
      kind: item.dataUrl ? "image" : "upload",
      label: item.name,
      value: item.path,
    }));
    const chips = [...contextChips, ...parsedChips, ...attachmentChips];
    const text = cleanText || rawText;
    const promptText = [canvasContextPrompt(canvasContext, activeSessionId, instructions), buildContextPrompt(chips), buildAttachmentPrompt(attachments), commandPrompt ?? text]
      .filter(Boolean)
      .join("\n\n");
    const images = attachments.flatMap((item) => (item.dataUrl ? [item.dataUrl] : []));

    const userMessage: ChatMessage = {
      id: `user-${Date.now()}`,
      role: "user",
      content: text,
      openUIMode: mode,
      timestamp: Date.now(),
      context: chips.length > 0 ? chips : undefined,
    };
    if (images.length > 0) imagesByMessage.current.set(userMessage.id, images);
    const history = [...messages, userMessage];
    setMessages(history);
    setOpenUIMode("auto");
    setInput("");
    setContextChips([]);
    setPendingAttachments([]);
    setFollowUps([]);
    setLastTurnInputTokens(null);
    setGatewayContext(null);
    setIsThinking(true);
    setLiveActivity(null);
    setReasoningText("");
    setSteerMessage(null);
    stopRequestedRef.current = false;
    lastUserTextRef.current = promptText;
    const speak = conversation?.beginReply();

    // The Stop button aborts the in-flight request (and any pending awaits).
    const abortController = new AbortController();
    abortRef.current = abortController;
    const signal = abortController.signal;

    try {
      await saveAgentProviderNow();
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const assistantId = `assistant-${Date.now()}`;
      setMessages((current) => [
        ...current,
        { id: assistantId, role: "assistant", content: "", timestamp: Date.now() },
      ]);
      const started = await hermesLive.prompt(activeSessionId, withOpenUI(promptText, mode), images, previous);
      const run = { runId: `live:${started.cursor}`, assistantId, userId: userMessage.id, userText: text };
      saveActiveHermesRun(activeSessionId, run);
      if (stopRequestedRef.current) handleStop();
      await watchLiveHermesTurn(activeSessionId, run, signal, speak);
    } catch (error) {
      if (conversation && liveRef.current === conversation) {
        conversation.silence();
        setSpeechNotice("Hermes request failed.");
      }
      const aborted =
        signal.aborted || (error instanceof DOMException && error.name === "AbortError");
      const message = error instanceof Error ? error.message : String(error);
      if (!aborted) {
        setLiveActivity((previous) => ({
          chatId: activeSessionId, enabled: true, running: false,
          startedAt: previous?.chatId === activeSessionId ? previous.startedAt : null,
          lastEventAt: previous?.chatId === activeSessionId ? previous.lastEventAt : null,
          turn: previous?.chatId === activeSessionId ? previous.turn : null,
          error: message,
        }));
      }
      const errorContent = aborted
        ? "⏹ Stopped by user."
        : `⚠ Agent error: ${message}`;
      setMessages((current) => {
        const last = current[current.length - 1];
        // If a streaming bubble was seeded but never filled, replace it with
        // the error instead of appending a second assistant message.
        if (last && last.role === "assistant" && last.content === "") {
          return current.map((m) => (m.id === last.id ? { ...m, content: errorContent } : m));
        }
        return [
          ...current,
          { id: `error-${Date.now()}`, role: "assistant", content: errorContent, timestamp: Date.now() },
        ];
      });
    } finally {
      abortRef.current = null;
      setIsThinking(false);
      setReasoningText("");
      setMessages((current) =>
        current.map((message) =>
          message.toolCalls?.some((call) => call.status === "pending")
            ? {
                ...message,
                toolCalls: message.toolCalls.map((call) =>
                  call.status === "pending" ? { ...call, status: "denied" as const } : call,
                ),
              }
            : message,
        ),
      );
    }
  }

  /** Regenerate the last assistant answer (VS Code "regenerate" action). */
  function handleRegenerate() {
    if (isThinking) return;
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    if (!lastUser) return;
    // Drop the trailing assistant turn(s) and re-run the last user request.
    let cut = messages.length;
    while (cut > 0 && messages[cut - 1].role !== "user") cut -= 1;
    setMessages(messages.slice(0, cut));
    void sendMessage(lastUser.content, lastUser.openUIMode ?? "auto");
  }

  /** Copy a message's content to the clipboard. */
  async function handleCopyMessage(message: ChatMessage) {
    await copyText(message.content);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (handleSlashKeyDown(event)) return;
    if (handleMentionKeyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendMessage();
    }
  }

  return (
    <section className="agent-chat" aria-label="Agent chat">
      <header className="agent-chat-header">
        <div className="agent-chat-title">
          <h3>Chat</h3>
          <span className="agent-chat-provider" title="Live provider — switch it in Agent Workbench">
            {label}
          </span>
        </div>
        <div className="agent-chat-controls">
          {gatewayContext ? (
              <span
                className={`context-meter context-meter-${gatewayContext.contextPercent < 50 ? "ok" : gatewayContext.contextPercent < 70 ? "warn" : "high"}`}
                aria-label={`${gatewayContext.estimated ? "Estimated " : ""}gateway context: ${gatewayContext.contextUsed.toLocaleString()} of ${gatewayContext.contextMax.toLocaleString()} tokens`}
                title={`Hermes context (${gatewayContext.source}): ${formatTokenCount(gatewayContext.contextUsed)} of ${formatTokenCount(gatewayContext.contextMax)} tokens.`}
              >
                <span className="context-meter-bar" aria-hidden="true">
                  <span className="context-meter-fill" style={{ width: `${gatewayContext.contextPercent}%` }} />
                </span>
                <span className="context-meter-label">
                  {gatewayContext.estimated ? "~" : ""}{formatTokenCount(gatewayContext.contextUsed)}/{formatTokenCount(gatewayContext.contextMax)}
                </span>
              </span>
            ) : lastTurnInputTokens !== null ? (
              <span
                className="context-meter"
                aria-label={`Last turn input: ${lastTurnInputTokens.toLocaleString()} tokens`}
                title="Prompt-token usage reported by Hermes for the last completed turn; it may aggregate multiple model calls and is not current context-window occupancy."
              >
                <span className="context-meter-label">Turn input {formatTokenCount(lastTurnInputTokens)}</span>
              </span>
            ) : (
              <span
                className="context-meter"
                aria-label={`Approximate visible conversation: ${estimatedTokens.toLocaleString()} tokens`}
                title="Approximate token count for visible conversation text only. It excludes Hermes system instructions, tools, skills, memory, and other gateway context."
              >
                <span className="context-meter-label">Visible ~{formatTokenCount(estimatedTokens)}</span>
              </span>
          )}
          <div className="agent-chat-actions">
            <button className="btn secondary small" type="button" onClick={handleNewChat} disabled={isThinking || isStartingSpeech || isRecordingSpeech || isTranscribingSpeech}>
              New chat
            </button>
            <button className="btn secondary small" type="button" disabled={isStartingSpeech || isRecordingSpeech || isTranscribingSpeech} onClick={() => setShowSavedChats((visible) => !visible)}>
              Load chat
            </button>
            <button
              className="agent-chat-icon-btn"
              type="button"
              title="Clear conversation"
              aria-label="Clear conversation"
              disabled={isStartingSpeech || isRecordingSpeech || isTranscribingSpeech}
              onClick={() => setMessages([])}
            >
              <Icon name="x" size={15} />
            </button>
          </div>
        </div>
      </header>
      {showSavedChats && (
        <div className="saved-chat-list" aria-label="Saved chats">
          {savedSessions.length === 0 ? (
            <span className="muted small">No saved chats yet.</span>
          ) : (
            savedSessions.map((session) => (
              <button
                className={`saved-chat-item ${session.id === activeSessionId ? "active" : ""}`}
                type="button"
                key={session.id}
                onClick={() => handleLoadChat(session)}
              >
                <strong>{session.title}</strong>
                <span>{new Date(session.updatedAt).toLocaleString()}</span>
              </button>
            ))
          )}
        </div>
      )}

      <div className="agent-chat-messages" ref={scrollRef} role="log" aria-label="Chat messages" onScroll={handleMessagesScroll}>
        {messages.length === 0 && !isThinking ? (
          <div className="chat-empty">
            <h2>What are we working on?</h2>
            <p>Ask a question, explore an idea, or build something.</p>
            <p className="chat-empty-hint">
              Type <code>/</code> for commands or <code>@</code> to add context.
              {mobileChat ? " Paste or attach files for context." : " Open a tool in the canvas when you need more room."}
            </p>
            {!mobileChat && !canvasContext && onSetup && <button className="canvas-trigger" type="button" onClick={onSetup}>Set up Workbench</button>}
          </div>
        ) : (
          messages.map((message, index) => {
            const isLastAssistant =
              message.role === "assistant" &&
              index === messages.map((m) => m.role).lastIndexOf("assistant");
            const live = message.role === "assistant" && isThinking && index === messages.length - 1;
            const showThinking =
              live && !message.content && !message.toolCalls?.length;
            return (
              <div key={message.id} className={`chat-msg chat-msg-${message.role}`}>
                <div className="chat-msg-meta">
                  <span className="chat-msg-role">{message.role === "user" ? "You" : "Agent"}</span>
                  {message.timestamp ? <span className="chat-msg-time">{formatTime(message.timestamp)}</span> : null}
                </div>
                {message.context && message.context.length > 0 ? (
                  <div className="context-chips" aria-label="Attached context">
                    {message.context.map((chip, chipIndex) => (
                      <span key={`${chip.kind}-${chipIndex}`} className={`context-chip context-chip-${chip.kind}`}>
                        <Icon name={chipIcon(chip.kind)} size={13} />
                        {chip.label}
                      </span>
                    ))}
                  </div>
                ) : null}
                {imagesByMessage.current.get(message.id)?.length ? (
                  <div className="chat-msg-images">
                    {imagesByMessage.current.get(message.id)!.map((url, imageIndex) => (
                      <img key={imageIndex} src={url} alt={`Attached image ${imageIndex + 1}`} />
                    ))}
                  </div>
                ) : null}
                {message.toolCalls?.length || message.reasoning ? (
                  <details className="turn-activity reasoning-block" open={live}>
                    <summary>
                      Turn activity{message.toolCalls?.length ? ` · ${message.toolCalls.length} tool${message.toolCalls.length === 1 ? "" : "s"}` : ""}
                    </summary>
                    {message.toolCalls?.length ? (
                      <div className="tool-cards">
                        {message.toolCalls.map((call) => (
                          <ToolCallCard
                            key={call.id}
                            call={call}
                            live={live}
                          />
                        ))}
                      </div>
                    ) : null}
                    {message.reasoning ? (
                      <details className="reasoning-block">
                        <summary>Thinking</summary>
                        <div className="reasoning-content md">
                          <Markdown content={message.reasoning} />
                        </div>
                      </details>
                    ) : null}
                  </details>
                ) : null}
                {message.toolCalls?.length ? <TurnWrites calls={message.toolCalls} workspaceRoot={workspaceRoot} onReviewFile={onReviewFile} /> : null}
                {message.content || showThinking ? (
                  <div className="chat-msg-content md">
                    {showThinking ? (
                      <span className="thinking">{reasoningText || "Thinking…"}</span>
                    ) : (
                      <Markdown
                        content={message.content}
                        renderOpenUI={message.role === "assistant"}
                        isStreaming={isThinking && isLastAssistant}
                        onOpenUIAction={(event, source, state) => {
                          const draft = openUIActionDraft(event, source, state);
                          if (draft === null) {
                            setMenuNotice("This visual action is not available in chat.");
                            return;
                          }
                          setInput((current) => [current.trim(), draft].filter(Boolean).join("\n\n"));
                          setMenuNotice(`${event.formName ? "Form response" : "Response"} added to the composer. Review it before sending.`);
                          inputRef.current?.focus();
                        }}
                      />
                    )}
                  </div>
                ) : null}
                <div className="chat-msg-actions">
                  <button
                    className="chat-msg-action"
                    type="button"
                    title="Copy message"
                    aria-label="Copy message"
                    onClick={() => void handleCopyMessage(message)}
                  >
                    ⧉
                  </button>
                  {message.role === "assistant" && message.content && !showThinking ? (
                    <button
                      className="chat-msg-action"
                      type="button"
                      title={playingSpeechMessageId === message.id ? "Stop spoken reply" : speechEngine === "service" && speechAudio?.messageId === message.id ? "Play spoken reply" : "Speak reply"}
                      aria-label={playingSpeechMessageId === message.id ? "Stop spoken reply" : speechEngine === "service" && speechAudio?.messageId === message.id ? "Play spoken reply" : "Speak reply"}
                      disabled={live || speechBusyMessageId === message.id}
                      onClick={() => {
                        if (playingSpeechMessageId === message.id) stopSpeechPlayback();
                        else void handleSpeechMessage(message.id, message.content);
                      }}
                    >
                      <Icon name={playingSpeechMessageId === message.id ? "stop" : speechEngine === "service" && speechAudio?.messageId === message.id ? "play" : "speaker"} size={14} />
                    </button>
                  ) : null}
                  {isLastAssistant && !isThinking && !live ? (
                    <button
                      className="chat-msg-action"
                      type="button"
                      title="Regenerate response"
                      aria-label="Regenerate response"
                      onClick={handleRegenerate}
                    >
                      ↻
                    </button>
                  ) : null}
                  {message.role === "assistant" ? (
                    <>
                      <button className="chat-msg-action" type="button" title="Good response" aria-label="Good response">
                        👍
                      </button>
                      <button className="chat-msg-action" type="button" title="Bad response" aria-label="Bad response">
                        👎
                      </button>
                    </>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
        {isThinking && !(messages.length > 0 && messages[messages.length - 1].role === "assistant") ? (
          <div className="chat-msg chat-msg-assistant">
            <div className="chat-msg-meta">
              <span className="chat-msg-role">Agent</span>
            </div>
            <p className="chat-msg-content thinking">{reasoningText || "Thinking…"}</p>
          </div>
        ) : null}
        {followUps.length > 0 && !isThinking ? (
          <div className="follow-ups" aria-label="Suggested follow-ups">
            {followUps.map((suggestion) => (
              <button key={suggestion} className="follow-up-chip" type="button" onClick={() => void sendMessage(suggestion)}>
                {suggestion}
              </button>
            ))}
          </div>
        ) : null}
        {showJumpToBottom ? (
          <button className="jump-to-bottom" type="button" onClick={jumpToBottom} title="Jump to latest message" aria-label="Jump to latest message">
            ↓
          </button>
        ) : null}
      </div>

      {requestsTurn?.warnings.map(warning =>
        <div className="document-error" role="alert" key={warning}>{warning}</div>)}
      {[...(requestsTurn?.inputs ?? []), ...(requestsTurn?.approvals ?? []).map(approval => ({
        id: approval.id, method: "approval", params: { command: approval.command,
          description: approval.description, choices: approval.choices, tool_name: approval.toolName },
      }))].map(request =>
        <HermesRequestCard key={`${activeSessionId}-${request.id}`} chatId={activeSessionId} request={request}
          onAnswered={(id, decision) => {
            if (decision) setMenuNotice(decision);
            setSubagentActivity(current => current?.chatId === activeSessionId
            ? { ...current, turn: { ...current.turn, inputs: current.turn.inputs.filter(input => input.id !== id),
              approvals: current.turn.approvals.filter(approval => approval.id !== id) } } : current);
          }} />)}
      {menuNotice && (
        <div className="slash-menu-notice" role="status">
          {menuNotice}
          <button className="slash-menu-notice-close" type="button" onClick={() => setMenuNotice(null)} aria-label="Dismiss notice">
            <Icon name="x" size={12} />
          </button>
        </div>
      )}
      <div className="agent-chat-input-row">
        {(canvasSyncError || voiceLoadError) && <details className="service-issues">
          <summary>Service issues · {[canvasSyncError && "Workspace", voiceLoadError && "Voices"].filter(Boolean).join(", ")} · Details</summary>
          {canvasSyncError && <p>Check the companion service. Sync retries automatically. {canvasSyncError} <button className="btn secondary small" type="button" onClick={onRetryServices}>Retry configuration</button></p>}
          {voiceLoadError && <p>{voiceLoadError} <button className="btn secondary small" type="button" onClick={() => void refreshSpeechVoices()}>Retry voices</button></p>}
        </details>}
        {canvasNoticeError && <div className="document-error" role="alert">{canvasNoticeError}</div>}
        {canvasNotice && canvasNotice.length > 0 && <div role="status" style={{ maxHeight: "20vh", overflowY: "auto" }}>
          {canvasNotice.length > 1 && <div className="document-meta">{canvasNotice.length} new Canvas items</div>}
          {canvasNotice.map((item) => (
            <div key={item.id} className="document-meta">
              Created {item.title}. <button type="button" className="document-refresh" aria-label={`Open ${item.title} in Canvas`} onClick={() => onOpenCanvasItem?.(item.id)} disabled={mobileChat}>{mobileChat ? "Open Canvas on desktop" : "Open in Canvas"}</button>
            </div>
          ))}
        </div>}
        {canvasContext && <div className="document-meta" role="status">
          Canvas context: {canvasContext.space}{canvasContext.detail ? ` · ${canvasContext.detail}` : ""}{canvasContext.dirty ? " · unsaved" : ""}
          {!canvasContext.detail && !canvasContext.documentId ? " · workspace name only" : ""}
          {canvasContext.documentId && " · editing uses Hermes Workbench tools"}
        </div>}
        {project && <ProjectInstructions key={project} project={project} onChange={setRules} />}
        {steerMessage && <p className="agent-chat-steer-status" role="status">{steerMessage}</p>}
        {slashMenuOpen && (
          <div className="slash-menu" role="listbox" aria-label="Slash commands" ref={menuRef}>
            {visibleSlashItems.map((item, index) => (
              <button
                key={`${item.kind}-${item.label}`}
                type="button"
                role="option"
                aria-selected={index === menuIndex}
                className={`slash-menu-item ${item.kind} ${index === menuIndex ? "active" : ""}`}
                onMouseEnter={() => setMenuIndex(index)}
                onClick={() => applySlashItem(item)}
              >
                <span className="slash-menu-label">{item.label}</span>
                <span className="slash-menu-desc">{item.description}</span>
              </button>
            ))}
            <div className="slash-menu-hint">↑↓ navigate · Tab/Enter select · Esc close</div>
          </div>
        )}
        {mentionMenuOpen && (
          <MentionMenu
            items={visibleMentionItems}
            index={mentionIndex}
            onHover={setMentionIndex}
            onSelect={applyMentionItem}
          />
        )}
        <div
          className="agent-chat-input-shell"
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes("Files")) event.preventDefault();
          }}
          onDrop={handleDrop}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              void addFiles(Array.from(event.target.files ?? []));
              event.target.value = "";
            }}
          />
          {pendingAttachments.length > 0 || uploadingCount > 0 ? (
            <div className="context-chips context-chips-input" aria-label="Uploaded files">
              {pendingAttachments.map((item, itemIndex) => (
                <span key={item.path} className={`context-chip context-chip-${item.dataUrl ? "image" : "upload"}`} title={item.path}>
                  {item.dataUrl ? (
                    <img className="context-chip-thumb" src={item.dataUrl} alt="" />
                  ) : (
                    <Icon name="file" size={13} />
                  )}
                  {item.name}
                  <button
                    type="button"
                    className="context-chip-remove"
                    aria-label={`Remove ${item.name}`}
                    onClick={() => setPendingAttachments((current) => current.filter((_, i) => i !== itemIndex))}
                  >
                    <Icon name="x" size={11} />
                  </button>
                </span>
              ))}
              {uploadingCount > 0 ? <span className="context-chip">Uploading {uploadingCount}…</span> : null}
            </div>
          ) : null}
          {contextChips.length > 0 ? (
            <div className="context-chips context-chips-input" aria-label="Attached context">
              {contextChips.map((chip, chipIndex) => (
                <span key={`${chip.kind}-${chipIndex}`} className={`context-chip context-chip-${chip.kind}`}>
                  <Icon name={chipIcon(chip.kind)} size={13} />
                  {chip.label}
                  <button
                    type="button"
                    className="context-chip-remove"
                    aria-label={`Remove ${chip.label}`}
                    onClick={() =>
                      setContextChips((current) => current.filter((_, i) => i !== chipIndex))
                    }
                  >
                    <Icon name="x" size={11} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          <textarea
            ref={inputRef}
            className="agent-chat-input"
            rows={2}
            placeholder={isThinking ? "Guide the running agent…" : mobileChat ? "Message the agent…" : "Message the agent, @ for context or / for commands…"}
            title="Enter to send, Shift+Enter for a new line"
            value={input}
            readOnly={live || (speechEngine === "browser" && (isStartingSpeech || isRecordingSpeech))}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            aria-label="Agent chat input"
          />
          <div className="agent-chat-input-toolbar">
            <button
              className="agent-chat-add-context"
              type="button"
              title="Add context or upload files (@)"
              aria-label="Add context"
              disabled={live || isStartingSpeech || isRecordingSpeech}
              onClick={() => {
                setInput((current) => current.replace(/@([^\s@]*)$/, "") + "@");
                inputRef.current?.focus();
              }}
            >
              +
            </button>
            <ModelPicker models={menuModels} />
            <select
              className="chat-picker-btn"
              aria-label="OpenUI for this message"
              title="Auto suggests the OpenUI skill when useful. On includes full instructions. Off adds nothing. Resets after sending."
              value={openUIMode}
              disabled={isThinking}
              onChange={(event) => {
                const mode = event.currentTarget.value;
                if (mode === "auto" || mode === "on" || mode === "off") setOpenUIMode(mode);
              }}
            >
              <option value="auto">OpenUI: Auto</option>
              <option value="on">OpenUI: On</option>
              <option value="off">OpenUI: Off</option>
            </select>
            <span className="agent-chat-input-toolbar-spacer" />
            {isThinking && (
              <button
                className="agent-chat-stop"
                type="button"
                onClick={handleStop}
                title="Stop the current agent turn"
                aria-label="Stop agent"
              >
                ■ Stop
              </button>
            )}
            <button
              className="agent-chat-send"
              type="button"
              onClick={() => void sendMessage()}
              disabled={(!input.trim() && pendingAttachments.length === 0) || steerBusy || uploadingCount > 0 || isStartingSpeech || isRecordingSpeech || isTranscribingSpeech}
              aria-label={isThinking ? "Send guidance" : "Send message"}
              title={isThinking ? "Redirect the current turn with this guidance" : "Send message"}
            >
              {isThinking ? <Icon name="bolt" size={16} /> : "↑"}
            </button>
          </div>
          <div className="agent-chat-speech-controls" aria-label="Voice chat controls">
            {live && !handsFree ? <button
              className={`agent-chat-speech-mic hold-to-talk${holdingMic ? " recording" : ""}`}
              type="button"
              disabled={!liveReady}
              aria-label="Hold to talk"
              aria-pressed={holdingMic}
              title="Hold to unmute and stream. Release to mute. Keyboard: hold Space or Enter while focused."
              onPointerDown={event => {
                if (!event.isPrimary || event.button !== 0) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                holdMic(event.pointerId);
              }}
              onPointerUp={event => releaseMic(event.pointerId)}
              onPointerCancel={event => releaseMic(event.pointerId)}
              onLostPointerCapture={event => releaseMic(event.pointerId)}
              onContextMenu={event => event.preventDefault()}
              onKeyDown={event => {
                if (event.key !== " " && event.key !== "Enter") return;
                event.preventDefault();
                if (!event.repeat) holdMic(event.key);
              }}
              onKeyUp={event => releaseMic(event.key)}
              onBlur={() => releaseMic()}
            >
              <Icon name="microphone" size={15} />
              {holdingMic ? "Mic on · Release to mute" : "Muted · Hold to talk"}
            </button> : <button
              className={`agent-chat-speech-mic${isRecordingSpeech ? " recording" : ""}`}
              type="button"
              disabled={live || !window.isSecureContext || isStartingSpeech || (isThinking && !isRecordingSpeech) || isTranscribingSpeech}
              title={!window.isSecureContext ? "Microphone access requires HTTPS or localhost" : isRecordingSpeech ? "Stop dictation" : speechEngine === "browser" ? "Start live browser dictation" : "Record up to 3 minutes"}
              aria-label={isRecordingSpeech ? "Stop dictation" : "Start microphone recording"}
              onClick={() => isRecordingSpeech ? stopSpeechRecording() : void startSpeechRecording()}
            >
              <Icon name={isRecordingSpeech ? "stop" : "microphone"} size={15} />
              <span>{isStartingSpeech ? "Starting…" : isRecordingSpeech ? "Stop" : "Talk"}</span>
            </button>}
            {(!mobileChat || voiceSettings || live) && <button
              className={`agent-chat-speech-mic${live ? " recording" : ""}`}
              type="button"
              aria-pressed={live}
              title="Uses configured speech services, automatically sends speech to Hermes and reads replies aloud"
              disabled={!live && (!window.isSecureContext || isThinking || isStartingSpeech || isRecordingSpeech || isTranscribingSpeech || !!input.trim() || !!pendingAttachments.length || !!uploadingCount || !!contextChips.length)}
              onClick={() => live ? endLive() : void startLive()}
            >
              {live ? "End live" : handsFree ? "Live · auto-send" : "Live · push to talk"}
            </button>}
            <button className="agent-chat-speech-mic" type="button" disabled={live} aria-expanded={voiceSettings} onClick={() => setVoiceSettings(!voiceSettings)}>
              Voice settings{speechRepliesEnabled ? " · auto" : ""}
            </button>
            {repository && !voiceSettings && <span className="composer-repo" title={`Viewing ${repository.path} · ${repository.branch || "detached HEAD"}`}>
              <Icon name="branch" size={13} /> {repository.path.split("/").pop()} · {repository.branch || "detached HEAD"}
            </span>}
            {voiceSettings && <>
            <label className="agent-chat-speech-toggle">
              <input type="checkbox" checked={handsFree} onChange={event => setHandsFree(event.target.checked)} />
              <span>Hands-free Live</span>
            </label>
            <label className="agent-chat-voice-select-label">
              <span>Speech</span>
              <select aria-label="Speech engine" value={speechEngine} disabled={isStartingSpeech || isRecordingSpeech || isTranscribingSpeech} onChange={(event) => {
                if (event.target.value === "browser" || event.target.value === "service") setSpeechEngineOverride(event.target.value);
              }}>
                <option value="browser">Browser</option>
                <option value="service">Speech service</option>
              </select>
            </label>
            <label className="agent-chat-voice-select-label" title="Voice for spoken replies">
              <span>Voice</span>
              {speechEngine === "browser" ? (
                <select aria-label="Spoken reply voice" value={browserSpeechVoice} onChange={(event) => setBrowserSpeechVoice(event.target.value)}>
                  <option value="">System default</option>
                  {browserVoices.map((voice) => <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name} ({voice.lang})</option>)}
                </select>
              ) : <select aria-label="Spoken reply voice" value={selectedSpeechVoice} onChange={(event) => setSelectedSpeechVoice(event.target.value)}>
                {speechVoices.length > 0
                  ? speechVoices.map((voice) => <option key={voice.id} value={voice.id}>{voice.label}</option>)
                  : <option value={selectedSpeechVoice}>{selectedSpeechVoice} (not listed)</option>}
              </select>}
            </label>
            <label className="agent-chat-speech-toggle" title="Automatically speak completed assistant replies">
              <input type="checkbox" checked={speechRepliesEnabled} onChange={(event) => {
                setSpeechRepliesEnabled(event.target.checked);
                if (!event.target.checked) {
                  speechSynthesisAbortRef.current?.abort();
                  stopSpeechPlayback();
                }
              }} />
              <Icon name="speaker" size={14} />
              <span>Speak replies</span>
            </label>
            <button className="agent-chat-speech-refresh" type="button" title="Reload available voices" aria-label="Reload speech voices" onClick={() => void refreshSpeechVoices()}>
              <Icon name="refresh" size={14} />
            </button>
            </>}
            {(playingSpeechMessageId || speechBusyMessageId) && <button className="agent-chat-speech-refresh" type="button" title="Stop spoken reply" aria-label="Stop spoken reply" onClick={stopSpeechOutput}><Icon name="stop" size={14} /></button>}
          </div>
          {speechEngine === "browser" && <div className="agent-chat-speech-notice">
            {browserRecognitionConstructor()
              ? "Browser speech may use online services."
              : "Browser dictation is unavailable. Use your keyboard microphone or choose Speech service."}
          </div>}
          {!window.isSecureContext && <div className="agent-chat-speech-notice" role="status">Microphone access requires HTTPS or localhost.</div>}
          {speechNotice && <div className="agent-chat-speech-notice" role="status">{speechNotice}</div>}
        </div>
      </div>
    </section>
  );
}

function ProjectInstructions({ project, onChange }: {
  project: string;
  onChange: (rules: { project: string; text: string }) => void;
}) {
  const key = `workbench.instructions:${project}`;
  const dialog = useRef<HTMLDialogElement>(null);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    try {
      const text = localStorage.getItem(key) ?? "";
      setSaved(text);
      onChange({ project, text });
    } catch {
      onChange({ project, text: "" });
      setError("Could not load project instructions.");
    }
  }, [key, project, onChange]);
  return <>
    <button className="document-refresh" type="button" onClick={() => dialog.current?.showModal()}>
      Project instructions: {project}{saved && " · included"}
    </button>
    {error && <span role="alert">{error}</span>}
    <dialog className="command-dialog" ref={dialog} aria-label="Project instructions" onClose={() => dialog.current?.querySelector("form")?.reset()}>
      <form onSubmit={(event) => {
        event.preventDefault();
        const text = String(new FormData(event.currentTarget).get("rules") ?? "").trim();
        try {
          if (text) localStorage.setItem(key, text);
          else localStorage.removeItem(key);
          onChange({ project, text });
          setSaved(text);
          setError("");
          dialog.current?.close();
        } catch {
          setError("Cannot save instructions. Check browser storage.");
        }
      }}>
        <strong>Instructions for {project}</strong>
        <p>Stored in this browser and sent to the selected model with this project's visible Canvas context. Leave blank to remove.</p>
        <textarea name="rules" aria-label="Instructions" className="agent-chat-input" rows={5} maxLength={4000} defaultValue={saved} />
        {error && <p role="alert">{error}</p>}
        <button className="btn" type="submit">Save instructions</button>
        <button className="btn secondary" type="button" onClick={() => dialog.current?.close()}>Cancel</button>
      </form>
    </dialog>
  </>;
}
