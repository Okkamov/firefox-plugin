#!/usr/bin/env python3
"""Copy lesson key assets into a flattened folder structure.

Given a source lesson root containing lesson folders (e.g. ``01``, ``02``)
with subfolders (e.g. ``1``, ``2``) that hold the files ``[KEY]`` and
``chunklist.m3u8``, this script copies those two files into a new root
directory using the layout ``<dest_root>/<lesson>.<subfolder>/`` unless
there is only one subfolder, in which case it uses ``<dest_root>/<lesson>/``.

Example
=======

Source::

    <src_root>/03/1/chunklist.m3u8
    <src_root>/03/1/[KEY]

Destination::

    <dest_root>/03.1/chunklist.m3u8
    <dest_root>/03.1/[KEY]

If a required file is missing, the script logs a warning and continues.
"""

from __future__ import annotations

import argparse
import logging
import pathlib
import shutil
import sys
from typing import Iterable, List

LOGGER = logging.getLogger("copy_lesson_keys")


def configure_logging(verbose: bool) -> None:
    handler = logging.StreamHandler()
    formatter = logging.Formatter("[%(levelname)s] %(message)s")
    handler.setFormatter(formatter)
    LOGGER.addHandler(handler)
    LOGGER.setLevel(logging.DEBUG if verbose else logging.INFO)


def discover_directories(root: pathlib.Path) -> List[pathlib.Path]:
    try:
        return sorted([entry for entry in root.iterdir() if entry.is_dir()])
    except FileNotFoundError:
        raise SystemExit(f"Source root not found: {root}")


def copy_required_files(source: pathlib.Path, destination: pathlib.Path) -> None:
    destination.mkdir(parents=True, exist_ok=True)

    for filename in ("chunklist.m3u8", "[KEY]"):
        src_file = source / filename
        dest_file = destination / filename

        if not src_file.exists():
            LOGGER.warning("Missing %s in %s", filename, source)
            continue

        shutil.copy2(src_file, dest_file)
        LOGGER.info("Copied %s -> %s", src_file, dest_file)


def copy_lesson_assets(src_root: pathlib.Path, dest_root: pathlib.Path) -> None:
    lesson_dirs = discover_directories(src_root)
    if not lesson_dirs:
        LOGGER.warning("No lesson folders found in %s", src_root)
        return

    LOGGER.info("Found %d lesson folder(s)", len(lesson_dirs))

    for lesson_dir in lesson_dirs:
        sub_dirs = discover_directories(lesson_dir)
        if not sub_dirs:
            LOGGER.warning("Lesson %s has no subfolders", lesson_dir.name)
            continue

        single_subfolder = len(sub_dirs) == 1

        for sub_dir in sub_dirs:
            target_folder_name = lesson_dir.name if single_subfolder else f"{lesson_dir.name}.{sub_dir.name}"
            destination = dest_root / target_folder_name
            copy_required_files(sub_dir, destination)


def parse_args(argv: Iterable[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Copy [KEY] and chunklist.m3u8 files into flattened lesson folders.",
    )
    parser.add_argument("source", type=pathlib.Path, help="Path to the original lesson root")
    parser.add_argument(
        "destination",
        type=pathlib.Path,
        help="Path to the destination lesson root",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Enable verbose logging",
    )
    return parser.parse_args(argv)


def main(argv: Iterable[str] | None = None) -> int:
    args = parse_args(argv)
    configure_logging(args.verbose)

    src_root = args.source.resolve()
    dest_root = args.destination.resolve()

    LOGGER.info("Source root: %s", src_root)
    LOGGER.info("Destination root: %s", dest_root)

    copy_lesson_assets(src_root, dest_root)
    LOGGER.info("Copy operation completed")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

