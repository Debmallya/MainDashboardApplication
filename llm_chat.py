"""Local Ollama chat, document attachments, and voice input for Workroom."""

from contextlib import closing
import io
import json
import logging
import os
import re
import threading
import time

import ollama
from flask import Blueprint, Response, g, jsonify, render_template, request

DEFAULT_MODEL = "qwen3:4b"
SYSTEM_PROMPT = (
    "You are a helpful assistant. When you include code, always put it in "
    "fenced Markdown code blocks with the language name, e.g. ```python. "
    "When the user attaches documents, they appear inside <document> tags "
    "before their message; use them to answer."
)
MAX_UPLOAD_BYTES = 20 * 1024 * 1024     # largest file accepted for text extraction
MAX_DOC_CHARS = 60_000                  # text kept per document (keeps prompts and storage sane)

llm_chat = Blueprint("llm_chat", __name__, url_prefix="/apps/llm-chat")
MAX_REQUEST_BYTES = 40 * 1024 * 1024
client = ollama.Client()
pull_lock = threading.Lock()
MODEL_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*(?:/[A-Za-z0-9][A-Za-z0-9_.-]*)?(?::[A-Za-z0-9][A-Za-z0-9_.-]*)?")

log_app = logging.getLogger("app.chat")
log_chat = logging.getLogger("app.chat.model")
log_files = logging.getLogger("app.chat.files")
log_voice = logging.getLogger("app.chat.voice")


def fail(logger, status: int, message: str):
    """Log why a request was refused, then return the JSON error the page shows."""
    logger.warning("%s", message)
    return jsonify(error=message), status
_capabilities: dict[str, list[str]] = {}   # model name -> capabilities, cached


def capabilities(model: str) -> list[str]:
    """What a model can do, e.g. ['completion', 'thinking'] (cached)."""
    if model not in _capabilities:
        try:
            _capabilities[model] = list(client.show(model).capabilities or [])
        except Exception:
            return []
    return _capabilities[model]


def installed_chat_models() -> list[dict]:
    """Installed models that can chat (embedding-only models are left out)."""
    models = []
    for m in client.list().models:
        caps = capabilities(m.model)
        if caps and "completion" not in caps:
            continue
        details = m.details
        models.append({
            "name": m.model,
            "size": m.size,
            "parameters": getattr(details, "parameter_size", None) if details else None,
            "family": getattr(details, "family", None) if details else None,
            "thinking": "thinking" in caps,
            "vision": "vision" in caps,
        })
    models.sort(key=lambda x: x["name"])
    return models


@llm_chat.get("/")
def index():
    return render_template("llm_chat/index.html", model=DEFAULT_MODEL)


@llm_chat.get("/api/models")
def models():
    try:
        return jsonify(ok=True, default=DEFAULT_MODEL, models=installed_chat_models())
    except Exception as exc:
        log_app.error("Ollama not reachable: %s", exc)
        return jsonify(ok=False, default=DEFAULT_MODEL, models=[], error=str(exc)), 503


@llm_chat.post("/api/models/pull")
def pull_model():
    data = request.get_json(silent=True)
    model = data.get("model") if isinstance(data, dict) else None
    if not isinstance(model, str) or len(model) > 180 or not MODEL_NAME.fullmatch(model.strip()):
        return fail(log_app, 400, "Enter an Ollama model name such as qwen3:4b.")
    model = model.strip()

    def generate():
        if not pull_lock.acquire(blocking=False):
            yield json.dumps({"error": "A model install is already running in Workroom."}) + "\n"
            return
        try:
            log_app.info("model.install_started | model=%s", model)
            with closing(client.pull(model=model, stream=True)) as updates:
                for update in updates:
                    if update.status == "success":
                        _capabilities.clear()
                        log_app.info("model.install_completed | model=%s", model)
                    yield json.dumps({
                        "status": update.status, "completed": update.completed, "total": update.total,
                    }) + "\n"
        except Exception as exc:
            log_app.warning("model.install_failed | model=%s", model)
            yield json.dumps({"error": str(exc) or "Ollama could not download the model."}) + "\n"
        finally:
            pull_lock.release()

    return Response(generate(), mimetype="application/x-ndjson", headers={"Cache-Control": "no-store"})


