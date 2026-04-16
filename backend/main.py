import asyncio
import io
import uuid
from dataclasses import dataclass
from typing import Optional

from fastapi import FastAPI, HTTPException
from fastapi.responses import Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

app = FastAPI()

# ─── In-memory track store ────────────────────────────────────────────────────
# Audio is stored as bytes in memory — no disk usage.
# A 4-min MP3 at 128kbps ≈ 4MB per track.

@dataclass
class TrackInfo:
    track_id: str
    status: str = "loading"   # loading | ready | error
    title: Optional[str] = None
    duration: Optional[float] = None
    audio_data: Optional[bytes] = None   # MP3 bytes, set when ready
    error: Optional[str] = None

tracks: dict[str, TrackInfo] = {}

# ─── Request models ───────────────────────────────────────────────────────────

class LoadRequest(BaseModel):
    url: str

# ─── yt-dlp helpers ──────────────────────────────────────────────────────────

YT_COMMON = [
    "--no-playlist",
    "--extractor-args", "youtube:player_client=android",
    "--no-check-certificates",
    "--no-warnings",
]


async def _run(*args) -> tuple[int, bytes, bytes]:
    """Run yt-dlp with given args. Returns (returncode, stdout, stderr)."""
    proc = await asyncio.create_subprocess_exec(
        "yt-dlp", *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await proc.communicate()
    return proc.returncode, stdout, stderr


# ─── Background download task ─────────────────────────────────────────────────

async def fetch_track(track_id: str, url: str) -> None:
    info = tracks.get(track_id)
    if not info:
        return

    try:
        # ── Step 1: Get metadata quickly (skip-download) ──────────────────
        rc_meta, out_meta, err_meta = await _run(
            *YT_COMMON,
            "--skip-download",
            "--print", "%(title)s|||%(duration)s",
            url,
        )
        if rc_meta == 0:
            parts = out_meta.decode(errors="replace").strip().split("|||")
            info.title = parts[0].strip() or "Unknown"
            try:
                raw_dur = parts[1].strip() if len(parts) > 1 else ""
                info.duration = float(raw_dur) if raw_dur not in ("", "NA", "None") else None
            except ValueError:
                info.duration = None
        else:
            info.title = "Unknown"

        # ── Step 2: Download audio → stdout → MP3 via ffmpeg ─────────────
        # yt-dlp pipes raw audio to stdout; ffmpeg converts to MP3.
        # This handles DASH/HLS/WebM/anything — no disk writes.
        rc_audio, out_audio, err_audio = await _run(
            *YT_COMMON,
            "--format", "bestaudio/best",
            "--output", "-",          # stdout
            "--extract-audio",
            "--audio-format", "mp3",
            "--audio-quality", "5",   # ~128kbps
            url,
        )

        if rc_audio != 0 or len(out_audio) < 1024:
            err_text = err_audio.decode(errors="replace")
            # Extract the most useful error line
            lines = [l for l in err_text.splitlines() if "ERROR" in l]
            info.status = "error"
            info.error = (lines[0] if lines else err_text).strip()[:400] or "ダウンロード失敗"
            return

        info.audio_data = out_audio
        info.status = "ready"

    except Exception as exc:
        info.status = "error"
        info.error = str(exc)[:400]


# ─── API routes ───────────────────────────────────────────────────────────────

@app.get("/api/health")
async def health():
    return {"status": "ok"}


@app.post("/api/load")
async def load_track(req: LoadRequest):
    track_id = uuid.uuid4().hex
    tracks[track_id] = TrackInfo(track_id=track_id)
    asyncio.create_task(fetch_track(track_id, req.url))
    return {"track_id": track_id, "status": "loading"}


@app.get("/api/track/{track_id}")
async def get_track(track_id: str):
    info = tracks.get(track_id)
    if not info:
        raise HTTPException(status_code=404, detail="Track not found")
    return {
        "track_id": info.track_id,
        "status": info.status,
        "title": info.title,
        "duration": info.duration,
        "error": info.error,
    }


@app.get("/api/audio/{track_id}")
async def get_audio(track_id: str):
    info = tracks.get(track_id)
    if not info or info.status != "ready" or not info.audio_data:
        raise HTTPException(status_code=404, detail="Track not ready")
    return Response(
        content=info.audio_data,
        media_type="audio/mpeg",
        headers={"Content-Length": str(len(info.audio_data))},
    )


@app.get("/api/search")
async def search_youtube(q: str):
    if not q.strip():
        return {"results": []}

    rc, stdout, stderr = await _run(
        *YT_COMMON,
        "--skip-download",
        "--print", "%(id)s|||%(title)s|||%(duration)s|||%(uploader)s",
        f"ytsearch5:{q.strip()}",
    )
    if rc != 0:
        return {"results": [], "error": stderr.decode(errors="replace").strip()[:200]}

    results = []
    for line in stdout.decode(errors="replace").strip().splitlines():
        if not line.strip():
            continue
        parts = line.split("|||")
        if len(parts) < 2:
            continue
        video_id = parts[0].strip()
        title    = parts[1].strip()
        uploader = parts[3].strip() if len(parts) > 3 else ""
        duration = None
        try:
            raw = parts[2].strip() if len(parts) > 2 else ""
            if raw not in ("", "NA", "None"):
                duration = float(raw)
        except ValueError:
            pass
        if video_id:
            results.append({
                "url":      f"https://www.youtube.com/watch?v={video_id}",
                "title":    title,
                "duration": duration,
                "uploader": uploader,
            })

    return {"results": results}


@app.delete("/api/track/{track_id}")
async def delete_track(track_id: str):
    info = tracks.pop(track_id, None)
    if info:
        info.audio_data = None  # free memory
    return {"ok": True}


# Static files must be last (catch-all fallback)
app.mount("/", StaticFiles(directory="frontend", html=True), name="frontend")
