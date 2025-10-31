#!/usr/bin/env python3

"""Post-process OTUS lesson downloads with ffmpeg and detailed reporting."""

from __future__ import annotations

import argparse
import base64
import datetime as dt
import pathlib
import re
import shutil
import subprocess
import sys
from collections import Counter
from dataclasses import dataclass
from typing import Iterable, List, Optional, Set

import requests

try:
    from Cryptodome.Cipher import AES
except ImportError:  # pragma: no cover
    from Crypto.Cipher import AES  # type: ignore


FFMPEG_COMMAND = [
    "ffmpeg",
    "-protocol_whitelist",
    "file,http,https,tcp,tls,crypto",
    "-allowed_extensions",
    "ALL",
    "-i",
    "chunklist.m3u8",
    "-c",
    "copy",
    "-bsf:a",
    "aac_adtstoasc",
    "out.mp4",
]

SAFE_CHAR_PATTERN = re.compile(r"[^A-Za-zА-Яа-я0-9]+")

ANSI_COLOURS = {
    "INFO": "\033[36m",      # cyan
    "SUCCESS": "\033[32m",   # green
    "WARNING": "\033[33m",   # yellow
    "ERROR": "\033[31m",     # red
    "SECTION": "\033[35m",   # magenta
    "RESET": "\033[0m",
}


def supports_colour() -> bool:
    return sys.stdout.isatty()


def truncate_utf8(value: str, max_bytes: int) -> str:
    encoded = value.encode("utf-8")
    if len(encoded) <= max_bytes:
        return value
    # Iteratively trim until within limit
    trimmed = value
    while trimmed and len(trimmed.encode("utf-8")) > max_bytes:
        trimmed = trimmed[:-1]
    return trimmed


class ColourLogger:
    def __init__(self, log_path: pathlib.Path) -> None:
        self.log_path = log_path
        self.use_colour = supports_colour()

    def _emit(self, level: str, message: str) -> None:
        timestamp = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        log_line = f"[{timestamp}] [{level}] {message}"
        with self.log_path.open("a", encoding="utf-8") as stream:
            stream.write(log_line + "\n")

        colour = ANSI_COLOURS.get(level, "") if self.use_colour else ""
        reset = ANSI_COLOURS["RESET"] if colour else ""
        print(f"{colour}{message}{reset}")

    def info(self, message: str) -> None:
        self._emit("INFO", message)

    def success(self, message: str) -> None:
        self._emit("SUCCESS", message)

    def warning(self, message: str) -> None:
        self._emit("WARNING", message)

    def error(self, message: str) -> None:
        self._emit("ERROR", message)

    def section(self, title: str) -> None:
        divider = "=" * 41
        self._emit("SECTION", f"{divider}\n{title}\n{divider}")


LOGGER: "ColourLogger"


@dataclass
class MediaResult:
    status: str
    reason: Optional[str] = None
    produced_file: Optional[pathlib.Path] = None


@dataclass
class LessonSummary:
    folder_name: str
    status: str
    reason: Optional[str]
    duration: dt.timedelta
    media_total: int
    media_success: int
    media_skipped: int
    media_failed: int


class RunStats:
    def __init__(self) -> None:
        self.start_time = dt.datetime.now()
        self.end_time: Optional[dt.datetime] = None
        self.lessons: List[LessonSummary] = []
        self.successful_lessons: Set[str] = set()
        self.successful_media: Set[str] = set()
        self.skipped_reasons: Counter[str] = Counter()
        self.failed_reasons: Counter[str] = Counter()
        self.total_subfolders: int = 0

    def add_successful_media(self, lesson_id: str, media_id: str) -> None:
        key = f"{zero_pad_if_single_digit(lesson_id)}.{media_id}"
        self.successful_media.add(key)

    def record_lesson(self, summary: LessonSummary) -> None:
        self.lessons.append(summary)
        if summary.status == "success":
            self.successful_lessons.add(summary.folder_name)

    def finalize(self) -> None:
        self.end_time = dt.datetime.now()


def zero_pad_if_single_digit(name: str) -> str:
    return f"0{name}" if name.isdigit() and len(name) == 1 else name


def sanitize_name(value: str, fallback: str) -> str:
    cleaned = SAFE_CHAR_PATTERN.sub("_", value).strip("_")
    cleaned = cleaned or fallback
    cleaned = truncate_utf8(cleaned, 252)
    return cleaned


