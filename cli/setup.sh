#!/usr/bin/env bash
# setup.sh - one-shot environment check for the no-cookie YouTube downloader.
set -u

echo "== Python =="
python3 -c 'import sys; print("python", sys.version.split()[0])' || {
  echo "ERROR: python3 is required"; exit 1; }

echo "== yt-dlp =="
if python3 -c "import yt_dlp" 2>/dev/null; then
  python3 -c "import yt_dlp; print('yt-dlp', yt_dlp.version.__version__)"
else
  echo "installing yt-dlp ..."
  pip install -U yt-dlp || pip3 install -U yt-dlp || {
    echo "ERROR: could not install yt-dlp"; exit 1; }
fi

echo "== ffmpeg (needed for mp3/m4a + merging) =="
if command -v ffmpeg >/dev/null 2>&1; then
  ffmpeg -version | head -1
else
  echo "MISSING: apt install ffmpeg   |   brew install ffmpeg"
fi

echo "== JS runtime (node or deno) =="
if command -v node >/dev/null 2>&1; then
  node --version
elif command -v deno >/dev/null 2>&1; then
  deno --version | head -1
else
  echo "MISSING: apt install nodejs   |   brew install node"
fi

echo
echo "Ready. Try:"
echo "  python3 yt_downloader.py https://youtu.be/VIDEO_ID --audio mp3"
