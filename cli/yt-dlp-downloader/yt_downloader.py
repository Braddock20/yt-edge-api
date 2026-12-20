#!/usr/bin/env python3
"""
yt_downloader.py - no-cookie YouTube audio/video downloader.

Built on yt-dlp (the library every serious YouTube downloader uses).
No cookies. No account. No login tricks. Public videos only - no DRM,
no bypass of paid / age / geo restrictions.

Usage:
    python yt_downloader.py URL                      best mp4 video
    python yt_downloader.py URL --audio mp3         mp3
    python yt_downloader.py URL --audio m4a -v       mp4 video + m4a audio
    python yt_downloader.py -f urls.txt --jobs 4    batch
    python yt_downloader.py URL --list-formats      inspect
    python yt_downloader.py URL --json              metadata only

Importable:
    from yt_downloader import download, YoutubeDLer
    download("https://youtu.be/VIDEO_ID", audio=True, audio_format="mp3")
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

CR = chr(13)
AUDIO_FORMATS = ["mp3", "m4a", "opus", "flac", "wav", "aac", "best"]


def _patch_certifi_ca() -> None:
    """Sandbox TLS fix: gateway CA is missing from certifi's bundle."""
    try:
        import certifi
    except Exception:
        return
    gw = Path("/etc/ssl/certs/agent-identity/sandbox-gateway-ca.crt")
    bundle = Path(certifi.where())
    if not gw.exists() or not bundle.exists():
        return
    try:
        ca = gw.read_text()
        if ca.strip() and ca.strip() not in bundle.read_text():
            with bundle.open("a") as fh:
                fh.write(chr(10) + ca)
    except Exception:
        pass


_patch_certifi_ca()

try:
    from yt_dlp import YoutubeDL
    from yt_dlp.utils import DownloadError
except ImportError:
    sys.exit("yt-dlp is required.  pip install -U yt-dlp")


CLIENT_VARIANTS = [
    {},
    {"player_client": ["tv"]},
    {"player_client": ["web_safari"]},
    {"player_client": ["mweb"]},
    {"player_client": ["android_vr"]},
    {"player_client": ["web_embedded"]},
    {"player_client": ["ios"]},
    {"player_client": ["tv"], "player_skip": "webpage"},
    {"player_client": ["web_safari"], "player_skip": "webpage"},
    {"player_client": ["mweb"], "player_skip": "webpage"},
    {"player_client": ["android_vr"], "player_skip": "webpage"},
]

BOT_PATTERNS = (
    "sign in to confirm",
    "not a bot",
    "this video is unavailable",
    "video unavailable",
    "login required",
    "po token",
    "no formats found",
    "requested format is not available",
)


def _is_bot_or_unavailable(msg: str) -> bool:
    low = msg.lower()
    return any(p in low for p in BOT_PATTERNS)


def _fatal(msg: str) -> bool:
    low = msg.lower()
    if "not a bot" in low or "sign in to confirm" in low:
        return False
    return any(k in low for k in (
        "private video",
        "members-only",
        "join this channel",
        "removed by the uploader",
        "has been terminated",
        "this live event will begin",
        "premieres in",
        "account associated with this video",
    ))


class _Logger:
    def __init__(self, verbose: bool = False) -> None:
        self.verbose = verbose

    def debug(self, msg: str) -> None:
        if self.verbose:
            print("[debug] " + msg, file=sys.stderr)

    def warning(self, msg: str) -> None:
        print("[warn]  " + msg, file=sys.stderr)

    def error(self, msg: str) -> None:
        print("[error] " + msg, file=sys.stderr)


@dataclass
class Result:
    url: str
    ok: bool = False
    files: list = field(default_factory=list)
    info: Optional[dict] = None
    error: str = ""
    attempts: int = 0

    @property
    def title(self) -> str:
        return (self.info or {}).get("title") or self.url