def read_text(path: pathlib.Path) -> Optional[str]:
    try:
        return path.read_text(encoding="utf-8").strip()
    except (FileNotFoundError, OSError):
        return None


def discover_lessons(root: pathlib.Path) -> List[pathlib.Path]:
    lessons = [entry for entry in root.iterdir() if entry.is_dir() and entry.name.isdigit()]
    lessons.sort(key=lambda p: int(p.name))
    return lessons


def discover_media_folders(lesson: pathlib.Path) -> List[pathlib.Path]:
    media = [entry for entry in lesson.iterdir() if entry.is_dir() and entry.name.isdigit()]
    media.sort(key=lambda p: int(p.name))
    return media


def build_output_filename(
    lesson_folder: pathlib.Path,
    media_folder: pathlib.Path,
    lesson_name: Optional[str],
    media_name: Optional[str],
    total_media: int,
) -> str:
    lesson_part = zero_pad_if_single_digit(lesson_folder.name)
    lesson_title = sanitize_name(lesson_name or lesson_folder.name, lesson_folder.name)

    if total_media <= 1:
        base = f"{lesson_part}.{lesson_title}"
    else:
        media_part = sanitize_name(media_folder.name, media_folder.name)
        media_title = sanitize_name(media_name or media_folder.name, media_folder.name)
        base = f"{lesson_part}.{media_part}.{media_title}"

    base = truncate_utf8(base, 252)
    return f"{base}.mp4"


def try_decode_key(data: str) -> bytes:
    text = data.strip()
    if not text:
        raise ValueError("empty key file")

    try:
        decoded = base64.b64decode(text)
        if len(decoded) == 16:
            return decoded
    except Exception:
        pass

    cleaned = text.replace("0x", "")
    try:
        decoded = bytes.fromhex(cleaned)
        if len(decoded) == 16:
            return decoded
    except ValueError:
        pass

    if len(text) == 16:
        return text.encode("utf-8")

    raise ValueError("unsupported key format")


def parse_iv(value: Optional[str], sequence_number: int) -> bytes:
    if not value:
        return (0).to_bytes(8, "big") + sequence_number.to_bytes(8, "big")

    iv = value.strip().strip("[]")
    if iv.lower().startswith("0x"):
        iv = iv[2:]
    if len(iv) % 2:
        iv = "0" + iv
    try:
        raw = bytes.fromhex(iv)
    except ValueError:
        return (0).to_bytes(8, "big") + sequence_number.to_bytes(8, "big")
    if len(raw) < 16:
        raw = raw.rjust(16, b"\x00")
    return raw[:16]


@dataclass
class HlsContext:
    key: Optional[bytes]
    iv: Optional[str]
    media_sequence: int
    requires_key: bool


