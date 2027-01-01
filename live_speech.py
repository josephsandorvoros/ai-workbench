"""Same-origin, independent audio channels for hands-free chat."""

import io
import json
import os
import wave
from contextlib import nullcontext

from websockets.datastructures import Headers
from websockets.exceptions import WebSocketException
from websockets.http11 import Request
from websockets.server import ServerProtocol
from websockets.sync.connection import Connection
from websockets.sync.client import connect

import speech_services as speech


def recognize(ws, config, upstream):
    pcm = bytearray()
    last_partial = 0
    for frame in ws:
        if isinstance(frame, bytes):
            if len(frame) % 2 or len(pcm) + len(frame) > 180 * 32000:
                raise speech.SpeechServiceError("Invalid or overlong microphone stream")
            pcm.extend(frame)
            if upstream:
                upstream.send(frame)
            continue
        if frame not in ("partial", "final") or not pcm:
            raise speech.SpeechServiceError("Expected microphone audio before transcription")
        if frame == "partial" and len(pcm) - last_partial < 16000:
            raise speech.SpeechServiceError("Too little new audio for a partial transcript")
        if upstream:
            speech._slot(speech._STT_SLOT, "Speech recognition")
            try:
                upstream.send(frame)
                result = json.loads(upstream.recv(timeout=speech.SPEECH_TIMEOUT_SECONDS))
                if not isinstance(result, dict) or result.get("type") != frame or not isinstance(result.get("text"), str):
                    raise speech.SpeechServiceError("Invalid live transcript")
                if len(result["text"]) > speech.MAX_TRANSCRIPT_CHARS:
                    raise speech.SpeechServiceError("Live transcript too long")
            finally:
                speech._STT_SLOT.release()
        else:
            with io.BytesIO() as buf:
                with wave.open(buf, "wb") as wav:
                    wav.setparams((1, 2, 16000, 0, "NONE", ""))
                    wav.writeframes(pcm[-8 * 32000:] if frame == "partial" else pcm)
                result = speech.transcribe(buf.getvalue(), "audio/wav", *config("stt"))
        ws.send(json.dumps({"type": frame, "text": result["text"]}))
        if frame == "final":
            pcm.clear()
        last_partial = len(pcm)


class LimitedWave:
    def __init__(self, response):
        self.response = response
        self.remaining = speech.MAX_SPEECH_RESPONSE_BYTES

    def read(self, size):
        if size < 0 or size > self.remaining:
            raise speech.SpeechServiceError("Speech audio exceeds the size limit")
        data = self.response.read(size)
        self.remaining -= len(data)
        return data


def play(ws, response):
    try:
        with wave.open(LimitedWave(response), "rb") as wav:
            rate = wav.getframerate()
            if wav.getsampwidth() != 2 or wav.getnchannels() != 1 or not 8000 <= rate <= 96000:
                raise speech.SpeechServiceError("Live voice requires mono 16-bit PCM WAV")
            if not 0 < wav.getnframes() <= speech.MAX_SPEECH_RESPONSE_BYTES // 2:
                raise speech.SpeechServiceError("Invalid speech audio length")
            ws.send(json.dumps({"rate": rate}))
            while wav.tell() < wav.getnframes():
                data = wav.readframes(rate // 20)
                if not data or len(data) % 2:
                    raise speech.SpeechServiceError("Incomplete speech audio")
                ws.send(data)
    except (EOFError, wave.Error) as exc:
        raise speech.SpeechServiceError("Invalid live speech WAV") from exc


def synthesize(ws, config, upstream):
    for frame in ws:
        body = json.loads(frame) if isinstance(frame, str) else None
        if not isinstance(body, dict):
            raise speech.SpeechServiceError("Expected a speech request")
        text, voice = body.get("text"), body.get("voice")
        if not upstream:
            speech.synthesize(text, voice, 1, *config("tts"), stream_wav=lambda response: play(ws, response))
            ws.send("done")
            continue
        speech.validate_phrase(text, voice)
        speech._slot(speech._TTS_SLOT, "Speech synthesis")
        try:
            upstream.send(json.dumps({"text": text, "voice": voice}))
            if json.loads(upstream.recv(timeout=speech.SPEECH_TIMEOUT_SECONDS)) != {"rate": 24000}:
                raise speech.SpeechServiceError("Invalid live audio format")
            ws.send(json.dumps({"rate": 24000}))
            total = 0
            while (chunk := upstream.recv(timeout=speech.SPEECH_TIMEOUT_SECONDS)) != "done":
                if not isinstance(chunk, bytes) or not chunk or len(chunk) % 2:
                    raise speech.SpeechServiceError("Invalid live audio frame")
                total += len(chunk)
                if total > speech.MAX_SPEECH_RESPONSE_BYTES:
                    raise speech.SpeechServiceError("Speech audio exceeds the size limit")
                ws.send(chunk)
            if not total:
                raise speech.SpeechServiceError("Empty speech audio")
        finally:
            speech._TTS_SLOT.release()
        ws.send("done")


def open_channel(config, channel):
    base, token = config(channel)
    base = speech._validate_base_url(base)
    token = speech._validate_token(token)
    if os.getenv("SPEECH_NATIVE_STREAMING") != "1":
        return nullcontext()
    return connect(f"ws{base[4:]}/v1/live/{channel}", proxy=None,
                   additional_headers={"Authorization": f"Bearer {token}"},
                   max_size=65536, close_timeout=2)


def serve_speech(handler, channel):
    host = handler.headers.get("Host")
    protocol = ServerProtocol(origins=[f"https://{host}", f"http://{host}"], max_size=32768)
    protocol.receive_data(Request(handler.path, Headers(handler.headers.items())).serialize())
    events = protocol.events_received()
    if not events:
        handler.send_error(400, "Invalid WebSocket handshake")
        return
    response = protocol.accept(events[0])
    handler.close_connection = True
    protocol.send_response(response)
    for data in protocol.data_to_send():
        handler.wfile.write(data)
    if response.status_code != 101:
        return
    with Connection(handler.connection, protocol, close_timeout=2) as ws:
        ws.start_keepalive()
        try:
            config = handler.state.speech_service_config
            with open_channel(config, channel) as upstream:
                (recognize if channel == "stt" else synthesize)(ws, config, upstream)
        except speech.SpeechServiceError as exc:
            ws.send(json.dumps({"error": str(exc)}))
        except (ValueError, OSError, RecursionError, WebSocketException):
            if ws.close_code is not None:
                return
            ws.send(json.dumps({"error": "Invalid or interrupted live speech stream"}))
