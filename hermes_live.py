"""Live Hermes sessions for Workbench chats over the private ``hermes serve`` WebSocket.

Each Workbench chat keeps one long-lived Hermes session (and agent) open here, the way the
messaging gateway keeps a Discord channel's agent cached: turns, slash commands, approvals and
interrupts all reach the same in-memory agent. The browser talks to this hub over plain HTTP
(long-polled events); the WebSocket token never leaves the companion.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

logger = logging.getLogger(__name__)

_DEFAULT_WS_URL = "ws://127.0.0.1:9119/api/ws"
_CHAT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,110}$")
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_COMMAND_RE = re.compile(r"^/([A-Za-z0-9][A-Za-z0-9_.:-]{0,63})(?:\s+(.*))?$", re.DOTALL)
_DATA_URL_RE = re.compile(r"^data:(image/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$", re.IGNORECASE)
_MAX_COMMAND_CHARS = 4000
_MAX_PROMPT_CHARS = 200_000
_MAX_IMAGES = 8
_MAX_EVENTS = 4000
_SESSION_NOT_FOUND = 4007
_USE_COMMAND_DISPATCH = 4018
_APPROVAL_CHOICES = {"once", "session", "always", "deny"}
_VALUE_REQUESTS = {"sudo", "secret", "vault.unlock_prompt", "vault.save_login", "vault.code", "display.install.sudo"}
_INTERACTIVE_REQUESTS = {"clarify", "setup_choose", *_VALUE_REQUESTS}
# Hermes events the Workbench renders; everything else (skins, pets, ...) is dropped.
_FORWARDED_EVENTS = {
    "message.start", "message.delta", "message.interim", "message.complete",
    "reasoning.delta", "reasoning.available", "thinking.delta",
    "tool.start", "tool.complete", "tool.generating",
    "status.update", "session.usage", "session.info", "session.title", "error", "request.cancel",
    "subagent.spawn_requested", "subagent.start", "subagent.progress",
    "subagent.thinking", "subagent.tool", "subagent.complete",
}


class HermesLiveError(ValueError):
    """A safe, user-facing failure from the live Hermes bridge."""

    def __init__(self, message: str, code: int | None = None, reason: str | None = None):
        super().__init__(message)
        self.code = code
        self.reason = reason


def _validate_history(messages: list[dict] | None) -> None:
    if messages is None:
        return
    if not isinstance(messages, list) or len(messages) > 2000:
        raise HermesLiveError("Chat history must contain at most 2000 messages")
    if any(not isinstance(message, dict) or set(message) - {"role", "content"}
           or message.get("role") not in {"user", "assistant"}
           or not isinstance(message.get("content"), str) for message in messages):
        raise HermesLiveError("Chat history must contain user/assistant text messages")
    if sum(len(message["content"]) for message in messages) > 2_000_000:
        raise HermesLiveError("Chat history exceeds the 2 MB migration limit")


def _validate_request_result(method: str, params: dict, result: dict) -> None:
    if not isinstance(result, dict):
        raise HermesLiveError("A Hermes response must be an object")
    if method == "approval":
        choices = params.get("choices") or _APPROVAL_CHOICES
        if (set(result) - {"choice", "all"} or result.get("choice") not in _APPROVAL_CHOICES
                or result.get("choice") not in choices
                or not isinstance(result.get("all", False), bool)):
            raise HermesLiveError("Invalid approval response")
        return
    if method in _VALUE_REQUESTS:
        if set(result) != {"value"} or not isinstance(result["value"], str) or len(result["value"]) > 16384:
            raise HermesLiveError("A credential response must contain one string value of at most 16384 characters")
        if method == "vault.save_login" and result["value"]:
            try:
                login = json.loads(result["value"])
            except ValueError as exc:
                raise HermesLiveError("A vault login must contain a username and password") from exc
            if (not isinstance(login, dict) or set(login) != {"identifier", "password"}
                    or not all(isinstance(value, str) for value in login.values()) or not login["password"]):
                raise HermesLiveError("A vault login must contain a username and password")
        return
    if method == "clarify":
        answers = result.get("answers")
        questions = {str(question.get("qid")) for question in params.get("questions", []) if isinstance(question, dict)}
        if (set(result) - {"answers"} or answers is not None and (
                not isinstance(answers, dict) or set(answers) - questions
                or any(value is not None and (not isinstance(value, str) or len(value) > 8000)
                       for value in answers.values()))):
            raise HermesLiveError("Invalid clarification answers")
        return
    if method == "setup_choose":
        picked = result.get("picked")
        selected = picked if isinstance(picked, list) else [] if picked is None else [picked]
        options = {option.get("id") for option in params.get("options") or [] if isinstance(option, dict)}
        if (set(result) - {"picked", "label", "said"} or len(selected) > 1 and not params.get("multi_select")
                or any(not isinstance(value, str) or value not in options for value in selected)
                or result.get("said") is not None and (
                    not isinstance(result["said"], str) or len(result["said"]) > 8000)
                or result.get("label") is not None):
            raise HermesLiveError("Invalid setup selection")
        return
    raise HermesLiveError("This Hermes request cannot be answered by Workbench")


def _default_connect(ws_url: str):
    from websockets.sync.client import connect

    return connect(ws_url, open_timeout=5, close_timeout=2, max_size=16 * 1024 * 1024)


def resolve_ws_url() -> str:
    token = os.getenv("HERMES_DASHBOARD_SESSION_TOKEN", "").strip()
    if not token:
        raise HermesLiveError("Native Hermes gateway is not configured (HERMES_DASHBOARD_SESSION_TOKEN)")
    ws_url = os.getenv("HERMES_TUI_GATEWAY_WS_URL", _DEFAULT_WS_URL).strip()
    parsed = urlsplit(ws_url)
    if parsed.scheme != "ws" or parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise HermesLiveError("Native Hermes gateway must use a loopback WebSocket")
    query = dict(parse_qsl(parsed.query, keep_blank_values=True))
    query["token"] = token
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path or "/api/ws", urlencode(query), ""))


def parse_command(command: str) -> tuple[str, str]:
    text = str(command or "").strip()
    if not text or len(text) > _MAX_COMMAND_CHARS or "\x00" in text:
        raise HermesLiveError("Commands must be 1-4000 characters")
    match = _COMMAND_RE.fullmatch(text)
    if not match:
        raise HermesLiveError("Commands look like /name [arguments]")
    name, arg = match.groups()
    return name.lower(), (arg or "").strip()


def normalize_command_result(result: dict) -> dict:
    """Map Hermes' slash.exec / command.dispatch payloads onto what the Workbench renders."""
    kind = str(result.get("type") or "")
    notice = str(result.get("notice") or "").strip()
    if kind in {"send", "skill"}:
        message = str(result.get("message") or "")
        if not message.strip():
            raise HermesLiveError("Hermes returned an empty prompt for this command")
        return {"type": "send", "message": message, "notice": notice,
                "display": str(result.get("display") or "").strip()}
    if kind == "prefill":
        return {"type": "prefill", "message": str(result.get("message") or ""), "notice": notice}
    output = str(result.get("output") or "").strip()
    warning = str(result.get("warning") or "").strip()
    return {"type": "output", "output": output or notice or "(no output)", "warning": warning}


