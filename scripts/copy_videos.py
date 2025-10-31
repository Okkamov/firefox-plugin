#!/usr/bin/env python3

"""Copy and rename downloaded OTUS lesson videos following naming rules."""

from __future__ import annotations

import argparse
import datetime as dt
from collections import Counter
import pathlib
import re
import shutil
import sys
from dataclasses import dataclass
from typing import Iterable, List, Optional, Set

ANSI_COLOURS = {
    "INFO": "\033[36m",  # cyan
    "SUCCESS": "\033[32m",
    "WARNING": "\033[33m",
    "ERROR": "\033[31m",
    "SECTION": "\033[35m",
    "RESET": "\033[0m",
}

SAFE_CHAR_PATTERN = re.compile(r"[^A-Za-zА-Яа-я0-9 .-]+")


def supports_colour() -> bool:
    return sys.stdout.isatty()


class ColourLogger:
    def __init__(self, log_path: pathlib.Path) -> None:
        self.log_path = log_path
        self.use_colour = supports_colour()

    def _emit(self, level: str, message: str) -> None:
        timestamp = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        line = f"[{timestamp}] [{level}] {message}"
        with self.log_path.open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")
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
class MediaCopyResult:
    status: str
    reason: Optional[str] = None


@dataclass
class CopySummary:
    folder_name: str
    status: str
    reason: Optional[str]
    duration: dt.timedelta
    media_total: int
    media_success: int
    media_skipped: int
    media_failed: int


class CopyStats:
    def __init__(self) -> None:
        self.start_time = dt.datetime.now()
        self.end_time: Optional[dt.datetime] = None
        self.lessons: List[CopySummary] = []
        self.successful_lessons: Set[str] = set()
        self.successful_media: Set[str] = set()
        self.skipped_reasons: Counter[str] = Counter()
        self.failed_reasons: Counter[str] = Counter()
        self.total_subfolders: int = 0

    def add_successful_media(self, lesson_id: str, media_id: str) -> None:
        key = f"{zero_pad_if_single_digit(lesson_id)}.{media_id}"
        self.successful_media.add(key)

    def record_lesson(self, summary: CopySummary) -> None:
        self.lessons.append(summary)
        if summary.status == "success":
            self.successful_lessons.add(summary.folder_name)

    def finalize(self) -> None:
        self.end_time = dt.datetime.now()


def truncate_utf8(value: str, max_bytes: int) -> str:
    encoded = value.encode("utf-8")
    if len(encoded) <= max_bytes:
        return value
    trimmed = value
    while trimmed and len(trimmed.encode("utf-8")) > max_bytes:
        trimmed = trimmed[:-1]
    return trimmed


def zero_pad_if_single_digit(name: str) -> str:
    return f"0{name}" if name.isdigit() and len(name) == 1 else name


def sanitize_name(value: Optional[str], fallback: str) -> str:
    base = (value or "").strip() or fallback
    cleaned = SAFE_CHAR_PATTERN.sub("", base)
    cleaned = cleaned or fallback
    cleaned = truncate_utf8(cleaned, 252)
    return cleaned


def read_text(path: pathlib.Path) -> Optional[str]:
    try:
        return path.read_text(encoding="utf-8").strip()
    except (FileNotFoundError, OSError):
        return None


def ensure_log_file(root: pathlib.Path) -> pathlib.Path:
    log_path = root / "copy_report.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    if not log_path.exists():
        log_path.touch()
    return log_path


def discover_lessons(root: pathlib.Path) -> List[pathlib.Path]:
    lessons = [entry for entry in root.iterdir() if entry.is_dir() and entry.name.isdigit()]
    lessons.sort(key=lambda item: int(item.name))
    return lessons


def discover_media_folders(lesson: pathlib.Path) -> List[pathlib.Path]:
    media = [entry for entry in lesson.iterdir() if entry.is_dir() and entry.name.isdigit()]
    media.sort(key=lambda item: int(item.name))
    return media


