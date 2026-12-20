#!/usr/bin/env python3
"""Tiny client for the YT Edge API (Cloudflare Workers).

    python3 client.py https://youtu.be/dQw4w9WgXcQ --audio
    python3 client.py https://youtu.be/dQw4w9WgXcQ --video --quality 1080
"""
import argparse
import json
import sys
import urllib.parse
import urllib.request

API = "https://yt-edge-api.talesapi.workers.dev"


def get_json(path, params):
    url = API + path + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": "yt-edge-client/1.0"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode())


def download(url, kind, quality):
    target = API + "/yt?" + urllib.parse.urlencode(
        {"url": url, "type": kind, "quality": quality})
    req = urllib.request.Request(target, headers={"User-Agent": "yt-edge-client/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp:
        disp = resp.headers.get("Content-Disposition", "")
        name = disp.split("filename=")[-1].strip(chr(34)) or "out.bin"
        with open(name, "wb") as fh:
            while True:
                chunk = resp.read(1 << 16)
                if not chunk:
                    break
                fh.write(chunk)
    return name


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("url")
    ap.add_argument("--audio", action="store_true")
    ap.add_argument("--video", action="store_true")
    ap.add_argument("--quality", default="best")
    ap.add_argument("--info", action="store_true")
    args = ap.parse_args()

    if args.info:
        print(json.dumps(get_json("/info", {"url": args.url}), indent=2))
        return 0

    kind = "audio" if args.audio else "video"
    print("saved:", download(args.url, kind, args.quality))
    return 0


if __name__ == "__main__":
    sys.exit(main())