def parse_hls_context(chunklist_path: pathlib.Path) -> HlsContext:
    key_uri = None
    iv_value = None
    sequence = 0

    with chunklist_path.open("r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if line.startswith("#EXT-X-MEDIA-SEQUENCE"):
                _, value = line.split(":", 1)
                sequence = int(value.strip())
            elif line.startswith("#EXT-X-KEY"):
                attrs = {}
                for item in line.split(":", 1)[1].split(","):
                    if "=" in item:
                        k, v = item.split("=", 1)
                        attrs[k.strip()] = v.strip().strip('"')
                key_uri = attrs.get("URI")
                iv_value = attrs.get("IV")
            if line and not line.startswith("#"):
                break

    key_bytes: Optional[bytes] = None
    if key_uri:
        if key_uri == "[KEY]":
            key_text = read_text(chunklist_path.parent / "[KEY]")
            if key_text:
                key_bytes = try_decode_key(key_text)
        else:
            response = requests.get(key_uri, timeout=30)
            response.raise_for_status()
            key_bytes = try_decode_key(response.text)

    return HlsContext(key=key_bytes, iv=iv_value, media_sequence=sequence, requires_key=key_uri is not None)


def iter_segments(chunklist_path: pathlib.Path) -> List[str]:
    segments: List[str] = []
    with chunklist_path.open("r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if line and not line.startswith("#"):
                segments.append(line)
    return segments


def resolve_segment_url(segment: str, chunklist_path: pathlib.Path) -> str:
    if segment.startswith("http://") or segment.startswith("https://"):
        return segment
    base_url = read_text(chunklist_path.parent / "playlist_url.txt")
    if base_url:
        try:
            return requests.compat.urljoin(base_url, segment)
        except Exception:
            pass
    return segment


def download_and_merge_segments(chunklist_path: pathlib.Path, context: HlsContext) -> pathlib.Path:
    segments = iter_segments(chunklist_path)
    if not segments:
        raise RuntimeError("chunklist has no segments")

    temp_dir = chunklist_path.parent / "_hls_temp"
    temp_dir.mkdir(exist_ok=True)
    merged_path = temp_dir / "merged.ts"

    with requests.Session() as session, merged_path.open("wb") as merged:
        for index, segment in enumerate(segments, start=0):
            url = resolve_segment_url(segment, chunklist_path)
            LOGGER.info(f"[fallback] segment {index + 1}/{len(segments)} -> {url}")
            response = session.get(url, timeout=60)
            response.raise_for_status()
            data = response.content
            if context.key is not None:
                iv = parse_iv(context.iv, context.media_sequence + index)
                cipher = AES.new(context.key, AES.MODE_CBC, iv)
                data = cipher.decrypt(data)
            merged.write(data)
    return merged_path


def remux_local_ts(ts_path: pathlib.Path, output_path: pathlib.Path) -> None:
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "info",
        "-nostdin",
        "-y",
        "-i",
        str(ts_path),
        "-c",
        "copy",
        str(output_path),
    ]
    LOGGER.info("[fallback] remux command: " + " ".join(cmd))
    process = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
    assert process.stdout is not None
    for line in process.stdout:
        text = line.rstrip()
        if text:
            LOGGER.info(f"[ffmpeg] {text}")
    exit_code = process.wait()
    if exit_code != 0:
        raise RuntimeError(f"ffmpeg remux failed with exit code {exit_code}")


def perform_hls_fallback(media_folder: pathlib.Path) -> pathlib.Path:
    chunklist = media_folder / "chunklist.m3u8"
    if not chunklist.is_file():
        raise FileNotFoundError("chunklist.m3u8 not found for fallback")

    context = parse_hls_context(chunklist)
    merged_ts = download_and_merge_segments(chunklist, context)
    out_path = media_folder / "out.mp4"
    try:
        remux_local_ts(merged_ts, out_path)
        return out_path
    finally:
        shutil.rmtree(merged_ts.parent, ignore_errors=True)


def ensure_log_file(root: pathlib.Path) -> pathlib.Path:
    log_path = root / "report.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    if not log_path.exists():
        log_path.touch()
    return log_path


def run_ffmpeg(media_folder: pathlib.Path) -> MediaResult:
    chunklist = media_folder / "chunklist.m3u8"
    key_file = media_folder / "[KEY]"

    if not chunklist.is_file():
        return MediaResult(status="skipped", reason="chunklist.m3u8 missing")
    if not key_file.is_file():
        return MediaResult(status="skipped", reason="[KEY] missing")

    LOGGER.info(f"Executing ffmpeg in {media_folder}")
    LOGGER.info("Command: " + " ".join(FFMPEG_COMMAND))

    process = subprocess.Popen(
        FFMPEG_COMMAND,
        cwd=str(media_folder),
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )

    captured: List[str] = []
    assert process.stdout is not None
    for line in process.stdout:
        text = line.rstrip()
        if text:
            captured.append(text)
            LOGGER.info(f"[ffmpeg] {text}")

    exit_code = process.wait()
    out_path = media_folder / "out.mp4"

    if exit_code != 0:
        output_text = "\n".join(captured)
        if any("https protocol not found" in entry.lower() for entry in captured):
            LOGGER.warning("ffmpeg build lacks HTTPS support, attempting Python fallback")
            try:
                fallback_file = perform_hls_fallback(media_folder)
                return MediaResult(
                    status="success",
                    reason="ffmpeg HTTPS fallback",
                    produced_file=fallback_file,
                )
            except Exception as fallback_error:
                LOGGER.error(f"Fallback failed: {fallback_error}")
                return MediaResult(
                    status="failed",
                    reason=f"ffmpeg HTTPS unsupported; fallback failed: {fallback_error}",
                )
        return MediaResult(status="failed", reason=f"ffmpeg exited with code {exit_code}: {output_text}")

    if not out_path.is_file():
        # Attempt fallback because ffmpeg reported success but file is missing
        try:
            fallback_file = perform_hls_fallback(media_folder)
            return MediaResult(status="success", reason="fallback post-run", produced_file=fallback_file)
        except Exception as fallback_error:
            return MediaResult(status="failed", reason=f"out.mp4 not produced ({fallback_error})")

    return MediaResult(status="success", produced_file=out_path)


def find_source_mp4(media_folder: pathlib.Path) -> Optional[pathlib.Path]:
    out_file = media_folder / "out.mp4"
    if out_file.is_file():
        return out_file

    mp4_candidates = sorted(media_folder.glob("*.mp4"))
    return mp4_candidates[0] if mp4_candidates else None


def process_media_folder(
    stats: RunStats,
    root: pathlib.Path,
    lesson_folder: pathlib.Path,
    media_folder: pathlib.Path,
    total_media: int,
) -> MediaResult:
    LOGGER.info(f"--- Media folder {lesson_folder.name}/{media_folder.name} ---")

    result = run_ffmpeg(media_folder)
    source_mp4: Optional[pathlib.Path] = result.produced_file

    if result.status == "success" and source_mp4 is None:
        source_mp4 = find_source_mp4(media_folder)

    if result.status != "success":
        if source_mp4 is None:
            source_mp4 = find_source_mp4(media_folder)
        if source_mp4 is None:
            LOGGER.warning(f"Skipping {media_folder}: {result.reason}")
            return result
        LOGGER.warning(
            f"Existing MP4 ({source_mp4.name}) detected in {media_folder}, reason: {result.reason}"
        )
        return MediaResult(status="skipped", reason=result.reason, produced_file=source_mp4)

    LOGGER.success(f"Download ready: {source_mp4}")
    stats.add_successful_media(lesson_folder.name, media_folder.name)
    return MediaResult(status="success", produced_file=source_mp4)


def format_duration(delta: dt.timedelta) -> str:
    total_seconds = int(delta.total_seconds())
    hours, remainder = divmod(total_seconds, 3600)
    minutes, seconds = divmod(remainder, 60)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}"


