import asyncio
import io
import json
import os
import sys
import threading
import unittest
import wave
from http.server import ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import patch

from dashboard_server import DashboardHandler

try:
    from websockets.exceptions import InvalidStatus
    from websockets.sync.client import connect
    from websockets.sync.server import serve
except ImportError:
    connect = None


@unittest.skipUnless(connect, "Install websockets==16.0 to test live speech")
class LiveSpeechTests(unittest.TestCase):
    def setUp(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), DashboardHandler)
        server.state = SimpleNamespace(speech_service_config=lambda channel: ("http://localhost:8081", "fixture"))
        self.host = f"127.0.0.1:{server.server_port}"
        self.server = server
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.enterContext(patch.dict(os.environ, SPEECH_NATIVE_STREAMING="0"))

    def socket(self, kind, origin=None):
        return connect(f"ws://{self.host}/api/speech/live/{kind}", proxy=None,
                       origin=origin or f"http://{self.host}", open_timeout=3)

    def test_origin_and_audio_boundaries(self):
        with self.assertRaises(InvalidStatus) as error:
            self.socket("stt", "https://other.example")
        self.assertEqual(error.exception.response.status_code, 403)
        with self.socket("stt") as ws:
            ws.send(b"x")
            self.assertIn("error", json.loads(ws.recv(timeout=3)))

    def test_http_bridge_resets_each_utterance_and_chunks_wav(self):
        with patch("speech_services.transcribe", return_value={"text": "hello"}) as transcribe, self.socket("stt") as ws:
            for kind, samples in [("partial", 8000), ("final", 16000), ("final", 8000)]:
                ws.send(bytes(16000))
                ws.send(kind)
                self.assertEqual(json.loads(ws.recv(timeout=3)), {"type": kind, "text": "hello"})
                with wave.open(io.BytesIO(transcribe.call_args.args[0])) as wav:
                    self.assertEqual(wav.getnframes(), samples)
        response = io.BytesIO()
        with wave.open(response, "wb") as wav:
            wav.setparams((1, 2, 24000, 0, "NONE", ""))
            wav.writeframes(bytes(4800))
        response.headers = {"Content-Type": "audio/wav"}
        response.seek(0)
        with patch("speech_services.urlopen", return_value=response), self.socket("tts") as ws:
            ws.send(json.dumps({"text": "Hello", "voice": "af_heart"}))
            self.assertEqual(json.loads(ws.recv(timeout=3)), {"rate": 24000})
            self.assertEqual([ws.recv(timeout=3) for _ in range(3)], [bytes(2400), bytes(2400), "done"])

    def test_native_persistent_channels(self):
        def upstream(socket):
            if socket.request.headers["Authorization"] != "Bearer fixture":
                socket.close(1008)
                return
            for data in socket:
                if socket.request.path == "/v1/live/stt":
                    if isinstance(data, str):
                        socket.send(json.dumps({"type": data, "text": "received"}))
                elif socket.request.path == "/v1/live/tts":
                    socket.send('{"rate":24000}')
                    socket.send(bytes(160))
                    socket.send("done")

        with serve(upstream, "127.0.0.1", 0) as remote:
            threading.Thread(target=remote.serve_forever, daemon=True).start()
            port = remote.socket.getsockname()[1]
            self.server.state.speech_service_config = lambda channel: (f"http://127.0.0.1:{port}", "fixture")
            os.environ["SPEECH_NATIVE_STREAMING"] = "1"
            with self.socket("stt") as mic, self.socket("tts") as voice:
                for _ in range(2):
                    mic.send(bytes(8000))
                    mic.send("final")
                    voice.send('{"text":"Hello","voice":"af_heart"}')
                    self.assertEqual(json.loads(mic.recv(timeout=3))["text"], "received")
                    self.assertEqual(json.loads(voice.recv(timeout=3)), {"rate": 24000})
                    self.assertEqual(voice.recv(timeout=3), bytes(160))
                    self.assertEqual(voice.recv(timeout=3), "done")


class WrapperTests(unittest.IsolatedAsyncioTestCase):
    async def test_stand_in_models(self):
        try:
            import numpy as np
            from fastapi import FastAPI, WebSocketDisconnect
        except ImportError:
            self.skipTest("Wrapper tests require numpy and fastapi")
        from unittest.mock import AsyncMock
        service = SimpleNamespace(app=FastAPI(), semaphore=asyncio.Semaphore(1),
                                  SUPPORTED_VOICES=("af_heart",))
        with patch.dict(sys.modules, app=service):
            from deploy.speech import live
        seen = []

        def transcribe(samples, **kwargs):
            seen.append(len(samples))
            return [SimpleNamespace(text=" hello ")], None

        service.model = SimpleNamespace(transcribe=transcribe)
        ws = AsyncMock()
        ws.receive.side_effect = [
            {"type": "websocket.receive", "bytes": bytes(16000)},
            {"type": "websocket.receive", "text": "partial"},
            {"type": "websocket.receive", "text": "final"},
            {"type": "websocket.disconnect"},
        ]
        await live.recognize(ws)
        self.assertEqual(seen, [8000, 8000])
        ws.send_json.assert_awaited_with({"type": "final", "text": "hello"})
        service.pipeline = lambda *args, **kw: iter([SimpleNamespace(audio=np.ones(1400))])
        ws.receive_json.side_effect = [{"text": "Hello", "voice": "af_heart"}, WebSocketDisconnect()]
        with self.assertRaises(WebSocketDisconnect):
            await live.speak(ws)
        self.assertEqual([len(call.args[0]) for call in ws.send_bytes.await_args_list], [2400, 400])
        ws.send_text.assert_awaited_once_with("done")