def find_source_mp4(media_folder: pathlib.Path) -> Optional[pathlib.Path]:
    out_file = media_folder / "out.mp4"
    if out_file.is_file():
        return out_file

    candidates = sorted(media_folder.glob("*.mp4"))
    return candidates[0] if candidates else None


def build_output_filename(
    lesson_folder: pathlib.Path,
    media_folder: pathlib.Path,
    lesson_name: Optional[str],
    media_name: Optional[str],
    total_media: int,
) -> str:
    lesson_part = zero_pad_if_single_digit(lesson_folder.name)
    lesson_title = sanitize_name(lesson_name, lesson_folder.name)

    if total_media <= 1:
        base = f"{lesson_part}.{lesson_title}"
    else:
        media_part = sanitize_name(media_folder.name, media_folder.name)
        media_title = sanitize_name(media_name, media_folder.name)
        base = f"{lesson_part}.{media_part}.{media_title}"

    base = truncate_utf8(base, 252)
    return f"{base}.mp4"


def format_duration(delta: dt.timedelta) -> str:
    total_seconds = int(delta.total_seconds())
    hours, remainder = divmod(total_seconds, 3600)
    minutes, seconds = divmod(remainder, 60)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}"


def summarise_reasons(entries: List[CopySummary], status: str) -> str:
    reasons: List[str] = []
    for entry in entries:
        if entry.status == status and entry.reason:
            reasons.extend(part.strip() for part in entry.reason.split(","))
    unique = sorted({reason for reason in reasons if reason})
    return ", ".join(unique) if unique else "none"


def copy_media_file(
    stats: CopyStats,
    root: pathlib.Path,
    lesson_folder: pathlib.Path,
    media_folder: pathlib.Path,
    total_media: int,
) -> MediaCopyResult:
    LOGGER.info(
        f"Preparing copy from lesson '{lesson_folder.name}' media '{media_folder.name}'"
    )

    source = find_source_mp4(media_folder)
    if source is None:
        reason = "no MP4 source detected"
        LOGGER.warning(reason)
        stats.skipped_reasons[reason] += 1
        return MediaCopyResult(status="skipped", reason=reason)

    lesson_name = read_text(lesson_folder / "name.txt")
    media_name = read_text(media_folder / "file_name.txt")
    target_name = build_output_filename(lesson_folder, media_folder, lesson_name, media_name, total_media)
    destination = root / target_name

    LOGGER.info(f"Copying '{source.name}' -> '{destination.name}'")
    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)
    except OSError as exc:
        reason = f"copy failed: {exc}"
        LOGGER.error(reason)
        stats.failed_reasons[reason] += 1
        return MediaCopyResult(status="failed", reason=reason)

    LOGGER.success(f"Saved {destination}")
    stats.add_successful_media(lesson_folder.name, media_folder.name)
    return MediaCopyResult(status="success")


