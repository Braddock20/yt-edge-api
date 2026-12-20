# YouTube Downloader (no cookies, no login)

A YouTube **audio + video downloader** written in Python on top of
[yt-dlp](https://github.com/yt-dlp/yt-dlp) - the same library every serious
open-source YouTube downloader is built on (youtube-dl's successor).

**No cookies. No account. No login.** The cookie jar is explicitly disabled in
code, so it cannot be enabled by accident.

---

## Install

~~~bash
cd yt-dlp-downloader
pip install -r requirements.txt     # yt-dlp (and nothing else)
~~~

Requirements:

| Need        | Why                                  | If missing                                  |
|-------------|--------------------------------------|---------------------------------------------|
| Python 3.9+ | runs the script                       | -                                           |
| yt-dlp      | the actual extractor                  | pip install -U yt-dlp                       |
| ffmpeg      | mp3/m4a conversion, merging, tags     | apt install ffmpeg / brew install ffmpeg   |
| node        | solves YouTube JS challenges         | apt install nodejs / brew install node     |
| deno        | optional alternative JS runtime       | https://deno.com                            |

node (or deno) matters: without a JS runtime YouTube hides part of the
format list and downloads can fail on signature checks. The script enables
node automatically and pulls yt-dlp's EJS challenge solver
(ejs:github) on first use.

Check everything at once:

~~~bash
python3 yt_downloader.py --help
yt-dlp --version && ffmpeg -version | head -1 && node --version
~~~

## Usage

~~~bash
# best mp4 video (video + audio merged)
python3 yt_downloader.py "https://youtu.be/VIDEO_ID"

# audio only
python3 yt_downloader.py "https://youtu.be/VIDEO_ID" --audio mp3
python3 yt_downloader.py "https://youtu.be/VIDEO_ID" --audio m4a
python3 yt_downloader.py "https://youtu.be/VIDEO_ID" --audio opus -o music

# video capped at 1080p
python3 yt_downloader.py "https://youtu.be/VIDEO_ID" --video --quality 1080

# both streams, mp4 container, with cover art + tags
python3 yt_downloader.py "https://youtu.be/VIDEO_ID" --video --quality 720 \
        --embed-thumbnail --audio m4a

# what formats are available
python3 yt_downloader.py "https://youtu.be/VIDEO_ID" --list-formats

# metadata as JSON (no download)
python3 yt_downloader.py "https://youtu.be/VIDEO_ID" --json

# batch: one URL per line, 4 at a time
python3 yt_downloader.py -f urls.txt --jobs 4 --audio mp3

# playlist (first 5 items)
python3 yt_downloader.py "https://youtube.com/playlist?list=PLxxxx" \
        --playlist --playlist-items 1-5
~~~

### Options

| Flag | Meaning |
|------|---------|
| -a, --audio [fmt]  | audio only; optional format mp3/m4a/opus/flac/wav/aac |
| --audio-format     | audio codec (same list) |
| --audio-quality    | bitrate, default 192 |
| -v, --video        | keep the video stream as well |
| --quality          | max height: best, 1080, 720, 480 ... |
| --container        | mp4 / webm / mkv |
| --playlist         | allow playlist downloads |
| --playlist-items   | e.g. 1-5,7,10- |
| --embed-thumbnail  | embed cover art |
| --embed-subs       | download + embed subtitles (--sub-langs en) |
| --no-metadata      | skip title/artist tags |
| --proxy URL        | route through a proxy (socks5://host:port) |
| --rate-limit 2M    | cap download speed |
| --archive FILE     | remember downloaded ids, skip them next time |
| --jobs N           | parallel downloads |
| --attempts N       | how many client-fallback rounds (default 3) |
| --sleep 2          | seconds between requests (polite pacing) |
| --overwrite        | re-download existing files |
| --list-formats     | show available formats |
| --json             | print metadata JSON |
| --verbose          | full logs |

### Use it from Python

~~~python
from yt_downloader import download, YoutubeDLer

r = download("https://youtu.be/VIDEO_ID", audio=True, audio_format="mp3",
             outdir="downloads")
print(r.ok, r.title, r.files)

# reuse one configured engine for many URLs
engine = YoutubeDLer(outdir="downloads", audio=True, video=True, quality="720")
for url in urls:
    print(engine.download(url).ok)
~~~

## How the no-cookie part works

YouTube answers anonymous requests from different player endpoints (web, tv,
mweb, ios, android_vr, web_embedded). Each one is treated as a different
client, and YouTube's anti-bot check treats them independently.

So the downloader keeps a **fallback chain**: if a client gets blocked, it
retries the same video with the next client, then the next one, and after
every full pass it waits and tries again.

| # | client | # | client |
|---|--------|---|--------|
| 1 | yt-dlp default | 7 | ios |
| 2 | tv | 8 | tv + skip webpage |
| 3 | web_safari | 9 | web_safari + skip webpage |
| 4 | mweb | 10 | mweb + skip webpage |
| 5 | android_vr | 11 | android_vr + skip webpage |
| 6 | web_embedded | | |

The webpage skip matters because the HTML page fetch is the most common
trigger for the bot interstitial - skipping it often bypasses the check on
its own.

## Troubleshooting: "Sign in to confirm you're not a bot"

That message is **not** about cookies and it does **not** mean the video is
private. It means YouTube does not trust the IP address the request comes
from. Datacenter / VPS / CI IPs (AWS, DigitalOcean, Hetzner, this sandbox)
get this far more often than residential IPs.

What actually helps, in order:

1. **Run it from your own machine / home IP.** The script is identical; a
   residential IP is not flagged.
2. **Use a proxy with a residential IP:**
   ~~~bash
   python3 yt_downloader.py URL --proxy socks5://user:pass@host:1080
   python3 yt_downloader.py URL --proxy http://user:pass@host:8080
   ~~~
3. **Slow down and retry:** --attempts 5 --sleep 3
4. **Parallelism kills it:** keep --jobs 1 on a flagged IP.
5. **Make sure node is installed**, otherwise YouTube's JS challenge is
   never solved and downloads fail with confusing errors.

If a video is genuinely private, members-only, age-gated or geo-blocked,
this script will not and should not touch it.

## Notes and limits

- Public videos only. No DRM, no paid content, no region bypass.
- The script never sends cookies and never logs in, so it can only see what
  an anonymous visitor can see.
- Playlist, subtitle and thumbnail features depend on what the anonymous
  client is allowed to see.
- Always respect the copyright of what you download.