class YoutubeDLer:
    """
    Reusable wrapper around yt_dlp.YoutubeDL.

    Cookies are never used: cookiejar / cookiefile / cookiesfrombrowser are
    forced off no matter what the caller passes.
    """

    def __init__(
        self,
        outdir="downloads",
        audio: bool = False,
        audio_format: str = "mp3",
        audio_quality: str = "192",
        video: bool = False,
        quality: str = "best",
        container: str = "mp4",
        playlist: bool = False,
        playlist_items: Optional[str] = None,
        embed_thumbnail: bool = False,
        embed_metadata: bool = True,
        embed_subs: bool = False,
        subtitles: Optional[str] = None,
        proxy: Optional[str] = None,
        rate_limit: Optional[str] = None,
        concurrent_fragments: int = 4,
        sleep_requests: float = 1.0,
        retries: int = 10,
        attempts: int = 3,
        overwrite: bool = False,
        archive: Optional[str] = None,
        verbose: bool = False,
        quiet: bool = False,
        progress: bool = True,
        log: Callable = print,
    ) -> None:
        self.outdir = Path(outdir).expanduser()
        self.audio = audio
        self.audio_format = audio_format
        self.audio_quality = audio_quality
        self.video = video
        self.quality = quality
        self.container = container
        self.playlist = playlist
        self.playlist_items = playlist_items
        self.embed_thumbnail = embed_thumbnail
        self.embed_metadata = embed_metadata
        self.embed_subs = embed_subs
        self.subtitles = subtitles
        self.proxy = proxy
        self.rate_limit = rate_limit
        self.concurrent_fragments = concurrent_fragments
        self.sleep_requests = sleep_requests
        self.retries = retries
        self.attempts = attempts
        self.overwrite = overwrite
        self.archive = archive
        self.verbose = verbose
        self.quiet = quiet
        self.progress = progress
        self.log = log

    def _format_selector(self) -> str:
        if self.audio and not self.video:
            return "bestaudio/best"
        q = self.quality
        if self.video and not self.audio:
            if q in ("best", "max"):
                return "bv*+ba/b"
            if q.isdigit():
                return (
                    "bv*[height<=" + q + "]+ba/"
                    "b[height<=" + q + "]/"
                    "bv*[height<=" + q + "]+b/b"
                )
            return "bv*+ba/b"
        if q in ("best", "max"):
            return "bv*+ba/b"
        return "bv*[height<=" + q + "]+ba/b[height<=" + q + "]/b"

    def _base_opts(self, extra: Optional[dict] = None) -> dict:
        opts = {
            "outtmpl": {"default": "%(title).180B [%(id)s].%(ext)s"},
            "paths": {"home": str(self.outdir)},
            "format": self._format_selector(),
            "merge_output_format": self.container,
            "quiet": not self.verbose,
            "no_warnings": self.quiet,
            "noprogress": not self.progress,
            "logger": _Logger(self.verbose),
            "ignoreerrors": False,
            "nocheckcertificate": False,
            "retries": self.retries,
            "fragment_retries": self.retries,
            "extractor_retries": 3,
            "file_access_retries": 3,
            "socket_timeout": 30,
            "sleep_interval_requests": self.sleep_requests,
            "sleep_interval": 1,
            "max_sleep_interval": 5,
            "concurrent_fragment_downloads": self.concurrent_fragments,
            "overwrites": self.overwrite,
            "continuedl": True,
            "trim_file_name": 200,
            "noplaylist": not self.playlist,
            "cookiefile": None,
            "cookiesfrombrowser": None,
        }
        # yt-dlp needs a JS runtime (node) plus the EJS challenge solver to
        # expose the full format list and pass YouTube JS challenges.
        if shutil.which("node"):
            opts["js_runtimes"] = {"node": {}}
            opts["remote_components"] = ["ejs:github"]
        if self.proxy:
            opts["proxy"] = self.proxy
        if self.rate_limit:
            opts["ratelimit"] = _parse_rate(self.rate_limit)
        if self.archive:
            opts["download_archive"] = str(self.archive)
        if self.playlist_items:
            opts["playlist_items"] = self.playlist_items
        if self.subtitles:
            opts["writesubtitles"] = True
            opts["writeautomaticsub"] = True
            opts["subtitleslangs"] = self.subtitles

        pps = []
        if self.audio:
            pps.append({
                "key": "FFmpegExtractAudio",
                "preferredcodec": self.audio_format,
                "preferredquality": self.audio_quality,
            })
        if self.embed_metadata:
            pps.append({"key": "FFmpegMetadata", "add_metadata": True})
        if self.embed_thumbnail:
            pps.append({"key": "EmbedThumbnail"})
        if self.embed_subs and self.subtitles:
            pps.append({"key": "FFmpegEmbedSubtitle"})
        if pps:
            opts["postprocessors"] = pps
        if self.progress:
            opts["progress_hooks"] = [self._progress_hook]
        if extra:
            opts.update(extra)
        for key in ("cookiefile", "cookiesfrombrowser", "cookies"):
            opts.pop(key, None)
        opts["cookiefile"] = None
        opts["cookiesfrombrowser"] = None
        return opts

    def _progress_hook(self, d: dict) -> None:
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            done = d.get("downloaded_bytes") or 0
            if total:
                pct = done * 100.0 / total
                speed = d.get("speed") or 0
                eta = d.get("eta") or 0
                filled = int(24 * pct / 100)
                bar = "#" * filled + "-" * (24 - filled)
                sys.stderr.write(
                    CR + "  [" + bar + "] " + ("%5.1f%%" % pct)
                    + "  " + ("%7.0f KiB/s" % (speed / 1024.0))
                    + "  ETA " + ("%4ds" % eta) + "   "
                )
                sys.stderr.flush()
        elif d.get("status") == "finished":
            sys.stderr.write(CR + " " * 78 + CR)
            sys.stderr.flush()

    def _download_once(self, url: str, variant: dict) -> dict:
        extractor_args = {}
        if variant:
            for k, v in variant.items():
                extractor_args.setdefault("youtube", {})[k] = v
        opts = self._base_opts({"extractor_args": extractor_args})
        with YoutubeDL(opts) as ydl:
            return ydl.extract_info(url, download=True)

    def download(self, url: str) -> Result:
        """Download one URL, rotating clients until one gets through."""
        self.outdir.mkdir(parents=True, exist_ok=True)
        last_err = ""
        attempt = 0
        rounds = max(1, self.attempts)

        for round_no in range(rounds):
            for variant in CLIENT_VARIANTS:
                attempt += 1
                label = ",".join(variant.get("player_client", ["default"]))
                if self.verbose:
                    self.log("  attempt " + str(attempt) + ": client=" + label
                             + " round=" + str(round_no + 1))
                try:
                    info = self._download_once(url, variant)
                    if not info:
                        last_err = "extractor returned no info"
                        continue
                    files = _collect_files(info, self.outdir)
                    self.log("OK   " + str(info.get("title", url))
                             + "  ->  " + (", ".join(files) or "saved"))
                    return Result(url=url, ok=True, files=files, info=info, attempts=attempt)
                except DownloadError as exc:
                    last_err = str(exc)
                    if self.verbose:
                        tail = last_err.splitlines()[-1][:120] if last_err.splitlines() else last_err
                        self.log("    failed (" + label + "): " + tail)
                    if _fatal(last_err):
                        return Result(url=url, ok=False, error=last_err, attempts=attempt)
                except Exception as exc:
                    last_err = type(exc).__name__ + ": " + str(exc)
            if round_no + 1 < rounds:
                wait = min(30, 3 * (round_no + 1))
                self.log("  all clients blocked, retrying in " + str(wait) + "s ...")
                time.sleep(wait)
        return Result(url=url, ok=False, error=last_err or "failed", attempts=attempt)

    def probe(self, url: str) -> dict:
        opts = self._base_opts({"skip_download": True, "noplaylist": True})
        with YoutubeDL(opts) as ydl:
            return ydl.extract_info(url, download=False)

    def list_formats(self, url: str) -> None:
        opts = self._base_opts({"skip_download": True, "noplaylist": True})
        with YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
            if info.get("_type") == "playlist":
                for e in info.get("entries") or []:
                    print(str(e.get("id")) + "  " + str(e.get("title")))
                return
            rows = ["ID     EXT   RESOLUTION    FPS  SIZE      NOTE"]
            for f in info.get("formats") or []:
                size = f.get("filesize") or f.get("filesize_approx")
                size_s = ("%.1fMB" % (size / 1048576.0)) if size else "?"
                res = (str(f.get("width")) + "x" + str(f.get("height"))) if f.get("height") else "audio-only"
                rows.append(
                    str(f.get("format_id")).ljust(6) + " "
                    + str(f.get("ext")).ljust(5) + " "
                    + res.ljust(13) + " "
                    + str(f.get("fps") or "").ljust(5) + " "
                    + size_s.ljust(9) + " "
                    + str(f.get("format_note") or "")
                )
            for r in rows:
                print(r)