def process_lesson(stats: CopyStats, root: pathlib.Path, lesson: pathlib.Path) -> None:
    start = dt.datetime.now()
    LOGGER.section(f"Copying lesson {lesson.name}")

    media_folders = discover_media_folders(lesson)
    stats.total_subfolders += len(media_folders)

    if not media_folders:
        reason = "no media subfolders found"
        LOGGER.warning(reason)
        stats.skipped_reasons[reason] += 1
        summary = CopySummary(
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
    skip_reasons: Counter[str] = Counter()
    fail_reasons: Counter[str] = Counter()

    for media in media_folders:
        result = copy_media_file(stats, root, lesson, media, len(media_folders))
        if result.status == "success":
            media_success += 1
        elif result.status == "skipped":
            media_skipped += 1
            reason = result.reason or "skipped"
            skip_reasons[reason] += 1
        else:
            media_failed += 1
            reason = result.reason or "failed"
            fail_reasons[reason] += 1

    total_media = media_success + media_skipped + media_failed

    if media_failed:
        status = "failed"
        reason_text = ", ".join(sorted(fail_reasons)) or "copy error"
    elif media_skipped:
        status = "skipped"
        reason_text = ", ".join(sorted(skip_reasons)) or "skipped"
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

    summary = CopySummary(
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


def process_root(root: pathlib.Path, stats: CopyStats) -> CopyStats:
    lessons = discover_lessons(root)

    LOGGER.info(f"Found {len(lessons)} lesson folder(s) for copy")
    LOGGER.info(f"Shared target directory: {root}")
    LOGGER.section("=== COPY RUN STARTED ===")

    if not lessons:
        LOGGER.warning(f"No numbered lesson folders found in {root}")
        stats.finalize()
        return stats

    for lesson in lessons:
        process_lesson(stats, root, lesson)

    stats.finalize()
    LOGGER.section("=== COPY RUN COMPLETED ===")
    return stats


def render_report(stats: CopyStats) -> None:
    total_duration = format_duration((stats.end_time or dt.datetime.now()) - stats.start_time)

    success_lessons = [summary for summary in stats.lessons if summary.status == "success"]
    skipped_lessons = [summary for summary in stats.lessons if summary.status == "skipped"]
    failed_lessons = [summary for summary in stats.lessons if summary.status == "failed"]

    sorted_subfolders = sorted(stats.successful_media)
    sorted_folders = sorted(stats.successful_lessons)
    all_folders_sorted = sorted(summary.folder_name for summary in stats.lessons)
    not_copied_sorted = sorted(
        summary.folder_name for summary in stats.lessons if summary.status != "success"
    )

    subfolders_line = ", ".join(sorted_subfolders) or "none"
    folders_line = ", ".join(sorted_folders) or "none"
    not_copied_line = ", ".join(not_copied_sorted) or "none"
    all_folders_line = ", ".join(all_folders_sorted) or "none"

    last_summary = stats.lessons[-1] if stats.lessons else None
    last_folder = last_summary.folder_name if last_summary else "--"
    last_duration = format_duration(last_summary.duration) if last_summary else "00:00:00"
    completed_at = (stats.end_time or dt.datetime.now()).strftime("%Y-%m-%d %H:%M:%S")

    skipped_reasons_text = summarise_reasons(stats.lessons, "skipped")
    failed_reasons_text = summarise_reasons(stats.lessons, "failed")

    LOGGER.info(f"Copied subfolders: '{subfolders_line}' (Duration: {total_duration})")
    LOGGER.success(f"Lessons copied successfully: '{folders_line}' (Duration: {total_duration})")
    LOGGER.error(f"Lessons not copied: '{not_copied_line}' (Duration: {total_duration})")
    LOGGER.info(f"All lesson folders: '{all_folders_line}' (Duration: {total_duration})")
    LOGGER.info(f"Last processed lesson: '{last_folder}' (Duration: {last_duration})")
    LOGGER.info("=========== COPY SUMMARY ====================")
    LOGGER.info(f"Completed at: {completed_at}")
    LOGGER.info("")
    LOGGER.info("           COPY STATISTICS")
    LOGGER.info("============================================================")
    LOGGER.info("📊 General Summary:")
    LOGGER.info("")
    LOGGER.success(f"   • Lessons copied successfully: {len(success_lessons)}")
    LOGGER.warning(
        f"   • Lessons skipped ({skipped_reasons_text}): {len(skipped_lessons)}"
    )
    LOGGER.error(
        f"   • Lessons failed ({failed_reasons_text}): {len(failed_lessons)}"
    )
    LOGGER.info(f"   • Total lessons scanned: {len(stats.lessons)}")
    LOGGER.info(f"   • Total media folders scanned: {stats.total_subfolders}")
    LOGGER.info(f"   • Total execution time: {total_duration}")
    LOGGER.info("")
    LOGGER.info("✅ Copy run completed!")
    LOGGER.info("============================================================")


def parse_args(argv: Optional[Iterable[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Copy processed OTUS lesson MP4 files with naming rules.",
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

    stats = CopyStats()
    try:
        stats = process_root(root, stats)
    except KeyboardInterrupt:
        LOGGER.warning("Interrupted by user")
        return 1
    except Exception as exc:  # pragma: no cover - defensive logging
        LOGGER.error(f"Copy run failed: {exc}")
        return 1

    render_report(stats)
    LOGGER.success("Copying completed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