@llm_chat.post("/api/chat")
def chat():
    data = request.get_json(force=True, silent=True)
    if not isinstance(data, dict):
        return fail(log_chat, 400, "Request body is not valid JSON")
    model = data.get("model") or DEFAULT_MODEL
    if not isinstance(model, str) or not isinstance(data.get("messages", []), list):
        return fail(log_chat, 400, "Provide a model name and a list of messages")
    try:
        sizes = {m.model: m.size or 0 for m in client.list().models}
    except Exception as exc:
        log_chat.error("Ollama not reachable: %s", exc)
        return jsonify(error=f"Ollama not reachable: {exc}"), 503
    if model not in sizes:
        return fail(log_chat, 400, f"Model '{model}' is not installed")

    caps = capabilities(model)
    can_see = "vision" in caps
    history = [
        m for m in data.get("messages", [])
        if isinstance(m, dict) and m.get("role") in ("user", "assistant") and isinstance(m.get("content"), str)
    ]
    # Images only go to models that can see them. If the newest message has
    # images and this model can't read them, say so instead of silently ignoring them.
    if history and history[-1].get("images") and not can_see:
        return fail(log_chat, 400,
                    f"{model} can't read images. Remove the image, or install a vision model "
                    "(for example: ollama pull gemma3:4b) and pick it from the model list.")

    messages = [{"role": "system", "content": SYSTEM_PROMPT}]
    total_chars = len(SYSTEM_PROMPT)
    image_count = 0
    for m in history:
        msg = {"role": m["role"], "content": m["content"]}
        attachments = m.get("images")
        images = [image for image in attachments if isinstance(image, str)] if isinstance(attachments, list) else []
        if images and can_see and m["role"] == "user":
            msg["images"] = images
            image_count += len(images)
        total_chars += len(m["content"])
        messages.append(msg)

    # Ask thinking models to think separately: qwen3 otherwise leaks its reasoning
    # into the answer text. Other models reject the option, so leave it off for them.
    think = True if "thinking" in caps else None
    options = {}
    num_ctx = context_size(total_chars, image_count, sizes[model], reasoning=bool(think))
    if num_ctx:
        options["num_ctx"] = num_ctx

    rid = g.request_id    # the generator runs after the request context ends, so keep the id
    docs = sum(m["content"].count("<document name=") for m in history if m["role"] == "user")
    log_chat.info("start  model=%s messages=%d images=%d docs=%d chars=%s ctx=%s think=%s",
                  model, len(history), image_count, docs, f"{total_chars:,}",
                  num_ctx or "default", "on" if think else "off")

    def generate():
        t0 = time.perf_counter()
        first_token = None
        thinking_chars = answer_chars = 0
        final = None
        try:
            for chunk in client.chat(model=model, messages=messages, stream=True,
                                     think=think, options=options or None):
                thinking = getattr(chunk.message, "thinking", None)
                if thinking:
                    thinking_chars += len(thinking)
                    yield json.dumps({"type": "thinking", "text": thinking}) + "\n"
                if chunk.message.content:
                    if first_token is None:
                        first_token = time.perf_counter() - t0
                    answer_chars += len(chunk.message.content)
                    yield json.dumps({"type": "content", "text": chunk.message.content}) + "\n"
                if chunk.done:
                    final = chunk
            usage = usage_info(final, model, num_ctx, time.perf_counter() - t0)
            log_chat.info("done   %s", chat_stats(final, time.perf_counter() - t0, first_token,
                                                    thinking_chars, answer_chars), extra={"rid": rid})
            cut_off = getattr(final, "done_reason", None) == "length"
            window = f"{usage['ctx']:,}-token" if usage and usage.get("ctx") else "available"
            if not answer_chars:
                # Nothing to show: say why instead of leaving an empty reply.
                if thinking_chars:
                    why = (f"{model} used its whole {window} memory on reasoning and never got to the answer. "
                           "Try again, ask a narrower question, or pick a smaller model.")
                else:
                    why = f"{model} finished without writing an answer. Try again or pick another model."
                log_chat.warning("empty answer (done_reason=%s)", getattr(final, "done_reason", None),
                                 extra={"rid": rid})
                yield json.dumps({"type": "error", "text": why}) + "\n"
                return
            if cut_off:
                log_chat.warning("answer cut off: the %s window is full", window, extra={"rid": rid})
            yield json.dumps({"type": "done", "usage": usage, "cut_off": cut_off}) + "\n"
        except GeneratorExit:
            # The page stopped reading: the user pressed Stop or left the page.
            log_chat.info("stopped by the page after %.1fs (%s chars written)",
                          time.perf_counter() - t0, f"{answer_chars:,}", extra={"rid": rid})
            raise
        except Exception as exc:
            log_chat.error("failed after %.1fs: %s", time.perf_counter() - t0, exc, extra={"rid": rid})
            yield json.dumps({"type": "error", "text": str(exc)}) + "\n"

    return Response(generate(), mimetype="application/x-ndjson",
                    headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---------- Follow-up suggestions ("what might the user ask next?") ----------
SUGGEST_MODEL = os.environ.get("SUGGEST_MODEL", "")     # empty = pick the fastest suitable model
SUGGEST_SCHEMA = {
    "type": "object",
    "properties": {"suggestions": {"type": "array", "items": {"type": "string"}, "minItems": 3, "maxItems": 3}},
    "required": ["suggestions"],
}
SUGGEST_PROMPT = """You predict what the USER will most likely type next in this chat.

Conversation so far (most recent last):
{transcript}

Write exactly 3 different follow-up messages the user could send next. Rules:
- Each one is a new message FROM the user TO the assistant: a request or question asking the assistant to do
  or explain something. It is never a reply to a person mentioned inside the content (e.g. an email's
  recipient), and never written as the assistant.
- If the assistant produced something (code, a draft, a plan, a recipe), good follow-ups ask it to change,
  extend, check or explain that thing.
- Base them on the latest assistant reply and the user's goal. Mention the actual topic, tools, names or
  language from this conversation; never switch to an unrelated topic or programming language.
- Make them useful and different: one that goes deeper or clarifies, one practical next step (an example, code,
  a fix, a test, a summary, a comparison), and one natural related direction.
- Each under 12 words. No numbering, no quotes, no emojis.
- Use the same language the user writes in.
Reply as JSON: {{"suggestions": ["...", "...", "..."]}}"""


def pick_suggest_model(requested: str) -> tuple[str, bool]:
    """Model for suggestions and whether it needs thinking turned on.

    A small model without a separate reasoning phase answers in a second or two,
    so it is preferred over the (possibly slow, reasoning) chat model.
    """
    installed = installed_chat_models()
    names = {m["name"] for m in installed}
    if SUGGEST_MODEL and SUGGEST_MODEL in names:
        return SUGGEST_MODEL, "thinking" in capabilities(SUGGEST_MODEL)
    quick = sorted((m for m in installed if not m["thinking"]), key=lambda m: m["size"] or 0)
    if quick:
        return quick[0]["name"], False
    return requested, "thinking" in capabilities(requested)


def compact_transcript(messages: list[dict], limit: int = 6, per_message: int = 1200) -> str:
    """The last few turns, shortened; attached documents are mentioned by name only."""
    import re
    lines = []
    for m in messages[-limit:]:
        text = m.get("content") or ""
        text = re.sub(r'<document name="([^"]*)">.*?</document>', r"[attached document: \1]", text, flags=re.S)
        text = " ".join(text.split())
        if len(text) > per_message:
            text = text[:per_message] + " …"
        image_count = m.get("image_count") or (len(m["images"]) if isinstance(m.get("images"), list) else 0)
        if image_count:
            text = f"[{image_count} image(s) attached] " + text
        lines.append(f"{'User' if m.get('role') == 'user' else 'Assistant'}: {text}")
    return "\n".join(lines)


def clean_suggestions(items) -> list[str]:
    import re
    out, seen = [], set()
    for s in items if isinstance(items, list) else []:
        if not isinstance(s, str):
            continue
        s = re.sub(r"^\s*(\d+[.)]|[-*•])\s*", "", s).strip().strip('"“”\'').strip()
        if 3 <= len(s) <= 140 and s.lower() not in seen:
            seen.add(s.lower())
            out.append(s)
    return out[:3]


@llm_chat.post("/api/suggest")
def suggest():
    """Three likely next messages for the user, based on the conversation."""
    data = request.get_json(force=True, silent=True)
    if not isinstance(data, dict):
        return fail(log_chat, 400, "Request body is not valid JSON")
    if not isinstance(data.get("model") or DEFAULT_MODEL, str) or not isinstance(data.get("messages", []), list):
        return fail(log_chat, 400, "Provide a model name and a list of messages")
    history = [m for m in data.get("messages", [])
               if isinstance(m, dict) and m.get("role") in ("user", "assistant") and isinstance(m.get("content"), str)]
    if not history:
        return jsonify(suggestions=[])
    try:
        model, think = pick_suggest_model(data.get("model") or DEFAULT_MODEL)
    except Exception as exc:
        return fail(log_chat, 503, f"Ollama not reachable: {exc}")
    t0 = time.perf_counter()
    try:
        resp = client.chat(
            model=model,
            messages=[{"role": "user", "content": SUGGEST_PROMPT.format(transcript=compact_transcript(history))}],
            format=SUGGEST_SCHEMA,
            think=True if think else None,
            options={"temperature": 0.5, "num_predict": 1024 if think else 200},
        )
        suggestions = clean_suggestions(json.loads(resp.message.content or "{}").get("suggestions"))
    except Exception as exc:
        log_chat.warning("suggest failed with %s after %.1fs: %s", model, time.perf_counter() - t0, exc)
        return jsonify(suggestions=[], error=str(exc))
    log_chat.info("suggest %d follow-ups from %s in %.1fs", len(suggestions), model, time.perf_counter() - t0)
    return jsonify(suggestions=suggestions, model=model)


def runtime_context(model: str) -> int | None:
    """The context window the model is actually running with (what `ollama ps` shows)."""
    try:
        for m in client.ps().models:
            if m.model == model or m.name == model:
                return getattr(m, "context_length", None)
    except Exception:
        pass
    return None


def usage_info(final, model: str, num_ctx: int | None, wall: float) -> dict | None:
    """Token usage for one reply, sent to the page.

    prompt     = tokens the model read (system prompt + whole conversation + documents)
    completion = tokens it wrote (includes the reasoning of thinking models)
    ctx        = size of the context window those had to fit in
    """
    if final is None or not final.eval_count:
        return None
    eval_s = (final.eval_duration or 0) / 1e9
    return {
        "prompt": final.prompt_eval_count or 0,
        "completion": final.eval_count or 0,
        "ctx": runtime_context(model) or num_ctx,
        "tps": round(final.eval_count / eval_s, 1) if eval_s else None,
        "seconds": round(wall, 2),
    }


def chat_stats(final, wall: float, first_token: float | None, thinking_chars: int, answer_chars: int) -> str:
    """One-line summary of a finished reply, using Ollama's own timings when available."""
    ns = 1e9
    parts = []
    if final is not None and final.eval_count:
        eval_s = (final.eval_duration or 0) / ns
        rate = final.eval_count / eval_s if eval_s else 0
        parts.append(f"{final.eval_count} tokens in {wall:.1f}s ({rate:.1f} tok/s)")
        if final.prompt_eval_count:
            parts.append(f"prompt {final.prompt_eval_count} tokens")
        load = (final.load_duration or 0) / ns
        if load >= 0.05:
            parts.append(f"model load {load:.1f}s")
    else:
        parts.append(f"finished in {wall:.1f}s")
    if first_token is not None:
        parts.append(f"first text after {first_token:.1f}s")
    if thinking_chars:
        parts.append(f"reasoning {thinking_chars:,} chars")
    parts.append(f"answer {answer_chars:,} chars")
    return " · ".join(parts)


# Models this big (on disk) nearly fill an 8 GB graphics card on their own. A large
# context window adds memory on top (about 0.6 GB per 4k tokens for an 8B model), which
# pushes the model into system RAM: replies crawl and the whole computer can freeze.
LARGE_MODEL_BYTES = 5 * 1000**3
LARGE_MODEL_MAX_CTX = 8192


def context_size(total_chars: int, image_count: int, model_bytes: int = 0,
                 reasoning: bool = False) -> int | None:
    """A bigger context window when the conversation is long (e.g. attached documents).

    Ollama's default window is small and it silently cuts off older text, so long
    documents would be partly ignored. Reasoning models get extra room: their
    thinking can run to thousands of tokens and has to fit in the same window as the
    answer, or they run out before answering. Sizes come in a few steps so the model
    isn't reloaded on every message. Large models are capped so they don't overflow
    the graphics card. Returns None when the default is enough.
    """
    reply_room = 6144 if reasoning else 2048
    tokens = total_chars // 3 + image_count * 800 + reply_room   # rough estimate + room for the reply
    if tokens <= 4096:
        return None
    limit = LARGE_MODEL_MAX_CTX if model_bytes >= LARGE_MODEL_BYTES else 32768
    for size in (8192, 16384, 32768):
        if tokens <= size or size >= limit:
            return min(size, limit)
    return limit


def extract_text(name: str, raw: bytes) -> tuple[str, int | None]:
    """Text from a PDF, Word or plain-text file. Returns (text, page count or None)."""
    ext = os.path.splitext(name.lower())[1]
    if ext == ".pdf":
        from pypdf import PdfReader
        reader = PdfReader(io.BytesIO(raw))
        pages = [(p.extract_text() or "").strip() for p in reader.pages]
        text = "\n\n".join(f"[Page {i}]\n{t}" for i, t in enumerate(pages, 1) if t)
        return text, len(reader.pages)
    if ext == ".docx":
        import docx
        d = docx.Document(io.BytesIO(raw))
        parts = [p.text for p in d.paragraphs]
        for table in d.tables:
            for row in table.rows:
                parts.append(" | ".join(cell.text.strip() for cell in row.cells))
        return "\n".join(parts), None
    if b"\x00" in raw[:8192]:
        raise ValueError("This looks like a binary file. Supported: PDF, Word (.docx) and text or code files.")
    for encoding in ("utf-8-sig", "cp1252"):
        try:
            return raw.decode(encoding), None
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace"), None


@llm_chat.post("/api/extract")
def extract():
    """Read an uploaded document and return its text for the chat."""
    file = request.files.get("file")
    if not file or not file.filename:
        return fail(log_files, 400, "No file received")
    raw = file.read(MAX_UPLOAD_BYTES + 1)
    if len(raw) > MAX_UPLOAD_BYTES:
        return fail(log_files, 413, f"{file.filename}: file is larger than {MAX_UPLOAD_BYTES // (1024 * 1024)} MB")
    t0 = time.perf_counter()
    try:
        text, pages = extract_text(file.filename, raw)
    except ValueError as exc:
        log_files.warning("unsupported attachment")
        return jsonify(error=str(exc)), 415
    except Exception as exc:
        return fail(log_files, 422, f"Couldn't read {file.filename}: {exc}")
    text = text.replace("\r\n", "\n").strip()
    if not text:
        log_files.warning("attachment contains no readable text")
        return jsonify(error="No readable text found (scanned PDFs and images of text aren't supported)."), 422
    truncated = len(text) > MAX_DOC_CHARS
    log_files.info("read   %s%s · %s chars%s · %.0f ms", f"{len(raw):,} bytes",
                   f" · {pages} page{'s' if pages != 1 else ''}" if pages else "", f"{len(text):,}",
                   f" (kept first {MAX_DOC_CHARS:,})" if truncated else "", (time.perf_counter() - t0) * 1000)
    return jsonify(name=file.filename, text=text[:MAX_DOC_CHARS], chars=len(text),
                   truncated=truncated, pages=pages)


# ---------- Voice input (speech-to-text, runs locally with Whisper) ----------
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "base")   # tiny / base / small; downloaded once, then offline
MAX_AUDIO_BYTES = 25 * 1024 * 1024
_whisper = None
_whisper_lock = threading.Lock()