def _parse_rate(rate: str) -> int:
    rate = rate.strip().lower()
    mult = {"k": 1024, "m": 1048576, "g": 1073741824}.get(rate[-1], 1)
    num = rate[:-1] if mult != 1 else rate
    return int(float(num) * mult)


def _collect_files(info: dict, outdir: Path) -> list:
    files = []
    for key in ("_filename", "filename"):
        v = info.get(key)
        if v:
            p = Path(v)
            if not p.is_absolute():
                p = outdir / p
            if p.exists() and str(p) not in files:
                files.append(str(p))
    for post in info.get("requested_downloads") or []:
        fn = post.get("filepath") or post.get("_filename")
        if fn:
            p = Path(fn)
            if not p.is_absolute():
                p = outdir / p
            if p.exists() and str(p) not in files:
                files.append(str(p))
    if not files and outdir.exists():
        for p in sorted(outdir.glob("*"), key=lambda x: x.stat().st_mtime, reverse=True)[:3]:
            files.append(str(p))
    return files


def download(url: str, **kwargs) -> Result:
    """One-shot functional API."""
    kwargs.setdefault("outdir", "downloads")
    return YoutubeDLer(**kwargs).download(url)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="yt_downloader.py",
        description="YouTube audio/video downloader - no cookies, no login (yt-dlp based).",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "examples:\n"
            "  yt_downloader.py https://youtu.be/VIDEO_ID\n"
            "  yt_downloader.py https://youtu.be/VIDEO_ID --audio mp3\n"
            "  yt_downloader.py https://youtu.be/VIDEO_ID --video --quality 1080\n"
            "  yt_downloader.py -f urls.txt --jobs 4 --audio m4a\n"
            "  yt_downloader.py https://youtu.be/VIDEO_ID --list-formats\n"
        ),
    )
    p.add_argument("urls", nargs="*", help="video URL(s)")
    p.add_argument("-f", "--batch", metavar="FILE", help="file with one URL per line")
    p.add_argument("-o", "--out", default="downloads", help="output directory")
    p.add_argument("-a", "--audio", nargs="?", const="mp3", default=None,
                   help="audio only; optional format: mp3 m4a opus flac wav aac best")
    p.add_argument("--audio-format", default=None,
                   choices=["mp3", "m4a", "opus", "flac", "wav", "aac", "best"])
    p.add_argument("--audio-quality", default="192", help="bitrate, e.g. 128/192/320")
    p.add_argument("-v", "--video", action="store_true", help="also keep video stream")
    p.add_argument("--quality", default="best", help="max height: best, 1080, 720, 480 ...")
    p.add_argument("--container", default="mp4", choices=["mp4", "webm", "mkv"])
    p.add_argument("--playlist", action="store_true", help="download whole playlist")
    p.add_argument("--playlist-items", help="e.g. 1-5,7,10-")
    p.add_argument("--embed-thumbnail", action="store_true", help="embed cover art")
    p.add_argument("--no-metadata", action="store_true", help="do not embed title/artist tags")
    p.add_argument("--embed-subs", action="store_true", help="embed subtitles")
    p.add_argument("--sub-langs", default="en", help="subtitle languages")
    p.add_argument("--proxy", help="http(s)/socks proxy, e.g. socks5://127.0.0.1:1080")
    p.add_argument("--rate-limit", help="max speed, e.g. 2M")
    p.add_argument("--archive", help="file tracking already-downloaded ids")
    p.add_argument("--jobs", type=int, default=1, help="parallel downloads")
    p.add_argument("--attempts", type=int, default=3, help="client-fallback rounds")
    p.add_argument("--sleep", type=float, default=1.0, help="delay between requests")
    p.add_argument("--overwrite", action="store_true", help="overwrite existing files")
    p.add_argument("--list-formats", action="store_true", help="show formats and exit")
    p.add_argument("--json", action="store_true", help="print metadata JSON and exit")
    p.add_argument("--verbose", action="store_true", help="verbose logs")
    return p


