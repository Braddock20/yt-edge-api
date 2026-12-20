# YT Edge API - the fastest YouTube audio/video API on Cloudflare Workers

**Live:** https://yt-edge-api.talesapi.workers.dev

A YouTube audio + video API running on Cloudflare's edge network.

| | |
|---|---|
| **No cookies** | never sent, never requested |
| **No login** | no account, no OAuth, no session |
| **No HTML scraping** | talks to YouTube's InnerTube player API directly |
| **No eval** | ANDROID / IOS clients return *unciphered* stream URLs |
| **Zero relay** | /yt returns a signed Google CDN URL; the client downloads from Google's edge |
| **Edge latency** | served from the nearest PoP worldwide |

Why it is fast: the API never proxies media bytes unless you ask (/stream).
It resolves a signed googlevideo.com URL and the client pulls the file
straight from Google's CDN at full speed.

---

## Endpoints

### GET /health

    {"ok":true,"service":"YT Edge API","colo":"IAD","time":"...","country":"US"}

### GET /resolve?url=&type=&quality=&codec=&format=

Best match as JSON. Every `url` in the response (`media.url`, `audio.url`,
`download.url`) is an edge relay link pinned to the exact itag it describes, so
it downloads from **any IP**. Each link carries the signed Google URL (`src`, restricted to googlevideo.com), so `/stream` serves it immediately instead of asking YouTube's player API a second time, which is what triggers "Sign in to confirm you're not a bot". If Google refuses the embedded URL (expired or a different egress IP) the Worker falls back to a fresh resolve. `rawUrl` is Google's own signed URL: it is bound
to the Worker's IP and only works for callers that share it - use `url`.
type: audio | video | both | progressive (default video)
quality: max height - 1080, 720, 480 (default best)
codec: avc1 | av01 | vp9     format: exact itag

~~~bash
curl "https://yt-edge-api.talesapi.workers.dev/resolve?url=https://youtu.be/dQw4w9WgXcQ&type=audio"
~~~

### GET /yt?url=&type=&quality=

**Media download through the edge.** Fastest reliable path - one
request, no JSON parsing. Range-aware, so resumable downloads work.
Use GET /direct for the zero-relay 302 to Google's CDN (it can 403 when the
client IP differs from the IP that resolved the URL).

~~~bash
curl -L -o song.m4a "https://yt-edge-api.talesapi.workers.dev/yt?url=https://youtu.be/dQw4w9WgXcQ&type=audio"
~~~

### GET /info?url=

Metadata only: title, author, duration, views, thumbnail, live flag.

### GET /formats?url=

Every available format with its relay `url` (works from any IP), the raw signed `rawUrl`, quality label, codecs and size.

### GET /stream?url=&type=&format=

Media proxied through the edge. `format=<itag>` serves exactly that itag (adaptive or progressive); an itag the video does not have returns a clear error instead of a different file. Range-aware (206 Partial Content), correct
Content-Type and Content-Disposition. Use it when a client needs same-origin
bytes; use /yt when it does not.

---

## Quick start

~~~bash
# audio, direct from Google's CDN
curl -L -o song.m4a "https://yt-edge-api.talesapi.workers.dev/yt?url=https://youtu.be/dQw4w9WgXcQ&type=audio"

# 1080p video (video-only stream, H.264 mp4)
curl -L -o video.mp4 "https://yt-edge-api.talesapi.workers.dev/yt?url=https://youtu.be/dQw4w9WgXcQ&type=video&quality=1080"

# video + audio separately, then mux locally
curl "https://yt-edge-api.talesapi.workers.dev/resolve?url=VIDEO&type=both" -o both.json
# .media.url = video, .audio.url = audio
ffmpeg -i video.mp4 -i audio.m4a -c copy final.mp4

# mp3 needs a transcode (Workers have no ffmpeg)
curl -L -o audio.m4a "https://yt-edge-api.talesapi.workers.dev/yt?url=VIDEO&type=audio"
ffmpeg -i audio.m4a -c:a libmp3lame -b:a 192k song.mp3
~~~

Python client:

~~~python
import requests

API = "https://yt-edge-api.talesapi.workers.dev"

r = requests.get(f"{API}/resolve", params={"url": "https://youtu.be/dQw4w9WgXcQ",
                                            "type": "audio"}).json()
print(r["video"]["title"], "->", r["download"]["url"])

with requests.get(f"{API}/yt", params={"url": "VIDEO_ID", "type": "audio"},
                  stream=True) as f:
    with open("out.m4a", "wb") as fh:
        for chunk in f.iter_content(1 << 16):
            fh.write(chunk)
~~~

---

## Notes and limits

- Public videos only. No DRM, no paid, age-gated or geo-blocked content, no
  region bypass. The API has no cookies, so it only sees what an anonymous
  visitor sees.
- Direct URLs are signed by Google and expire (about 6 hours) and are bound
  to the IP that requested them - resolve a fresh URL instead of storing one.
- Video streams are video-only (muxing needs ffmpeg); type=progressive
  returns a single 360p audio+video file, type=both returns both parts.
- mp3 is not available directly - Workers cannot transcode. The API returns
  m4a (AAC) and webm (Opus); convert client-side.
- CORS is open on every endpoint, so it works from browsers and mobile apps.

## Known limits (measured, not guessed)

- **Edge-IP download cap.** For some videos YouTube serves anonymous
  datacenter requests only a capped window of the stream (measured here:
  ~400 KB for itag 139, ~1 MB for itag 140). The API re-signs and retries
  automatically, but the cap is YouTube-side. When you hit it, fetch from a
  residential IP: use `GET /direct` from your own machine, or run the local
  `yt_downloader.py` CLI from home (it supports `--proxy`).
- **Bot check / PO tokens.** YouTube increasingly answers anonymous
  datacenter IPs (Cloudflare included) with "Sign in to confirm you're not a
  bot" or capped streams; yt-dlp now lists PO tokens as required for the
  ANDROID, IOS and ANDROID_VR clients. The Worker asks all three, keeps every
  client's error in the response, and retries, but it cannot remove that check.
  For videos that stay blocked, run `cli/yt_downloader.py` from a home
  connection.
- **One itag per download.** Range requests must all come from the same
  format or the file is corrupt. The API pins the chosen itag in the edge
  cache and returns it as the `X-Format-Itag` response header; force one
  explicitly with `?format=139`. The largest audio variant is the full
  stream - the small ones are previews.
- `type=audio` returns AAC (m4a). Opus/WebM variants are also listed by
  `/formats` but some are preview-capped.

## Optional: signed-in cookie

Set the Worker secret `YT_COOKIE` (a browser `Cookie` header from a signed-in
YouTube session). It is sent only to youtube.com's player endpoint, never to
Google's media servers, and never returned by the API. `/health` shows
`"cookie": true` when it is set. The deploy workflow copies the GitHub Actions
secret `YT_COOKIE` into the Worker on every push. It is a full Google session:
treat it like a password, prefer a throwaway account, never commit it.

## Deploy

~~~bash
npm i -g wrangler
wrangler deploy            # wrangler.toml is included
~~~