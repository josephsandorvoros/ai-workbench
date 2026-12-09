import json
import os
import queue
import tempfile
import threading
import time
import unittest
import unittest.mock
from pathlib import Path

import hermes_live


class FakeHermes:
    """Scriptable stand-in for the hermes serve WebSocket."""

    def __init__(self, handlers=None):
        self.inbox = queue.Queue()
        self.requests = []
        self.replies = []
        self.closed = False
        self.handlers = {
            "client.capabilities": lambda p: {"server_requests": ["approval"]},
            "session.resume": lambda p: {"session_id": "rt-1", "session_key": p["session_id"], "info": {"model": "m1"}},
            "approval.pending": lambda p: {"approvals": []},
            "prompt.submit": lambda p: {"status": "streaming"},
            "image.attach_bytes": lambda p: {"attached": True},
            "slash.exec": lambda p: {"output": f"ran {p['command']}"},
            "session.close": lambda p: {"closed": True},
            **(handlers or {}),
        }

    def send(self, text):
        frame = json.loads(text)
        if "method" not in frame:
            self.replies.append(frame)
            return
        self.requests.append(frame)
        handler = self.handlers.get(frame["method"])
        if handler is None:
            self.inbox.put({"jsonrpc": "2.0", "id": frame["id"], "error": {"code": -32601, "message": "no"}})
            return
        try:
            result = handler(frame["params"])
        except hermes_live.HermesLiveError as exc:
            self.inbox.put({"jsonrpc": "2.0", "id": frame["id"], "error": {
                "code": exc.code, "message": str(exc),
                **({"data": {"reason": exc.reason}} if exc.reason is not None else {}),
            }})
            return
        self.inbox.put({"jsonrpc": "2.0", "id": frame["id"], "result": result})

    def push_event(self, event_type, payload=None, sid="rt-1"):
        self.inbox.put({"jsonrpc": "2.0", "method": "event",
                        "params": {"type": event_type, "session_id": sid, "payload": payload or {}}})

    def recv(self):
        item = self.inbox.get()
        if item is None:
            raise ConnectionError("closed")
        return json.dumps(item)

    def close(self):
        self.closed = True
        self.inbox.put(None)

    def methods(self):
        return [frame["method"] for frame in self.requests]


class HermesLiveHubTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.map_path = Path(self.tmp.name) / "sessions.json"
        self.fakes = []

    def tearDown(self):
        for fake in self.fakes:
            fake.close()
        self.tmp.cleanup()

    def hub(self, fake, **kwargs):
        self.fakes.append(fake)
        return hermes_live.HermesLiveHub(self.map_path, connect=lambda url: fake, ws_url=lambda: "ws://x", **kwargs)

    def test_open_resumes_existing_workbench_session_and_advertises_requests(self):
        fake = FakeHermes()
        result = self.hub(fake).open("chat-1")
        self.assertEqual(fake.methods(), ["client.capabilities", "session.resume"])
        self.assertEqual(fake.requests[0]["params"], {"server_requests": True})
        self.assertEqual(fake.requests[1]["params"], {"session_id": "workbench-chat-1"})
        self.assertEqual(result["session_id"], "workbench-chat-1")
        self.assertEqual(result["info"], {"model": "m1"})

    def test_runtime_reset_closes_cached_sessions_without_stopping_sweeper(self):
        fake = FakeHermes()
        hub = self.hub(fake)
        hub.open("chat-1")
        hub.reset_sessions()
        self.assertTrue(fake.closed)
        self.assertFalse(hub._stop.is_set())
        replacement = FakeHermes()
        self.fakes.append(replacement)
        hub._connect = lambda _url: replacement
        result = hub.open("chat-1")
        self.assertEqual(result["session_id"], "workbench-chat-1")

    def test_new_chat_creates_a_session_and_remembers_it(self):
        def missing(params):
            raise hermes_live.HermesLiveError("session not found", 4007)

        fake = FakeHermes({
            "session.resume": missing,
            "session.create": lambda p: {"session_id": "rt-9", "stored_session_id": "20261008_abc"},
        })
        hub = self.hub(fake)
        hub.open("chat-2")
        self.assertEqual(json.loads(self.map_path.read_text()), {"chat-2": "20261008_abc"})
        self.assertEqual(hub.stored_session_for("chat-2"), "20261008_abc")
        self.assertEqual(oct(self.map_path.stat().st_mode & 0o777), "0o600")

    def test_hermes_one_authority_not_found_creates_a_session_with_existing_history(self):
        def missing(params):
            raise hermes_live.HermesLiveError("not_found", 4001, "not_found")

        fake = FakeHermes({
            "session.resume": missing,
            "session.create": lambda p: {"session_id": "rt-9", "stored_session_id": "saved-one"},
        })
        history = [{"role": "user", "content": "Keep this earlier message"}]
        hub = self.hub(fake)
        hub.prompt("chat-1", "Continue", messages=history)
        created = next(frame for frame in fake.requests if frame["method"] == "session.create")
        self.assertEqual(created["params"]["messages"], history)
        self.assertEqual(hub.stored_session_for("chat-1"), "saved-one")
        self.assertEqual(fake.methods().count("prompt.submit"), 1)

    def test_other_resume_failures_do_not_silently_replace_a_session(self):
        for reason in ("permission_denied", "storage_unavailable", None):
            with self.subTest(reason=reason):
                def refused(params):
                    raise hermes_live.HermesLiveError("not_found", 4001, reason)

                fake = FakeHermes({"session.resume": refused})
                with self.assertRaises(hermes_live.HermesLiveError):
                    self.hub(fake).open("chat-1")
                self.assertNotIn("session.create", fake.methods())

    def test_turns_and_commands_share_one_live_session(self):
        fake = FakeHermes()
        hub = self.hub(fake)
        submitted = hub.prompt("chat-1", "hello", ["data:image/png;base64,iVBORw0KGgo="])
        self.assertEqual(submitted["cursor"], 0)
        fake.push_event("message.start")
        fake.push_event("message.delta", {"text": "Hi"})
        fake.push_event("tool.start", {"tool_id": "t1", "name": "terminal", "args": {"command": "ls"}})
        fake.push_event("skin.changed", {"x": 1})
        fake.push_event("message.complete", {"text": "Hi", "status": "complete", "usage": {"total": 9}})
        deadline = time.time() + 2
        events = []
        while time.time() < deadline and len(events) < 4:
            events += hub.events("chat-1", events[-1]["seq"] if events else 0, 0.5)["events"]
        self.assertEqual([e["type"] for e in events], ["message.start", "message.delta", "tool.start", "message.complete"])

        result = hub.command("chat-1", "/model fav --global")
        self.assertEqual(result, {"command": "/model fav --global", "type": "output", "output": "ran model fav --global",
                                  "warning": ""})
        self.assertEqual(fake.methods().count("session.resume"), 1)
        attach = next(f for f in fake.requests if f["method"] == "image.attach_bytes")
        self.assertEqual(attach["params"]["filename"], "workbench-1.png")
        self.assertEqual(fake.requests[-1]["params"]["session_id"], "rt-1")

    def test_skill_commands_fall_back_to_command_dispatch(self):
        def refuse(params):
            raise hermes_live.HermesLiveError("skill command: use command.dispatch", 4018)

        fake = FakeHermes({
            "slash.exec": refuse,
            "command.dispatch": lambda p: {"type": "skill", "message": "<skill> fix it", "notice": "Loading"},
        })
        result = self.hub(fake).command("chat-1", "/frontend-design fix it")
        self.assertEqual(result["type"], "send")
        self.assertEqual(result["message"], "<skill> fix it")
        dispatch = next(f for f in fake.requests if f["method"] == "command.dispatch")
        self.assertEqual(dispatch["params"], {"session_id": "rt-1", "name": "frontend-design", "arg": "fix it"})

    def test_subagent_events_are_forwarded_only_for_the_current_session(self):
        fake = FakeHermes()
        hub = self.hub(fake)
        hub.open("chat-1")
        payload = {"subagent_id": "agent-1", "goal": "Check tests", "task_index": 0}
        fake.push_event("subagent.start", payload)
        fake.push_event("subagent.thinking", {**payload, "text": "private reasoning"})
        fake.push_event("subagent.tool", {**payload, "tool_name": "terminal"})
        fake.push_event("subagent.complete", {**payload, "status": "completed"})
        fake.push_event("subagent.start", {"subagent_id": "foreign"}, sid="rt-2")
        fake.push_event("subagent.start", {"subagent_id": "unscoped"}, sid="")
        fake.push_event("message.complete")
        events = []
        deadline = time.time() + 2
        while time.time() < deadline and not any(event["type"] == "message.complete" for event in events):
            events += hub.events("chat-1", events[-1]["seq"] if events else 0, 0.5)["events"]
        self.assertEqual([event["type"] for event in events],
                         ["subagent.start", "subagent.thinking", "subagent.tool", "subagent.complete", "message.complete"])
        self.assertNotIn("text", events[1]["payload"])
        self.assertEqual(events[2]["payload"]["tool_name"], "terminal")

    def test_approval_and_clarification_requests_surface_and_answers_go_back(self):
        fake = FakeHermes()
        hub = self.hub(fake)
        hub.open("chat-1")
        fake.inbox.put({"jsonrpc": "2.0", "id": "srq-1", "method": "approval",
                        "params": {"session_id": "rt-1", "request_id": "r1", "command": "rm -rf x"}})
        fake.inbox.put({"jsonrpc": "2.0", "id": "srq-2", "method": "clarify",
                        "params": {"session_id": "rt-1", "questions": []}})
        events = []
        deadline = time.time() + 2
        while len(events) < 2 and time.time() < deadline:
            events += hub.events("chat-1", events[-1]["seq"] if events else 0, 0.1)["events"]
        self.assertEqual(events[0]["type"], "approval.request")
        self.assertEqual(events[0]["payload"]["id"], "srq-1")
        hub.respond("chat-1", "srq-1", "once")
        hub.answer("chat-1", "srq-2", {"answers": {}})
        deadline = time.time() + 2
        while time.time() < deadline and len(fake.replies) < 2:
            time.sleep(0.01)
        by_id = {reply["id"]: reply for reply in fake.replies}
        self.assertEqual(by_id["srq-1"]["result"], {"choice": "once", "all": False})
        self.assertEqual(by_id["srq-2"]["result"], {"answers": {}})
        with self.assertRaises(hermes_live.HermesLiveError):
            hub.respond("chat-1", "srq-1", "once")
        with self.assertRaises(hermes_live.HermesLiveError):
            hub.respond("chat-1", "srq-9", "maybe")

    def test_credentials_are_answered_without_retaining_values_in_events(self):
        fake = FakeHermes()
        hub = self.hub(fake)
        live = hub.chat("chat-1")
        for index, method in enumerate(("sudo", "secret", "vault.unlock_prompt", "vault.code", "display.install.sudo")):
            request_id = f"credential-{index}"
            live._handle_server_request({"id": request_id, "method": method, "params": {"session_id": "rt-1"}})
            hub.answer("chat-1", request_id, {"value": "test-private-value"})
            self.assertNotIn(request_id, live._open_requests)
        deadline = time.time() + 2
        while len(fake.replies) < 5 and time.time() < deadline:
            time.sleep(0.01)
        self.assertEqual(len(fake.replies), 5)
        self.assertNotIn("test-private-value", json.dumps(live.events_after(0, 0)))
        with self.assertRaisesRegex(hermes_live.HermesLiveError, "no longer pending"):
            hub.answer("chat-1", "credential-0", {"value": "late"})

    def test_answers_are_validated_against_the_pending_method_and_chat(self):
        fake = FakeHermes()
        hub = self.hub(fake)
        live = hub.chat("chat-1")
        live._handle_server_request({"id": "q1", "method": "clarify", "params": {
            "questions": [{"qid": "target", "question": "Which target?"}],
        }})
        with self.assertRaises(hermes_live.HermesLiveError):
            hub.answer("chat-1", "q1", {"answers": {"other": "wrong field"}})
        with self.assertRaises(hermes_live.HermesLiveError):
            hub.answer("chat-2", "q1", {"answers": {"target": "other chat"}})
        self.assertIn("q1", live._open_requests)
        hub.answer("chat-1", "q1", {"answers": {"target": "correct"}})
        live._handle_server_request({"id": "s1", "method": "setup_choose", "params": {
            "options": [{"id": "one"}, {"id": "two"}],
        }})
        with self.assertRaises(hermes_live.HermesLiveError):
            hub.answer("chat-1", "s1", {"picked": ["one", "two"]})
        hub.answer("chat-1", "s1", {"picked": "one"})

    def test_unsupported_desktop_requests_report_an_explicit_capability_gap(self):
        fake = FakeHermes()
        live = self.hub(fake).chat("chat-1")
        live._handle_server_request({"id": "desktop-1", "method": "window.read", "params": {}})
        result = live.events_after(0, 0)
        self.assertEqual(result["events"][0]["type"], "client.unsupported")
        self.assertIn("window.read", result["events"][0]["payload"]["message"])

    def test_resume_restores_requests_and_rejects_foreign_session_prompts(self):
        requests = [
            {"id": "q1", "method": "clarify", "params": {"session_id": "rt-1", "questions": [{"qid": "target"}]}},
            {"id": "other", "method": "secret", "params": {"session_id": "rt-other", "env_var": "FOREIGN_KEY"}},
        ]
        fake = FakeHermes({
            "client.capabilities": lambda p: {"declines_not_shown": True},
            "session.resume": lambda p: {"session_id": "rt-1", "open_requests": requests},
        })
        hub = self.hub(fake)
        live = hub.chat("chat-1")
        live._handle_server_request(requests[0])
        events = live.events_after(0, 0)["events"]
        self.assertEqual([event["payload"]["id"] for event in events], ["q1"])
        self.assertEqual(fake.replies[0]["error"]["code"], 4404)
        hub.answer("chat-1", "q1", {"answers": {"target": "one"}})

    def test_requests_arriving_before_resume_response_are_bound_to_the_resumed_session(self):
        fake = FakeHermes()
        def resume(params):
            fake.inbox.put({"id": "early", "method": "secret", "params": {"session_id": "rt-1"}})
            fake.inbox.put({"id": "foreign", "method": "secret", "params": {"session_id": "rt-other"}})
            return {"session_id": "rt-1"}
        fake.handlers["session.resume"] = resume
        live = self.hub(fake).chat("chat-1")
        self.assertEqual([event["payload"]["id"] for event in live.events_after(0, 0)["events"]], ["early"])
        self.assertEqual(list(live._open_requests), ["early"])

    def test_pending_requests_survive_event_buffer_truncation_and_cancel_replies_are_rejected(self):
        fake = FakeHermes()
        live = self.hub(fake).chat("chat-1")
        live._handle_server_request({"id": "pending", "method": "secret", "params": {}})
        with unittest.mock.patch("hermes_live._MAX_EVENTS", 2):
            for index in range(3):
                live._append("status.update", {"text": str(index)})
        restored = live.events_after(0, 0)
        self.assertTrue(restored["truncated"])
        self.assertEqual(restored["events"][-1]["payload"]["id"], "pending")
        live._handle_frame({"method": "event", "params": {"type": "request.cancel", "payload": {"id": "pending"}}})
        with self.assertRaisesRegex(hermes_live.HermesLiveError, "no longer pending"):
            live.respond("pending", {"value": "too late"})

    def test_first_native_selection_does_not_ignore_a_different_requested_model(self):
        fake = FakeHermes({"config.set": lambda p: {"value": p["value"]}})
        self.hub(fake, model_selection=lambda: "different-model --provider copilot --session").prompt("chat-1", "Hello")
        self.assertIn("config.set", fake.methods())

    def test_slash_command_migrates_existing_chat_history_before_opening_a_session(self):
        def missing(params):
            raise hermes_live.HermesLiveError("session not found", 4007)
        fake = FakeHermes({"session.resume": missing, "session.create": lambda p: {
            "session_id": "rt-1", "stored_session_id": "saved-1",
        }})
        history = [{"role": "user", "content": "Earlier question"}]
        self.hub(fake).command("chat-1", "/tools", history)
        created = next(frame for frame in fake.requests if frame["method"] == "session.create")
        self.assertEqual(created["params"]["messages"], history)

    def test_new_chat_migrates_history_without_creating_a_session_during_event_polling(self):
        def missing(params):
            raise hermes_live.HermesLiveError("session not found", 4007)
        fake = FakeHermes({
            "session.resume": missing,
            "session.create": lambda p: {"session_id": "rt-1", "stored_session_id": "saved-1"},
        })
        hub = self.hub(fake)
        self.assertEqual(hub.events("chat-1", 0, 0)["events"], [])
        self.assertEqual(fake.requests, [])
        history = [{"role": "user", "content": "Earlier question"}, {"role": "assistant", "content": "Earlier reply"}]
        hub.prompt("chat-1", "Continue", messages=history)
        created = next(frame for frame in fake.requests if frame["method"] == "session.create")
        self.assertEqual(created["params"]["messages"], history)
        self.assertEqual(fake.methods().count("prompt.submit"), 1)

    def test_model_selection_is_session_scoped_and_persists_without_resetting_manual_switches(self):
        selected = ["workbench-model-a"]
        fake = FakeHermes({"config.set": lambda p: {"key": "model", "value": p["value"]}})
        hub = self.hub(fake, model_selection=lambda: selected[0])
        hub.prompt("chat-1", "First")
        hub._chats["chat-1"].running = False
        hub.prompt("chat-1", "Second")
        calls = [frame for frame in fake.requests if frame["method"] == "config.set"]
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["params"]["scope"], "session")
        hub.reset_sessions()
        replacement = FakeHermes({"config.set": lambda p: {"value": p["value"]}})
        self.fakes.append(replacement)
        hub._connect = lambda url: replacement
        hub.prompt("chat-1", "After reconnect")
        self.assertNotIn("config.set", replacement.methods())
        hub._chats["chat-1"].running = False
        selected[0] = "workbench-model-b"
        hub.prompt("chat-1", "New selected model")
        self.assertIn("config.set", replacement.methods())

    def test_model_switch_confirmation_is_not_treated_as_success(self):
        fake = FakeHermes({"config.set": lambda p: {"confirm_required": True, "confirm_message": "Confirm expensive model"}})
        hub = self.hub(fake, model_selection=lambda: "workbench-new")
        with self.assertRaisesRegex(hermes_live.HermesLiveError, "Confirm expensive model"):
            hub.prompt("chat-1", "Do not silently use the old model")
        self.assertNotIn("prompt.submit", fake.methods())

    def test_canonical_model_switch_uses_fresh_revision_and_structured_selection(self):
        for selection, payload in (
            ("workbench-alias", {"model": "workbench-alias"}),
            ("copilot:model-a --session", {"model": "copilot:model-a"}),
            ("model-a --provider copilot --session", {"model": "model-a", "provider": "copilot"}),
        ):
            with self.subTest(selection=selection):
                def canonical_only(params):
                    raise hermes_live.HermesLiveError("use_session_mutation_model", 4001, "use_session_mutation_model")

                fake = FakeHermes({
                    "config.set": canonical_only,
                    "session.resume": lambda p: {"session_id": "rt-1", "revision": 7, "execution_generation": 3},
                    "session.mutate": lambda p: {"session_id": "rt-1", "operation": "model", "revision": 8},
                })
                hub = self.hub(fake, model_selection=lambda: selection)
                hub.prompt("chat-1", "Hello")
                mutation = next(frame["params"] for frame in fake.requests if frame["method"] == "session.mutate")
                self.assertEqual(mutation, {
                    "session_id": "rt-1", "request_id": mutation["request_id"],
                    "expected_revision": 7, "expected_generation": 3, "operation": "model", "payload": payload,
                })
                self.assertTrue(mutation["request_id"])
                self.assertEqual(hub._chats["chat-1"].model_selection, selection)
                self.assertLess(fake.methods().index("session.mutate"), fake.methods().index("prompt.submit"))

    def test_canonical_model_switch_never_submits_after_an_unconfirmed_mutation(self):
        for response, error in (
            ({"confirm_required": True, "confirm_message": "Confirm model"}, "Confirm model"),
            ({"status": "deferred"}, "deferred"),
            ({"session_id": "rt-1", "operation": "model", "revision": 7}, "did not confirm"),
            ({"session_id": "other", "operation": "model", "revision": 8}, "did not confirm"),
        ):
            with self.subTest(response=response):
                def canonical_only(params):
                    raise hermes_live.HermesLiveError("use_session_mutation_model", 4001, "use_session_mutation_model")

                fake = FakeHermes({
                    "config.set": canonical_only,
                    "session.resume": lambda p: {"session_id": "rt-1", "revision": 7, "execution_generation": 3},
                    "session.mutate": lambda p: response,
                })
                hub = self.hub(fake, model_selection=lambda: "workbench-alias")
                with self.assertRaisesRegex(hermes_live.HermesLiveError, error):
                    hub.prompt("chat-1", "Do not use the old model")
                self.assertNotIn("prompt.submit", fake.methods())
                self.assertIsNone(hub._chats["chat-1"].model_selection)

    def test_model_switch_does_not_bypass_authority_refusals(self):
        for method, reason in (
            ("config.set", "permission_denied"),
            ("session.mutate", "revision_conflict"),
            ("session.mutate", "stale_generation"),
        ):
            with self.subTest(method=method, reason=reason):
                def config_set(params):
                    refusal = reason if method == "config.set" else "use_session_mutation_model"
                    raise hermes_live.HermesLiveError(refusal, 4001, refusal)

                def mutate(params):
                    raise hermes_live.HermesLiveError(reason, 4001, reason)

                fake = FakeHermes({
                    "config.set": config_set, "session.mutate": mutate,
                    "session.resume": lambda p: {"session_id": "rt-1", "revision": 7, "execution_generation": 3},
                })
                with self.assertRaisesRegex(hermes_live.HermesLiveError, reason):
                    self.hub(fake, model_selection=lambda: "workbench-alias").prompt("chat-1", "Do not submit")
                self.assertNotIn("prompt.submit", fake.methods())
                if method == "config.set":
                    self.assertNotIn("session.mutate", fake.methods())

    def test_idle_chats_are_evicted_and_closed(self):
        fake = FakeHermes()
        hub = self.hub(fake, idle_seconds=0)
        hub.open("chat-1")
        hub._chats["chat-1"].last_activity -= 5
        self.assertEqual(hub.sweep_idle(), 1)
        self.assertIn("session.close", fake.methods())
        self.assertTrue(fake.closed)

    def test_steer_redirects_current_turn_and_retries_only_a_transition(self):
        results = iter([{"status": "rejected"}, {"status": "redirected"}])
        fake = FakeHermes({"session.redirect": lambda p: next(results)})
        hub = self.hub(fake)
        hub.prompt("chat-1", "hello")
        with unittest.mock.patch("hermes_live.time.sleep"):
            self.assertEqual(hub.steer("chat-1", "Check the tests")["status"], "redirected")
        requests = [frame for frame in fake.requests if frame["method"] == "session.redirect"]
        self.assertEqual(len(requests), 2)
        self.assertEqual(requests[0]["params"], {
            "session_id": "rt-1", "text": "Check the tests", "current_turn_only": True,
        })
        self.assertNotIn("session.steer", fake.methods())

    def test_steer_never_claims_queued_or_idle_guidance_was_delivered(self):
        for status in ("queued", "rejected"):
            with self.subTest(status=status):
                fake = FakeHermes({"session.redirect": lambda p: {"status": status}})
                hub = self.hub(fake)
                hub.open("chat-1")
                with self.assertRaises(hermes_live.HermesLiveError):
                    hub.steer("chat-1", "Keep this in the current turn")
                self.assertEqual(fake.methods().count("session.redirect"), 1)
                self.assertNotIn("prompt.submit", fake.methods())

    def test_steer_transition_retry_has_a_two_second_deadline(self):
        fake = FakeHermes({"session.redirect": lambda p: {"status": "rejected"}})
        hub = self.hub(fake)
        hub.prompt("chat-1", "hello")
        with unittest.mock.patch("hermes_live.time.monotonic", side_effect=[0, 0, 0, 2]), \
                unittest.mock.patch("hermes_live.time.sleep") as sleep:
            with self.assertRaisesRegex(hermes_live.HermesLiveError, "has not been sent"):
                hub.steer("chat-1", "No later turn")
        self.assertEqual(fake.methods().count("session.redirect"), 1)
        sleep.assert_not_called()

    def test_stop_reaches_hermes_before_prompt_acknowledgement(self):
        submitted = threading.Event()

        class DeferredPromptHermes(FakeHermes):
            def send(self, text):
                frame = json.loads(text)
                if frame.get("method") == "prompt.submit":
                    self.requests.append(frame)
                    submitted.set()
                    return
                super().send(text)

        fake = DeferredPromptHermes({"session.interrupt": lambda p: {"status": "interrupted"}})
        hub = self.hub(fake)
        hub.open("chat-1")
        errors = []

        def prompt():
            try:
                hub.prompt("chat-1", "hello")
            except Exception as error:
                errors.append(error)

        worker = threading.Thread(target=prompt)
        worker.start()
        try:
            self.assertTrue(submitted.wait(2))
            started = time.monotonic()
            self.assertEqual(hub.interrupt("chat-1"), {"status": "interrupted"})
            self.assertLess(time.monotonic() - started, 0.5)
            self.assertTrue(worker.is_alive())
            self.assertEqual(fake.requests[-1]["params"], {"session_id": "rt-1"})
        finally:
            request = next(frame for frame in fake.requests if frame["method"] == "prompt.submit")
            fake.inbox.put({"jsonrpc": "2.0", "id": request["id"], "result": {"status": "streaming"}})
            worker.join(timeout=2)
        self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])

    def test_canonical_stop_uses_fresh_generation_and_holds_queued_inputs(self):
        snapshots = iter((
            {"session_id": "rt-1", "execution_generation": 1},
            {"session_id": "rt-1", "execution_generation": 4, "queue_held": False},
        ))
        fake = FakeHermes({
            "session.resume": lambda p: next(snapshots),
            "session.interrupt": lambda p: {"execution_generation": p["execution_generation"], "execution_state": "idle"},
        })
        hub = self.hub(fake)
        hub.open("chat-1")
        hub.interrupt("chat-1")
        self.assertEqual(fake.requests[-1]["params"], {
            "session_id": "rt-1", "execution_generation": 4, "hold_queue": True,
        })

    def test_canonical_steer_retries_only_explicitly_undelivered_text_in_the_same_generation(self):
        replies = iter(({"status": "rejected", "delivered": False}, {"status": "redirected"}))
        fake = FakeHermes({
            "session.resume": lambda p: {"session_id": "rt-1", "execution_generation": 3},
            "session.redirect": lambda p: next(replies),
        })
        hub = self.hub(fake)
        hub.prompt("chat-1", "Hello")
        with unittest.mock.patch("hermes_live.time.sleep"):
            self.assertEqual(hub.steer("chat-1", "Change course")["status"], "redirected")
        calls = [frame["params"] for frame in fake.requests if frame["method"] == "session.redirect"]
        self.assertEqual(calls, [{"session_id": "rt-1", "execution_generation": 3, "text": "Change course"}] * 2)
        self.assertEqual(fake.methods().count("session.resume"), 2)

    def test_canonical_steer_does_not_repeat_an_ambiguous_delivery_or_target_a_new_generation(self):
        for stale in (False, True):
            with self.subTest(stale=stale):
                def redirect(params):
                    if stale:
                        raise hermes_live.HermesLiveError("stale_generation", 4001, "stale_generation")
                    return {"status": "rejected"}

                fake = FakeHermes({
                    "session.resume": lambda p: {"session_id": "rt-1", "execution_generation": 3},
                    "session.redirect": redirect,
                })
                hub = self.hub(fake)
                hub.prompt("chat-1", "Hello")
                with self.assertRaises(hermes_live.HermesLiveError):
                    hub.steer("chat-1", "Only this turn")
                self.assertEqual(fake.methods().count("session.redirect"), 1)
                self.assertEqual(fake.methods().count("session.resume"), 2)

    def test_dropped_connection_reports_error_to_running_turn(self):
        fake = FakeHermes()
        hub = self.hub(fake)
        hub.prompt("chat-1", "hello")
        fake.inbox.put(None)
        result = hub.events("chat-1", 0, 2)
        deadline = time.time() + 2
        while time.time() < deadline and not result["closed"]:
            result = hub.events("chat-1", 0, 0.2)
        self.assertTrue(result["closed"])
        self.assertEqual([e["type"] for e in result["events"]], ["error", "connection.closed"])

    def test_validation_happens_before_connecting(self):
        connect_calls = []
        hub = hermes_live.HermesLiveHub(self.map_path, connect=lambda url: connect_calls.append(url),
                                        ws_url=lambda: "ws://x")
        for bad in ("usage", "/", "/../etc", "/x" + "y" * 4000):
            with self.assertRaises(hermes_live.HermesLiveError):
                hub.command("chat-1", bad)
        with self.assertRaises(hermes_live.HermesLiveError):
            hub.open("../escape")
        self.assertEqual(connect_calls, [])

    def test_requires_token_and_loopback_url(self):
        with unittest.mock.patch.dict(os.environ, {"HERMES_DASHBOARD_SESSION_TOKEN": ""}):
            with self.assertRaisesRegex(hermes_live.HermesLiveError, "not configured"):
                hermes_live.resolve_ws_url()
        with unittest.mock.patch.dict(os.environ, {"HERMES_DASHBOARD_SESSION_TOKEN": "t",
                                                   "HERMES_TUI_GATEWAY_WS_URL": "ws://remote:9119/api/ws"}):
            with self.assertRaisesRegex(hermes_live.HermesLiveError, "loopback"):
                hermes_live.resolve_ws_url()
        with unittest.mock.patch.dict(os.environ, {"HERMES_DASHBOARD_SESSION_TOKEN": "t"}, clear=False):
            os.environ.pop("HERMES_TUI_GATEWAY_WS_URL", None)
            self.assertEqual(hermes_live.resolve_ws_url(), "ws://127.0.0.1:9119/api/ws?token=t")


if __name__ == "__main__":
    unittest.main()
