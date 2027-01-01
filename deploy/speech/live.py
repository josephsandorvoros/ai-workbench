"""WebSocket extension for the AI Monster speech-stt/tts 0.1.0 images."""

import asyncio

import numpy as np
import uvicorn
from fastapi import HTTPException, WebSocket, WebSocketDisconnect

import app as service

is_stt = hasattr(service, "WhisperModel")
channel = "stt" if is_stt else "tts"


def decode(pcm):
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
    segments, _ = service.model.transcribe(samples, language="en", beam_size=1,
                                            condition_on_previous_text=False)
    return " ".join(part.text.strip() for part in segments).strip()


async def recognize(ws):
    pcm = bytearray()
    last = 0
    while True:
        message = await ws.receive()
        if message["type"] == "websocket.disconnect":
            return
        data = message.get("bytes")
        if data is not None:
            if len(data) % 2 or len(pcm) + len(data) > 180 * 32000:
                raise ValueError("Invalid microphone audio")
            pcm.extend(data)
            continue
        kind = message.get("text")
        if kind not in ("partial", "final") or not pcm or (kind == "partial" and len(pcm) - last < 16000):
            raise ValueError("Invalid transcription request")
        # Whisper isn't stateful. Bound preview cost; only the final pass sees the entire turn.
        window = pcm[-8 * 32000:] if kind == "partial" else pcm
        async with service.semaphore:
            text = await asyncio.to_thread(decode, window)
        await ws.send_json({"type": kind, "text": text})
        if kind == "final":
            pcm.clear()
        last = len(pcm)


def render(text, voice):
    pipeline = service.british_pipeline if voice.startswith("bf_") else service.pipeline
    for result in pipeline(text, voice=voice, speed=1.0):
        samples = result.audio
        if samples is None:
            continue
        if hasattr(samples, "detach"):
            samples = samples.detach().cpu().numpy()
        yield (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()


async def speak(ws):
    while True:
        body = await ws.receive_json()
        if not isinstance(body, dict):
            raise ValueError("Expected a speech request")
        text, voice = body.get("text"), body.get("voice")
        if not isinstance(text, str) or not text.strip() or len(text) > 4000 or voice not in service.SUPPORTED_VOICES:
            raise ValueError("Invalid phrase or voice")
        await ws.send_json({"rate": 24000})
        async with service.semaphore:
            chunks = render(text, voice)
            total = 0
            while (chunk := await asyncio.to_thread(next, chunks, None)) is not None:
                total += len(chunk)
                if total > 16 * 1024 * 1024:
                    raise ValueError("Audio too large")
                for start in range(0, len(chunk), 2400):
                    await ws.send_bytes(chunk[start:start + 2400])
        if not total:
            raise ValueError("Empty speech audio")
        await ws.send_text("done")


@service.app.websocket(f"/v1/live/{channel}")
async def live(ws: WebSocket):
    try:
        service.verify_token(ws.headers.get("authorization", ""))
    except HTTPException:
        await ws.close(code=1008)
        return
    await ws.accept()
    try:
        await (recognize(ws) if is_stt else speak(ws))
    except WebSocketDisconnect:
        return
    except (ValueError, KeyError):
        await ws.close(code=1008)


if __name__ == "__main__":
    uvicorn.run(service.app, host="0.0.0.0", port=8081 if is_stt else 8082,
                ws_max_size=32768, ws_max_queue=16)