class LiveChat:
    """One WebSocket + one live Hermes session for a single Workbench chat."""

    def __init__(self, chat_id: str, connection):
        self.chat_id = chat_id
        self.connection = connection
        self.session_id = ""
        self.stored_session_id = ""
        self.info: dict = {}
        self.running = False
        self.closed = False
        self.last_activity = time.monotonic()
        self._send_lock = threading.Lock()
        self._cond = threading.Condition()
        self._events: list[dict] = []
        self._next_seq = 1
        self._next_rpc = 1
        self._pending: dict[int, dict] = {}
        self._open_requests: dict[str, dict] = {}
        self._early_requests: dict[str, dict] = {}
        self.declines_not_shown = False
        self.model_selection: str | None = None
        self.canonical_controls = False
        self._reader = threading.Thread(target=self._read_loop, name=f"hermes-live-{chat_id[:24]}", daemon=True)
        self._reader.start()

    # -- transport --------------------------------------------------------------------------

    def _send(self, frame: dict) -> None:
        with self._send_lock:
            self.connection.send(json.dumps(frame, separators=(",", ":")))

    def call(self, method: str, params: dict, timeout: float = 30) -> dict:
        if self.closed:
            raise HermesLiveError("Hermes connection closed")
        waiter = {"event": threading.Event(), "frame": None}
        with self._cond:
            rpc_id = self._next_rpc
            self._next_rpc += 1
            self._pending[rpc_id] = waiter
        try:
            self._send({"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": params})
            if not waiter["event"].wait(timeout):
                raise HermesLiveError(f"Hermes did not answer {method} in time")
        finally:
            with self._cond:
                self._pending.pop(rpc_id, None)
        frame = waiter["frame"] or {}
        if frame.get("closed"):
            raise HermesLiveError("Hermes connection closed")
        error = frame.get("error")
        if isinstance(error, dict):
            code = error.get("code")
            data = error.get("data")
            reason = data.get("reason") if isinstance(data, dict) else None
            raise HermesLiveError(str(error.get("message") or f"Hermes {method} failed"),
                                  code if isinstance(code, int) else None,
                                  reason if isinstance(reason, str) else None)
        result = frame.get("result")
        return result if isinstance(result, dict) else {}

    def _read_loop(self) -> None:
        try:
            while True:
                raw = self.connection.recv()
                try:
                    frame = json.loads(raw)
                except (TypeError, ValueError):
                    continue
                if isinstance(frame, dict):
                    self._handle_frame(frame)
        except Exception:
            logger.debug("hermes live reader for %s ended", self.chat_id, exc_info=True)
        finally:
            self._mark_closed()

    def _mark_closed(self) -> None:
        with self._cond:
            if self.closed:
                return
            self.closed = True
            for waiter in self._pending.values():
                waiter["frame"] = {"closed": True}
                waiter["event"].set()
            was_running = self.running
            self.running = False
        if was_running:
            self._append("error", {"message": "Lost connection to Hermes during this turn."})
        self._append("connection.closed", {})

    def _handle_frame(self, frame: dict) -> None:
        method = frame.get("method")
        if method == "event":
            params = frame.get("params") or {}
            event_type = str(params.get("type") or "")
            sid = str(params.get("session_id") or "")
            if event_type.startswith("subagent.") and (not sid or sid != self.session_id):
                return
            if event_type not in _FORWARDED_EVENTS or (sid and self.session_id and sid != self.session_id
                                                       and event_type != "session.title"):
                return
            payload = params.get("payload") if isinstance(params.get("payload"), dict) else {}
            if event_type == "subagent.thinking":
                payload = {key: value for key, value in payload.items() if key != "text"}
            if event_type == "message.start":
                self.running = True
            elif event_type == "message.complete":
                self.running = False
                with self._cond:
                    self._open_requests.clear()
            elif event_type == "request.cancel":
                with self._cond:
                    self._open_requests.pop(str(payload.get("id") or ""), None)
                    self._early_requests.pop(str(payload.get("id") or ""), None)
            elif event_type == "session.info":
                self.info = payload
            self._append(event_type, payload)
            return
        if isinstance(method, str) and "id" in frame:
            self._handle_server_request(frame)
            return
        rpc_id = frame.get("id")
        if isinstance(rpc_id, int):
            with self._cond:
                waiter = self._pending.get(rpc_id)
            if waiter is not None:
                waiter["frame"] = frame
                waiter["event"].set()

    def _handle_server_request(self, frame: dict) -> None:
        request_id = str(frame.get("id") or "")
        params = frame.get("params") if isinstance(frame.get("params"), dict) else {}
        method = str(frame.get("method") or "")
        if not self.session_id:
            with self._cond:
                self._early_requests[request_id] = frame
            return
        if params.get("session_id") and params["session_id"] != self.session_id:
            if self.declines_not_shown:
                self._send({"jsonrpc": "2.0", "id": request_id,
                            "error": {"code": 4404, "message": "This Workbench connection is not showing that session"}})
            return
        if request_id and (method == "approval" or method in _INTERACTIVE_REQUESTS):
            with self._cond:
                if request_id in self._open_requests:
                    return
                self._open_requests[request_id] = {"method": method, "params": params}
            event = "approval.request" if method == "approval" else "input.request"
            self._append(event, {**params, "id": request_id, "method": method})
            return
        message = f"AI Workbench does not implement the Hermes {method} client capability"
        self._append("client.unsupported", {"method": method, "message": message})
        try:
            self._send({"jsonrpc": "2.0", "id": request_id,
                        "error": {"code": -32601, "message": message}})
        except Exception:
            logger.debug("hermes live: declining %s failed", frame.get("method"), exc_info=True)

    def _append(self, event_type: str, payload: dict) -> None:
        with self._cond:
            self._events.append({"seq": self._next_seq, "type": event_type, "payload": payload})
            self._next_seq += 1
            if len(self._events) > _MAX_EVENTS:
                del self._events[: len(self._events) - _MAX_EVENTS]
            self._cond.notify_all()

    # -- public API -------------------------------------------------------------------------

    @property
    def cursor(self) -> int:
        with self._cond:
            return self._next_seq - 1

    def events_after(self, after: int, wait: float) -> dict:
        deadline = time.monotonic() + max(0.0, wait)
        with self._cond:
            while True:
                fresh = [event for event in self._events if event["seq"] > after]
                if fresh or self.closed:
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self._cond.wait(remaining)
            truncated = bool(self._events) and after < self._events[0]["seq"] - 1
            if (after == 0 or truncated) and not self.closed:
                visible = {event["payload"].get("id") for event in fresh
                           if event["type"] in {"input.request", "approval.request"}}
                fresh.extend({"seq": self._next_seq - 1,
                              "type": "approval.request" if request["method"] == "approval" else "input.request",
                              "payload": {**request["params"], "id": request_id, "method": request["method"]}}
                             for request_id, request in self._open_requests.items() if request_id not in visible)
            return {"events": fresh, "cursor": self._next_seq - 1, "running": self.running,
                    "closed": self.closed, "truncated": truncated}

    def respond(self, request_id: str, result: dict) -> None:
        with self._cond:
            request = self._open_requests.get(request_id)
            if request is None:
                raise HermesLiveError("That Hermes request is no longer pending")
            _validate_request_result(request["method"], request["params"], result)
            self._open_requests.pop(request_id)
        self._send({"jsonrpc": "2.0", "id": request_id, "result": result})
        self._append("request.cancel", {"id": request_id, "reason": "resolved"})

    def close(self) -> None:
        if not self.closed and self.session_id:
            try:
                self.call("session.close", {"session_id": self.session_id}, timeout=5)
            except HermesLiveError:
                pass
        try:
            self.connection.close()
        except Exception:
            pass
        self._mark_closed()