def summarise_reasons(entries: List[LessonSummary], status: str) -> str:
    reasons: List[str] = []
    for entry in entries:
        if entry.status == status and entry.reason:
            reasons.extend(part.strip() for part in entry.reason.split(","))
    unique = sorted({reason for reason in reasons if reason})
    return ", ".join(unique) if unique else "none"


def process_lesson(stats: RunStats, root: pathlib.Path, lesson: pathlib.Path) -> None:
    start = dt.datetime.now()
    LOGGER.section(f"Processing lesson {lesson.name}")

    media_folders = discover_media_folders(lesson)
    stats.total_subfolders += len(media_folders)

    if not media_folders:
        reason = "no media subfolders found"
        LOGGER.warning(f"{lesson}: {reason}")
        stats.skipped_reasons[reason] += 1
        summary = LessonSummary(
            folder_name=lesson.name,
            status="skipped",
            reason=reason,
            duration=dt.datetime.now() - start,
            media_total=0,
            media_success=0,
            media_skipped=0,
            media_failed=0,
        )
        stats.record_lesson(summary)
        return

    media_success = 0
    media_skipped = 0
    media_failed = 0
    lesson_skip_reasons: Counter[str] = Counter()
    lesson_fail_reasons: Counter[str] = Counter()

    for media in media_folders:
        media_result = process_media_folder(stats, root, lesson, media, len(media_folders))
        if media_result.status == "success":
            media_success += 1
        elif media_result.status == "skipped":
            media_skipped += 1
            reason = media_result.reason or "skipped"
            lesson_skip_reasons[reason] += 1
            stats.skipped_reasons[reason] += 1
        else:
            media_failed += 1
            reason = media_result.reason or "failed"
            lesson_fail_reasons[reason] += 1
            stats.failed_reasons[reason] += 1

    total_media = media_success + media_skipped + media_failed
    status: str
    reason_text: Optional[str]

    if media_failed:
        status = "failed"
        reason_text = ", ".join(sorted(lesson_fail_reasons)) or "processing error"
    elif media_skipped:
        status = "skipped"
        reason_text = ", ".join(sorted(lesson_skip_reasons)) or "skipped"
    else:
        status = "success"
        reason_text = None

    if status == "success":
        stats.successful_lessons.add(lesson.name)

    duration = dt.datetime.now() - start
    LOGGER.info(
        f"Lesson {lesson.name}: status={status}, success={media_success}, "
        f"skipped={media_skipped}, failed={media_failed}, duration={format_duration(duration)}"
    )

    summary = LessonSummary(
        folder_name=lesson.name,
        status=status,
        reason=reason_text,
        duration=duration,
        media_total=total_media,
        media_success=media_success,
        media_skipped=media_skipped,
        media_failed=media_failed,
    )
    stats.record_lesson(summary)