def whisper():
    """Load the speech model on first use (the first time also downloads it)."""
    global _whisper
    with _whisper_lock:
        if _whisper is None:
            t0 = time.perf_counter()
            log_voice.info("loading speech model '%s' (first use; downloads once if needed)", WHISPER_MODEL)
            from faster_whisper import WhisperModel
            _whisper = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8")
            log_voice.info("speech model ready in %.1fs", time.perf_counter() - t0)
        return _whisper


def wav_to_samples(raw: bytes):
    """Decode a PCM WAV file into 16 kHz mono float32 samples, as Whisper expects.

    The page converts recordings to WAV before uploading, so no audio library
    (ffmpeg/PyAV) is needed on the server.
    """
    import wave
    import numpy as np
    with wave.open(io.BytesIO(raw)) as w:
        channels, width, rate = w.getnchannels(), w.getsampwidth(), w.getframerate()
        frames = w.readframes(w.getnframes())
    if width == 2:
        samples = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
    elif width == 4:
        samples = np.frombuffer(frames, dtype="<i4").astype(np.float32) / 2147483648.0
    elif width == 1:
        samples = (np.frombuffer(frames, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"Unsupported WAV sample width: {width} bytes")
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    if rate != 16000 and len(samples):
        target = int(len(samples) * 16000 / rate)
        samples = np.interp(np.linspace(0, len(samples) - 1, target), np.arange(len(samples)), samples).astype(np.float32)
    return samples


@llm_chat.post("/api/transcribe")
def transcribe():
    """Turn a recorded voice clip (WAV) into text."""
    audio = request.files.get("audio")
    if not audio:
        return fail(log_voice, 400, "No audio received")
    raw = audio.read(MAX_AUDIO_BYTES + 1)
    if len(raw) > MAX_AUDIO_BYTES:
        return fail(log_voice, 413, "Recording is too long")
    if len(raw) < 200:
        return fail(log_voice, 400, "Recording is empty")
    try:
        samples = wav_to_samples(raw)
    except Exception as exc:
        return fail(log_voice, 415, f"Audio must be a PCM WAV file ({exc})")
    t0 = time.perf_counter()
    try:
        segments, info = whisper().transcribe(samples, beam_size=1, vad_filter=True)
        text = " ".join(s.text.strip() for s in segments).strip()
    except Exception as exc:
        log_voice.exception("transcription failed")
        return jsonify(error=f"Couldn't transcribe: {exc}"), 500
    # Only the length is logged, not what was said.
    log_voice.info("heard  %.1fs of audio · language %s · %d chars · %.1fs to transcribe",
                   info.duration, info.language, len(text), time.perf_counter() - t0)
    return jsonify(text=text, language=info.language, seconds=round(info.duration, 1))


@llm_chat.after_request
def restrict_framing(response):
    response.headers.setdefault("Content-Security-Policy", "frame-ancestors 'self'")
    return response


@llm_chat.errorhandler(413)
def too_large(_):
    return fail(log_app, 413, "File or message is too large")
