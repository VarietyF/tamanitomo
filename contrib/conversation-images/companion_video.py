#!/usr/bin/env python3
"""Generate a MOSS still, then a MiniMax H3 video in the current Nell profile."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
import uuid

KIT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(KIT / "kit/scripts"))
if (KIT / ".venv/bin/python").is_file() and Path(
    sys.executable
) != KIT / ".venv/bin/python":
    py = KIT / ".venv/bin/python"
    env = {
        k: v for k, v in os.environ.items() if k not in ("PYTHONPATH", "VIRTUAL_ENV")
    }
    env["PATH"] = str(py.parent) + os.pathsep + env.get("PATH", "")
    os.execve(str(py), [str(py), *sys.argv], env)

for key in ("PYTHONPATH", "VIRTUAL_ENV"):
    os.environ.pop(key, None)

import comfy_canonical  # noqa: E402 - after KIT joins sys.path

COMFY = "http://192.168.100.20:8188"
CANONICAL = "h3-eros-max_api.json"
WIDTH = 512
HEIGHT = 640
MODEL = "h3ErosMax_beta7_3329966.safetensors"
CLIP = "qwen3vl_32b_minimax_h3_bf16.safetensors"
VIDEO_VAE = "minimax_h3_video_vae_int8_convrot.safetensors"
AUDIO_VAE = "minimax_h3_audio_vae_fp32.safetensors"
FRAMES = 124  # H3's 17k+5 grid: 124 / 24fps = 5.17s nominal five-second clip.
FPS = 24
MAX_VIDEO_BYTES = 45_000_000  # below Telegram's 50 MB Bot API limit
TOTAL_TIMEOUT = 540  # terminal route is capped at 600s
STILL_TIMEOUT = 180
CONTENT_FIELDS = (
    "subjects",
    "setting",
    "clothing",
    "action",
    "pose",
    "expression",
    "camera",
    "lighting",
    "details",
    "motion",
)
INTIMATE_TEXT = re.compile(
    r"\b(?:nude|nudity|naked|nsfw|erotic|erotica|explicit|sex\w*|orgasm|genitals?|penis|vagina|vulva|masturbat\w*|intercourse|lingerie|underwear|topless|bottomless|fetish|suggestive|seductive|sensual)\b",
    re.I,
)


def api_json(path, data=None, timeout=15):
    body = None if data is None else json.dumps(data).encode()
    req = urllib.request.Request(
        COMFY + path,
        data=body,
        headers={"Content-Type": "application/json"} if body is not None else {},
    )
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.load(res)


def get_bytes(path, max_bytes=MAX_VIDEO_BYTES, timeout=90):
    with urllib.request.urlopen(COMFY + path, timeout=timeout) as res:
        data = res.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError(f"H3 output exceeds {max_bytes} byte delivery cap")
    return data


def workflow(image_name, motion, seed=None, home=None):
    """The canonical H3 graph from the ComfyUI host, with this run's inputs set.

    The graph itself lives on the host, next to the UI copy a person edits there,
    so a change to it is a change for every lane that renders video. Only the
    inputs below are ours; each one is named by its node title, never by an ID.
    """
    seed = seed if seed is not None else int.from_bytes(os.urandom(8), "big")
    graph = comfy_canonical.load(CANONICAL, base=COMFY, home=home)
    comfy_canonical.inject(
        graph,
        {
            ("INPUT_IMAGE", "image"): image_name,
            ("MOTION", "prompt"): motion,
            ("MOTION", "width"): WIDTH,
            ("MOTION", "height"): HEIGHT,
            ("MOTION", "length"): FRAMES,
            ("SEED", "noise_seed"): seed,
            ("VIDEO_OUT", "fps"): FPS,
            ("FILENAME_PREFIX", "filename_prefix"): comfy_canonical.new_prefix(
                "tamanitomo/nell/video"
            ),
        },
    )
    return graph


def validate_graph(graph, object_info):
    required = {
        "UNETLoader": ("unet_name",),
        "CLIPLoader": ("clip_name", "type"),
        "VAELoader": ("vae_name",),
        "LoadImage": ("image",),
        "MiniMaxH3ImageToVideo": ("clip", "vae", "prompt", "width", "height", "length"),
        "CreateVideo": ("images", "fps", "codec"),
        "SaveVideo": ("video", "filename_prefix", "format"),
    }
    for node in graph.values():
        cls = node["class_type"]
        schema = object_info.get(cls)
        if not schema:
            raise ValueError("ComfyUI lacks required node: " + cls)
        accepted = set(schema.get("input", {}).get("required", {})) | set(
            schema.get("input", {}).get("optional", {})
        )
        for field in node["inputs"]:
            # Nested DynamicCombo values use dotted paths (e.g. "format.codec").
            if field in accepted or field.split(".")[0] in accepted:
                continue
            raise ValueError(f"ComfyUI {cls} does not accept input {field}")
    save_video = next(
        (n for n in graph.values() if n["class_type"] == "SaveVideo"), None
    )
    if save_video is not None:
        fmt = save_video["inputs"].get("format")
        if not isinstance(fmt, str) or fmt not in {"auto", "mp4", "mkv", "webm", "mov"}:
            raise ValueError("SaveVideo format must be a container name, not a dict")
        if not isinstance(save_video["inputs"].get("format.codec"), str):
            raise ValueError("SaveVideo needs a format.codec selection")
    names = {node["inputs"].get("unet_name") for node in graph.values()}
    if MODEL not in names:
        raise ValueError("Configured H3 checkpoint is missing")
    return True


def preflight(object_info=None, home=None):
    info = object_info if object_info is not None else api_json("/object_info")
    q = api_json("/queue")
    if q.get("queue_running") or q.get("queue_pending"):
        raise ValueError("ComfyUI is busy; no still or video was started")
    graph = workflow("preflight.png", "A brief, gentle motion test.", seed=1, home=home)
    validate_graph(graph, info)
    for cls, field, value in (
        ("UNETLoader", "unet_name", MODEL),
        ("CLIPLoader", "clip_name", CLIP),
        ("VAELoader", "vae_name", VIDEO_VAE),
        ("VAELoader", "vae_name", AUDIO_VAE),
    ):
        choices = info[cls]["input"]["required"][field][0]
        if value not in choices:
            raise ValueError("ComfyUI model registry lacks: " + value)
    return {
        "status": "preflight-ok",
        "queued": 0,
        "nodes": len(graph),
        "frames": FRAMES,
        "fps": FPS,
        "duration_seconds": round(FRAMES / FPS, 3),
        "model_pair_loaded": False,
    }


def multipart_image(path):
    boundary = "----tamanitomo" + uuid.uuid4().hex
    image = Path(path).read_bytes()
    body = (
        (
            f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="still.png"\r\nContent-Type: image/png\r\n\r\n'
        ).encode()
        + image
        + f"\r\n--{boundary}--\r\n".encode()
    )
    req = urllib.request.Request(
        COMFY + "/upload/image",
        data=body,
        headers={"Content-Type": "multipart/form-data; boundary=" + boundary},
    )
    with urllib.request.urlopen(req, timeout=60) as res:
        result = json.load(res)
    return "/".join(x for x in (result.get("subfolder", ""), result["name"]) if x)


def cancel_job(prompt_id):
    try:
        result = api_json(
            "/api/jobs/" + urllib.parse.quote(prompt_id) + "/cancel", {}, timeout=10
        )
    except Exception:
        return None
    return bool(result.get("cancelled"))


def cancel_status(prompt_id):
    result = cancel_job(prompt_id)
    if result is True:
        return "targeted cancellation confirmed"
    if result is False:
        return "job was already finished or unknown"
    return "targeted cancellation could not be confirmed"


def submit_video(graph):
    prompt_id = str(uuid.uuid4())
    try:
        response = api_json("/prompt", {"prompt": graph, "prompt_id": prompt_id})
    except Exception as exc:
        status = cancel_status(prompt_id)
        raise RuntimeError("ComfyUI enqueue response failed; " + status) from exc
    if (
        not isinstance(response, dict)
        or response.get("error")
        or response.get("prompt_id") != prompt_id
    ):
        status = cancel_status(prompt_id)
        raise RuntimeError(
            "ComfyUI did not confirm the requested prompt UUID; " + status
        )
    return prompt_id


def wait_video(prompt_id, deadline):
    while time.monotonic() < deadline:
        history = api_json("/history/" + urllib.parse.quote(prompt_id), timeout=15)
        record = history.get(prompt_id) or {}
        outputs = record.get("outputs") or {}
        for output in outputs.values():
            # ComfyUI's core SaveVideo node reports its result under "images"
            # (PreviewVideo ui payload); other video nodes may use "videos".
            videos = output.get("videos") or output.get("images") or []
            if videos:
                return videos[0]
        if record.get("status", {}).get("status_str") == "error":
            detail = ""
            for msg in record.get("status", {}).get("messages", []):
                if isinstance(msg, (list, tuple)) and len(msg) >= 2 and msg[0] == "execution_error":
                    err_info = msg[1] if isinstance(msg[1], dict) else {}
                    exc_msg = err_info.get("exception_message") or err_info.get("node_type") or ""
                    if exc_msg:
                        detail = ": " + str(exc_msg).strip()[:240]
                        break
            raise RuntimeError("ComfyUI reported H3 graph failure" + detail)
        time.sleep(2)
    raise TimeoutError("H3 generation exceeded the per-job deadline")


def fetch_video(prompt_id, deadline):
    item = wait_video(prompt_id, deadline)
    query = urllib.parse.urlencode(
        {
            "filename": item["filename"],
            "subfolder": item.get("subfolder", ""),
            "type": item.get("type", "output"),
        }
    )
    remaining = deadline - time.monotonic()
    if remaining <= 1:
        raise TimeoutError(
            "H3 completed too close to the terminal deadline to fetch the MP4"
        )
    raw = get_bytes("/view?" + query, timeout=min(90, remaining))
    if len(raw) < 12 or raw[4:8] != b"ftyp":
        raise ValueError("H3 output is not a valid MP4 file")
    return item, raw


def run_with_cancel(prompt_id, operation):
    try:
        return operation()
    except Exception as exc:
        status = cancel_status(prompt_id)
        raise RuntimeError(
            "H3 workflow failed after enqueue; " + status + ": " + str(exc)[:240]
        ) from exc


def validate_video_request(request):
    allowed = set(CONTENT_FIELDS) | {
        "intimate",
        "category",
        "preset",
        "width",
        "height",
        "seed",
        "still",
    }
    if not isinstance(request, dict) or set(request) - allowed:
        raise ValueError("Video request contains unsupported fields")
    if request.get("preset", "moss-realistic") != "moss-realistic":
        raise ValueError("Video still preset is fixed to moss-realistic")
    if request.get("intimate"):
        raise ValueError(
            "Intimate video generation is disabled until video eligibility and review are supported"
        )
    if "seed" in request and request["seed"] is not None:
        seed = request["seed"]
        if type(seed) is not int or seed < -1 or seed >= 2**63:
            raise ValueError("seed must be -1 or a nonnegative 63-bit integer")
    motion = request.get("motion")
    if not isinstance(motion, str) or len(motion.strip()) < 8 or len(motion) > 4000:
        raise ValueError(
            "Write a substantive --motion description of the requested movement and camera behavior"
        )
    for field in CONTENT_FIELDS:
        if field not in request:
            continue
        value = request[field]
        if not isinstance(value, str):
            raise ValueError(f"Video field {field} must be text")
        if INTIMATE_TEXT.search(value):
            raise ValueError(
                "Intimate video content is disabled until video eligibility and review are supported"
            )
    still = request.get("still")
    if still is not None:
        still_path = Path(still)
        if not still_path.is_file():
            raise ValueError(f"Provided --still image does not exist: {still}")
        return motion.strip()
    import free_scene as scene

    errors = scene.validate_structured_fields(request)
    if errors:
        raise ValueError(
            "Structured video still fields are incomplete:\n" + "\n".join(errors)
        )
    return motion.strip()


def still_request_for(request, structured_fields):
    fields = tuple(structured_fields)
    result = {k: request[k] for k in fields if k in request}
    result.update(
        {
            k: request[k]
            for k in ("details", "intimate", "category", "width", "height")
            if k in request
        }
    )
    result["preset"] = "moss-realistic"
    result["require_structured"] = True
    return result


def trim_command(source, target):
    return [
        "ffmpeg",
        "-nostdin",
        "-y",
        "-i",
        str(source),
        "-t",
        "5.000",
        "-frames:v",
        "120",
        "-map",
        "0:v:0",
        "-map",
        "0:a?",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "22",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        str(target),
    ]


def generate(c, request):
    motion = validate_video_request(request)
    import companion_media_review as review
    import free_scene as scene

    if review.preferences(c)["review_before_delivery"]:
        raise ValueError(
            "Video delivery is paused: no video-aware review is configured"
        )
    proof = preflight(home=getattr(c, "home", None))
    started = time.monotonic()
    if request.get("still") is not None:
        still_path = Path(request["still"])
        if not still_path.is_file():
            raise ValueError(f"Provided --still image does not exist: {still_path}")
    else:
        still_request = still_request_for(request, scene.STRUCTURED_FIELDS)
        old_timeout = os.environ.get("COMPANION_IMAGE_TIMEOUT")
        os.environ["COMPANION_IMAGE_TIMEOUT"] = str(STILL_TIMEOUT)
        try:
            still = scene.run(c, still_request, render=True)
        finally:
            if old_timeout is None:
                os.environ.pop("COMPANION_IMAGE_TIMEOUT", None)
            else:
                os.environ["COMPANION_IMAGE_TIMEOUT"] = old_timeout
        still_path = Path(still["path"])
        if not still_path.is_file():
            raise ValueError("MOSS stage did not return a local still")
    deadline = started + TOTAL_TIMEOUT
    if time.monotonic() >= deadline - 30:
        raise TimeoutError(
            "MOSS stage left too little time for H3; video was not enqueued"
        )
    q = api_json("/queue")
    if q.get("queue_running") or q.get("queue_pending"):
        raise ValueError(
            "ComfyUI became busy after the MOSS still; H3 was not enqueued"
        )
    from PIL import Image, ImageOps

    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as frame_file:
        frame_path = Path(frame_file.name)
    try:
        with Image.open(still_path) as source:
            frame = ImageOps.fit(
                source.convert("RGB"), (512, 640), method=Image.Resampling.LANCZOS
            )
            frame.save(frame_path, format="PNG")
        upload_name = multipart_image(frame_path)
    finally:
        frame_path.unlink(missing_ok=True)
    seed_val = request.get("seed")
    if seed_val == -1:
        seed_val = None
    graph = workflow(upload_name, motion, seed=seed_val, home=getattr(c, "home", None))
    prompt_id = submit_video(graph)

    def finish_job():
        item, raw = fetch_video(prompt_id, deadline)
        folder = c.data / "creations" / "video-studio"
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / (uuid.uuid4().hex + ".mp4")
        with tempfile.NamedTemporaryFile(
            dir=folder, suffix="-h3.mp4", delete=False
        ) as tmp:
            tmp.write(raw)
            source_path = Path(tmp.name)
        trimmed_path = source_path.with_name(source_path.stem + "-5s.mp4")
        try:
            try:
                subprocess.run(
                    trim_command(source_path, trimmed_path),
                    capture_output=True,
                    text=True,
                    timeout=min(60, max(1, deadline - time.monotonic())),
                    check=True,
                )
            except subprocess.CalledProcessError as exc:
                tail = (exc.stderr or "").strip()[-240:]
                raise RuntimeError(f"ffmpeg trim failed: {tail}") from exc
            if (
                not trimmed_path.is_file()
                or trimmed_path.stat().st_size > MAX_VIDEO_BYTES
            ):
                raise ValueError(
                    "Five-second MP4 is missing or exceeds the Telegram-safe size cap"
                )
            probe = subprocess.run(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "default=noprint_wrappers=1:nokey=1",
                    str(trimmed_path),
                ],
                capture_output=True,
                text=True,
                timeout=15,
                check=True,
            )
            duration = float(probe.stdout.strip())
            if not 4.95 <= duration <= 5.05:
                raise ValueError(
                    f"Trimmed H3 output is {duration:.3f}s, not five seconds"
                )
            os.replace(trimmed_path, target)
        finally:
            source_path.unlink(missing_ok=True)
            trimmed_path.unlink(missing_ok=True)
        metadata = {
            "workflow": "MiniMax H3 I2V",
            "checkpoint": MODEL,
            "source_still": str(still_path),
            "duration_seconds": duration,
            "fps": FPS,
            "frames": 120,
            "motion_prompt": motion,
        }
        target.with_suffix(".json").write_text(
            json.dumps(metadata, indent=2), encoding="utf-8"
        )
        return {
            "status": "generated",
            "send": "MEDIA:" + str(target),
            "path": str(target),
            "bytes": target.stat().st_size,
            "duration_seconds": duration,
            "still": str(still_path),
            "preflight": proof,
        }

    return run_with_cancel(prompt_id, finish_job)


def parse_args():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--home", type=Path, default=None)
    p.add_argument("command", choices=("preflight", "preview", "generate"))
    p.add_argument("--request", type=Path)
    p.add_argument("--motion")
    p.add_argument("--subjects")
    p.add_argument("--setting")
    p.add_argument("--clothing")
    p.add_argument("--action")
    p.add_argument("--pose")
    p.add_argument("--expression")
    p.add_argument("--camera")
    p.add_argument("--lighting")
    p.add_argument("--details")
    p.add_argument("--require-structured", action="store_true")
    p.add_argument("--intimate", action="store_true")
    p.add_argument("--seed", type=int)
    p.add_argument("--width", type=int)
    p.add_argument("--height", type=int)
    p.add_argument("--still", type=Path)
    p.add_argument(
        "--category", choices=("portrait", "anime", "realistic", "landscape", "other")
    )
    return p.parse_args()


def main():
    args = parse_args()
    if args.command == "preflight":
        print(json.dumps(preflight(), indent=2))
        return 0
    if args.request:
        request = json.loads(args.request.read_text(encoding="utf-8"))
    else:
        request = {
            k: getattr(args, k)
            for k in (
                "subjects",
                "setting",
                "clothing",
                "action",
                "pose",
                "expression",
                "camera",
                "lighting",
                "details",
                "intimate",
                "category",
                "motion",
                "seed",
                "width",
                "height",
                "still",
            )
            if getattr(args, k) is not None
        }
        if "still" in request:
            request["still"] = str(request["still"])
    if not isinstance(request, dict) or set(request) - {
        "subjects",
        "setting",
        "clothing",
        "action",
        "pose",
        "expression",
        "camera",
        "lighting",
        "details",
        "intimate",
        "category",
        "motion",
        "preset",
        "width",
        "height",
        "seed",
        "still",
    }:
        raise ValueError("Video request contains unsupported fields")
    motion = request.get("motion")
    if not isinstance(motion, str) or not motion.strip() or len(motion) > 4000:
        raise ValueError(
            "Write a substantive --motion description of the requested movement and camera behavior"
        )
    if args.command == "preview":
        import companion_config as cc
        import free_scene as scene

        c = cc.load(args.home)
        if request.get("still") is not None:
            still_preview = {"preset": "existing-still"}
        else:
            still_request = still_request_for(request, scene.STRUCTURED_FIELDS)
            still_preview = scene.run(c, still_request, render=False)
        graph = workflow("preflight.png", motion, seed=1, home=getattr(c, "home", None))
        print(
            json.dumps(
                {
                    "status": "preview",
                    "submitted": False,
                    "queued": False,
                    "still": "not generated",
                    "still_preset": still_preview.get("preset"),
                    "frames": FRAMES,
                    "fps": FPS,
                    "h3_source_seconds": round(FRAMES / FPS, 3),
                    "duration_seconds": 5.0,
                    "workflow_nodes": len(graph),
                },
                indent=2,
            )
        )
        return 0
    import companion_config as cc

    c = cc.load(args.home)
    result = generate(c, request)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(json.dumps({"status": "error", "error": str(exc)}), file=sys.stderr)
        raise SystemExit(1)