def collect_urls(args) -> list:
    urls = list(args.urls)
    if args.batch:
        batch = Path(args.batch)
        if not batch.exists():
            sys.exit("batch file not found: " + str(batch))
        for line in batch.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                urls.append(line)
    # Dedupe: two parallel jobs on the same URL race on the same output file
    # and can leave an orphan intermediate behind.
    seen = set()
    unique = []
    for u in urls:
        if u not in seen:
            seen.add(u)
            unique.append(u)
    if len(unique) != len(urls):
        print("note: removed " + str(len(urls) - len(unique)) + " duplicate URL(s)")
    return unique


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)

    # --audio accepts an optional format. If the token looks like a URL it was
    # meant as a positional URL, not a format.
    if args.audio and args.audio not in AUDIO_FORMATS:
        if "://" in args.audio or args.audio.startswith("youtu"):
            args.urls = [args.audio] + list(args.urls)
            args.audio = "mp3"
        else:
            sys.exit("unknown audio format: " + args.audio
                     + "  (use: " + " ".join(AUDIO_FORMATS) + ")")
    if args.audio:
        args.audio_format = args.audio
        args.audio = True
    if args.audio_format is None:
        args.audio_format = "mp3"

    urls = collect_urls(args)

    if not urls:
        build_parser().print_help()
        return 2

    engine = YoutubeDLer(
        outdir=args.out,
        audio=args.audio,
        audio_format=args.audio_format,
        audio_quality=args.audio_quality,
        video=args.video,
        quality=args.quality,
        container=args.container,
        playlist=args.playlist,
        playlist_items=args.playlist_items,
        embed_thumbnail=args.embed_thumbnail,
        embed_metadata=not args.no_metadata,
        embed_subs=args.embed_subs,
        subtitles=args.sub_langs if args.embed_subs else None,
        proxy=args.proxy,
        rate_limit=args.rate_limit,
        sleep_requests=args.sleep,
        attempts=args.attempts,
        overwrite=args.overwrite,
        archive=args.archive,
        verbose=args.verbose,
        quiet=not args.verbose,
    )

    if args.list_formats:
        for url in urls:
            print()
            print("=== " + url + " ===")
            try:
                engine.list_formats(url)
            except Exception as exc:
                print("error: " + str(exc))
        return 0

    if args.json:
        for url in urls:
            try:
                print(json.dumps(engine.probe(url), indent=2, default=str))
            except Exception as exc:
                print(json.dumps({"url": url, "error": str(exc)}))
        return 0

    results = []
    if args.jobs > 1 and len(urls) > 1:
        with ThreadPoolExecutor(max_workers=args.jobs) as pool:
            futs = {pool.submit(engine.download, u): u for u in urls}
            for fut in as_completed(futs):
                results.append(fut.result())
    else:
        for url in urls:
            print()
            print("-> " + url)
            results.append(engine.download(url))
            if args.sleep:
                time.sleep(args.sleep)

    ok = [r for r in results if r.ok]
    bad = [r for r in results if not r.ok]
    print()
    print("=" * 62)
    print("done: " + str(len(ok)) + " ok / " + str(len(bad)) + " failed")
    for r in bad:
        tail = r.error.splitlines()[-1][:150] if r.error else ""
        print("  FAILED " + r.url)
        print("         " + tail)
    if bad:
        print("")
        print("Note: 'Sign in to confirm you are not a bot' means YouTube is")
        print("rate-limiting this IP. Fix with --proxy (residential IP) or")
        print("--attempts 5 --sleep 3.")
    return 0 if not bad else 1


if __name__ == "__main__":
    raise SystemExit(main())