class HermesLiveHub:
    """Keeps one live Hermes session per Workbench chat, evicting idle ones."""

    def __init__(self, map_path: Path, idle_seconds: float = 1800,
                 connect: Callable[[str], Any] | None = None, ws_url: Callable[[], str] = resolve_ws_url,
                 cwd: str = "", model_selection: Callable[[], str] | None = None):
        self.map_path = Path(map_path)
        self.idle_seconds = idle_seconds
        self.cwd = cwd
        self._model_selection = model_selection
        self._connect = connect or _default_connect
        self._ws_url = ws_url
        self._lock = threading.Lock()
        self._chats: dict[str, LiveChat] = {}
        self._opening: dict[str, threading.Lock] = {}
        self._stop = threading.Event()

    # -- stored session mapping --------------------------------------------------------------

    def _load_map(self) -> dict:
        try:
            data = json.loads(self.map_path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _remember(self, chat_id: str, stored_session_id: str, selection: str | None = None) -> None:
        with self._lock:
            data = self._load_map()
            previous = data.get(chat_id)
            data[chat_id] = {**previous, "session_id": stored_session_id} if isinstance(previous, dict) else stored_session_id
            if selection is not None:
                data[chat_id] = {"session_id": stored_session_id, "model_selection": selection}
            self.map_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.map_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
            os.chmod(tmp, 0o600)
            tmp.replace(self.map_path)

    def stored_session_for(self, chat_id: str) -> str:
        entry = self._load_map().get(chat_id)
        if isinstance(entry, dict):
            entry = entry.get("session_id")
        return str(entry or f"workbench-{chat_id}")

    # -- lifecycle ---------------------------------------------------------------------------

    def chat(self, chat_id: str, messages: list[dict] | None = None) -> LiveChat:
        chat_id = str(chat_id or "").strip()
        if not _CHAT_ID_RE.fullmatch(chat_id):
            raise HermesLiveError("Invalid Workbench chat id")
        with self._lock:
            live = self._chats.get(chat_id)
            if live is not None and not live.closed:
                live.last_activity = time.monotonic()
                return live
            opening = self._opening.setdefault(chat_id, threading.Lock())
        with opening:
            with self._lock:
                live = self._chats.get(chat_id)
                if live is not None and not live.closed:
                    return live
            live = self._open(chat_id, messages)
            with self._lock:
                self._chats[chat_id] = live
            return live

    def _open(self, chat_id: str, messages: list[dict] | None = None) -> LiveChat:
        try:
            connection = self._connect(self._ws_url())
        except HermesLiveError:
            raise
        except Exception as exc:
            raise HermesLiveError("Could not reach Hermes (hermes serve)") from exc
        live = LiveChat(chat_id, connection)
        try:
            capabilities = live.call("client.capabilities", {"server_requests": True}, timeout=10)
            live.declines_not_shown = capabilities.get("declines_not_shown") is True
            stored = self.stored_session_for(chat_id)
            if not _SESSION_ID_RE.fullmatch(stored):
                stored = f"workbench-{chat_id}"
            try:
                resumed = live.call("session.resume", {"session_id": stored}, timeout=60)
                live.stored_session_id = str(resumed.get("session_key") or resumed.get("resumed") or stored)
            except HermesLiveError as exc:
                if exc.code != _SESSION_NOT_FOUND and not (exc.code == 4001 and exc.reason == "not_found"):
                    raise
                create: dict = {"cwd": self.cwd} if self.cwd else {}
                if messages:
                    create["messages"] = messages
                resumed = live.call("session.create", create, timeout=60)
                live.stored_session_id = str(resumed.get("stored_session_id") or "")
                if live.stored_session_id:
                    self._remember(chat_id, live.stored_session_id)
            live.session_id = str(resumed.get("session_id") or "")
            live.canonical_controls = type(resumed.get("execution_generation")) is int
            if not live.session_id:
                raise HermesLiveError("Hermes did not open a session for this chat")
            live.info = resumed.get("info") if isinstance(resumed.get("info"), dict) else {}
            entry = self._load_map().get(chat_id)
            if isinstance(entry, dict) and isinstance(entry.get("model_selection"), str):
                live.model_selection = entry["model_selection"]
            live.running = bool(resumed.get("running"))
            with live._cond:
                early = list(live._early_requests.values())
                live._early_requests.clear()
            for request in early:
                live._handle_server_request(request)
            for request in resumed.get("open_requests") or []:
                live._handle_server_request(request)
            return live
        except Exception:
            live.close()
            raise

    def close_chat(self, chat_id: str) -> None:
        with self._lock:
            live = self._chats.pop(chat_id, None)
        if live is not None:
            live.close()

    def sweep_idle(self) -> int:
        now = time.monotonic()
        with self._lock:
            stale = [chat_id for chat_id, live in self._chats.items()
                     if live.closed or (not live.running and now - live.last_activity > self.idle_seconds)]
            evicted = [self._chats.pop(chat_id) for chat_id in stale]
        for live in evicted:
            live.close()
        return len(evicted)

    def start_sweeper(self) -> threading.Event:
        def loop():
            while not self._stop.wait(60):
                try:
                    self.sweep_idle()
                except Exception:
                    logger.debug("hermes live sweep failed", exc_info=True)
        threading.Thread(target=loop, name="hermes-live-sweeper", daemon=True).start()
        return self._stop

    def close_all(self) -> None:
        self._stop.set()
        self.reset_sessions()

    def reset_sessions(self) -> None:
        with self._lock:
            chats = list(self._chats.values())
            self._chats.clear()
        for live in chats:
            live.close()

    # -- operations --------------------------------------------------------------------------

    def open(self, chat_id: str) -> dict:
        live = self.chat(chat_id)
        return {"session_id": live.stored_session_id, "cursor": live.cursor, "running": live.running,
                "info": _public_info(live.info)}

    def _prepare_model(self, live: LiveChat) -> None:
        if self._model_selection is None:
            return
        selection = self._model_selection()
        if selection == live.model_selection:
            return
        if (live.model_selection is None and " --provider " in selection
                and live.info.get("model") == selection.split(" --provider ", 1)[0]
                and live.info.get("provider") == selection.split(" --provider ", 1)[1].split()[0]):
            self._remember(live.chat_id, live.stored_session_id, selection)
            live.model_selection = selection
            return
        if live.running:
            raise HermesLiveError("Wait for the current Hermes turn before changing its model")
        canonical = False
        try:
            result = live.call("config.set", {"session_id": live.session_id, "key": "model",
                                             "value": selection, "scope": "session"}, timeout=90)
        except HermesLiveError as exc:
            if exc.code != 4001 or exc.reason != "use_session_mutation_model":
                raise
            canonical = True
            snapshot = live.call("session.resume", {"session_id": live.session_id}, timeout=60)
            revision, generation = snapshot.get("revision"), snapshot.get("execution_generation")
            if type(revision) is not int or type(generation) is not int:
                raise HermesLiveError("Hermes did not return the session revision for its model change")
            model, separator, provider = selection.removesuffix(" --session").partition(" --provider ")
            payload = {"model": model}
            if separator:
                payload["provider"] = provider
            result = live.call("session.mutate", {
                "session_id": live.session_id, "request_id": uuid.uuid4().hex,
                "expected_revision": revision, "expected_generation": generation,
                "operation": "model", "payload": payload,
            }, timeout=90)
        if result.get("confirm_required"):
            raise HermesLiveError(str(result.get("confirm_message") or "Confirm this model using /model in Hermes"))
        if result.get("deferred") or result.get("status") == "deferred":
            raise HermesLiveError("Hermes deferred the model change; wait for the current turn to finish")
        if canonical:
            confirmed = (result.get("session_id") == live.session_id and result.get("operation") == "model"
                         and type(result.get("revision")) is int and result["revision"] > revision)
        else:
            confirmed = bool(result.get("value"))
        if not confirmed:
            raise HermesLiveError("Hermes did not confirm the selected model")
        self._remember(live.chat_id, live.stored_session_id, selection)
        live.model_selection = selection

    def prompt(self, chat_id: str, text: str, images: list | None = None,
               messages: list[dict] | None = None) -> dict:
        text = str(text or "")
        if not text.strip() or len(text) > _MAX_PROMPT_CHARS:
            raise HermesLiveError("Message must be between 1 and 200000 characters")
        images = list(images or [])
        if len(images) > _MAX_IMAGES:
            raise HermesLiveError(f"At most {_MAX_IMAGES} images per message")
        _validate_history(messages)
        live = self.chat(chat_id, messages)
        if live.running:
            raise HermesLiveError("Hermes is still working on the previous turn; use Stop or Steer")
        cursor = live.cursor
        self._prepare_model(live)
        for index, image in enumerate(images):
            match = _DATA_URL_RE.match(str(image or ""))
            if not match:
                raise HermesLiveError("Images must be base64 data URLs")
            extension = match.group(1).split("/", 1)[1].split("+", 1)[0]
            content = re.sub(r"\s+", "", match.group(2))
            try:
                base64.b64decode(content, validate=True)
            except ValueError as exc:
                raise HermesLiveError("An attached image is not valid base64") from exc
            live.call("image.attach_bytes", {"session_id": live.session_id, "content_base64": content,
                                             "filename": f"workbench-{index + 1}.{extension}"}, timeout=30)
        result = live.call("prompt.submit", {"session_id": live.session_id, "text": text}, timeout=60)
        live.running = True
        live.last_activity = time.monotonic()
        return {"cursor": cursor, "status": str(result.get("status") or "streaming")}

    def command(self, chat_id: str, command: str, messages: list[dict] | None = None) -> dict:
        name, arg = parse_command(command)
        _validate_history(messages)
        live = self.chat(chat_id, messages)
        # Blocks until the session's agent is built; read-only.
        live.call("approval.pending", {"session_id": live.session_id}, timeout=90)
        self._prepare_model(live)
        result = self._run_command(live, name, arg, depth=0)
        live.last_activity = time.monotonic()
        return {"command": f"/{name}" + (f" {arg}" if arg else ""), **result}

    def _run_command(self, live: LiveChat, name: str, arg: str, depth: int) -> dict:
        try:
            result = live.call("slash.exec", {"session_id": live.session_id,
                                              "command": f"{name} {arg}".strip()}, timeout=180)
        except HermesLiveError as exc:
            # Skills, bundles and pending-input built-ins are only served by command.dispatch.
            if exc.code != _USE_COMMAND_DISPATCH:
                raise
            result = live.call("command.dispatch", {"session_id": live.session_id, "name": name, "arg": arg},
                               timeout=120)
        if result.get("type") == "alias" and depth == 0:
            target_name, target_arg = parse_command(str(result.get("target") or ""))
            return self._run_command(live, target_name, " ".join(filter(None, [target_arg, arg])), 1)
        return normalize_command_result(result)

    def _control_params(self, live: LiveChat, *, stop: bool = False) -> dict:
        params = {"session_id": live.session_id}
        if live.canonical_controls:
            snapshot = live.call("session.resume", params, timeout=15)
            generation = snapshot.get("execution_generation")
            if type(generation) is not int:
                raise HermesLiveError("Hermes did not return the active execution generation")
            params["execution_generation"] = generation
            if stop and "queue_held" in snapshot:
                params["hold_queue"] = True
        return params

    def interrupt(self, chat_id: str) -> dict:
        live = self.chat(chat_id)
        return live.call("session.interrupt", self._control_params(live, stop=True), timeout=15)

    def steer(self, chat_id: str, text: str) -> dict:
        text = str(text or "").strip()
        if not text or len(text) > 8000:
            raise HermesLiveError("Steer text must be between 1 and 8000 characters")
        live = self.chat(chat_id)
        params = {**self._control_params(live), "text": text}
        if not live.canonical_controls:
            params["current_turn_only"] = True
        deadline = time.monotonic() + 2
        while True:
            result = live.call("session.redirect", params, timeout=max(0.01, deadline - time.monotonic()))
            if result.get("status") == "redirected":
                return result
            if result.get("status") != "rejected":
                raise HermesLiveError("Hermes did not confirm an active-turn redirect")
            if live.canonical_controls and result.get("delivered") is not False:
                raise HermesLiveError("Hermes could not confirm guidance delivery; it has not been retried")
            if not live.running or time.monotonic() >= deadline:
                raise HermesLiveError("The current turn cannot accept guidance right now; your text has not been sent")
            # A redirect can land between the tool batch and the next model request.
            time.sleep(0.05)

    def respond(self, chat_id: str, request_id: str, choice: str, all_pending: bool = False) -> None:
        if choice not in _APPROVAL_CHOICES:
            raise HermesLiveError("Approval choice must be once, session, always or deny")
        live = self.chat(chat_id)
        live.respond(str(request_id or ""), {"choice": choice, "all": bool(all_pending)})

    def answer(self, chat_id: str, request_id: str, result: dict) -> None:
        with self._lock:
            live = self._chats.get(str(chat_id or ""))
        if live is None or live.closed:
            raise HermesLiveError("That Hermes session is no longer connected")
        live.respond(str(request_id or ""), result)

    def events(self, chat_id: str, after: int, wait: float) -> dict:
        with self._lock:
            live = self._chats.get(str(chat_id or ""))
        # A dropped connection keeps its buffered tail (error, connection.closed) until the next turn reopens it.
        if live is None:
            if chat_id not in self._load_map():
                if not _CHAT_ID_RE.fullmatch(str(chat_id or "")):
                    raise HermesLiveError("Invalid Workbench chat id")
                self._stop.wait(min(max(wait, 0), 1))
                return {"events": [], "cursor": 0, "running": False, "closed": False, "truncated": False}
            live = self.chat(chat_id)
        live.last_activity = time.monotonic()
        result = live.events_after(after, min(max(wait, 0.0), 25.0))
        if after > result["cursor"]:
            result["truncated"] = True
        return result


def _public_info(info: dict) -> dict:
    keys = ("model", "provider", "cwd", "title", "profile_name", "reasoning_effort", "service_tier")
    return {key: info[key] for key in keys if key in info and isinstance(info[key], (str, int, float, bool))}