def process_root(root: pathlib.Path, stats: RunStats, log_path: pathlib.Path) -> RunStats:
    lessons = discover_lessons(root)

    LOGGER.info(f"Found {len(lessons)} lesson folder(s). Starting processing...")
    LOGGER.info(f"Root path: {root}")
    LOGGER.info(f"Common log file: {log_path}")
    LOGGER.section("=== FOLDER PROCESSING STARTED ===")

    if not lessons:
        LOGGER.warning(f"No numbered lesson folders found in {root}")
        stats.finalize()
        return stats

    for lesson in lessons:
        process_lesson(stats, root, lesson)

    stats.finalize()
    LOGGER.section("=== FOLDER PROCESSING COMPLETED ===")
    return stats


def render_report(stats: RunStats) -> None:
    total_duration = format_duration((stats.end_time or dt.datetime.now()) - stats.start_time)

    success_lessons = [summary for summary in stats.lessons if summary.status == "success"]
    skipped_lessons = [summary for summary in stats.lessons if summary.status == "skipped"]
    failed_lessons = [summary for summary in stats.lessons if summary.status == "failed"]

    sorted_subfolders = sorted(stats.successful_media)
    sorted_folders = sorted(stats.successful_lessons)

    subfolders_line = ", ".join(sorted_subfolders) or "none"
    folders_line = ", ".join(sorted_folders) or "none"

    last_summary = stats.lessons[-1] if stats.lessons else None
    last_folder = last_summary.folder_name if last_summary else "--"
    last_duration = format_duration(last_summary.duration) if last_summary else "00:00:00"
    completed_at = (stats.end_time or dt.datetime.now()).strftime("%Y-%m-%d %H:%M:%S")

    skipped_reasons_text = summarise_reasons(stats.lessons, "skipped")
    failed_reasons_text = summarise_reasons(stats.lessons, "failed")

    LOGGER.info(f"Downloaded media entries: '{subfolders_line}' (Duration: {total_duration})")
    LOGGER.info(f"Lessons with successful downloads: '{folders_line}' (Duration: {total_duration})")
    LOGGER.info(f"Last processed lesson folder '{last_folder}' (Duration: {last_duration})")
    LOGGER.info("=========== FOLDER PROCESSING COMPLETED ====================")
    LOGGER.info(f"Completed at: {completed_at}")
    LOGGER.info("")
    LOGGER.info("           FOLDER PROCESSING STATISTICS")
    LOGGER.info("============================================================")
    LOGGER.info("📊 General Summary:")
    LOGGER.info("")
    LOGGER.success(f"   • Lessons processed successfully: {len(success_lessons)}")
    LOGGER.warning(
        f"   • Lessons skipped ({skipped_reasons_text}): {len(skipped_lessons)}"
    )
    LOGGER.error(
        f"   • Lessons failed ({failed_reasons_text}): {len(failed_lessons)}"
    )
    LOGGER.info(f"   • Total folders found: {len(stats.lessons)}")
    LOGGER.info(f"   • Total subfolders found: {stats.total_subfolders}")
    LOGGER.info(f"   • Total execution time: {total_duration}")
    LOGGER.info("")
    LOGGER.info("✅ Processing completed!")
    LOGGER.info("============================================================")


def parse_args(argv: Optional[Iterable[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Remux OTUS lesson chunklists into MP4 files with reporting."
    )
    parser.add_argument(
        "root",
        nargs="?",
        default=".",
        help="Root directory containing numbered lesson folders",
    )
    return parser.parse_args(argv)


def main(argv: Optional[Iterable[str]] = None) -> int:
    args = parse_args(argv)
    root = pathlib.Path(args.root).resolve()

    if not root.is_dir():
        print(f"Root directory not found: {root}", file=sys.stderr)
        return 1

    global LOGGER
    log_path = ensure_log_file(root)
    LOGGER = ColourLogger(log_path)

    stats = RunStats()
    try:
        stats = process_root(root, stats, log_path)
    except KeyboardInterrupt:
        LOGGER.warning("Interrupted by user")
        return 1
    except Exception as exc:  # pragma: no cover - defensive
        LOGGER.error(f"Processing failed: {exc}")
        return 1

    render_report(stats)
    LOGGER.success("Processing completed")
    return 0


if __name__ == "__main__":
    sys.exit(main())


