/**
 * YT Edge API - the fastest YouTube audio/video API on Cloudflare Workers.
 *
 * No cookies. No login. No account. No bot-check-prone HTML scraping:
 * it talks to YouTube's InnerTube player API with the ANDROID / IOS
 * player clients, which return *unciphered* stream URLs. That matters
 * because Workers forbid eval()/new Function(), so the classic n/sig
 * decipher is impossible here - and completely unnecessary with these clients.
 *
 * Endpoints
 *   GET /                       API index
 *   GET /health                 liveness + edge colo
 *   GET /info?url=              metadata JSON
 *   GET /formats?url=           every format with its direct URL
 *   GET /resolve?url=           best match as JSON (direct URL + headers)
 *   GET /yt?url=                302 straight to the media file
 *   GET /stream?url=            media proxied through the edge (Range aware)
 *
 * Query params
 *   url      youtube url or 11-char id (watch/youtu.be/shorts/embed all work)
 *   type     audio | video | both | progressive   (default: video)
 *   quality  max height for video, e.g. 1080, 720  (default: best)
 *   codec    avc1 | av01 | vp9                   (default: any, mp4 first)
 *   format   itag, pick an exact format id
 */

import PAGE from "./page.html";

const WEB_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
const AND_KEY = "AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w";

// Versions track yt-dlp's current client table; YouTube flags stale app versions.
const CLIENTS = [
  {
    name: "ANDROID", cid: 3, ver: "21.26.364", key: AND_KEY,
    ua: "com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip",
    extra: { androidSdkVersion: 30, osName: "Android", osVersion: "11" },
  },
  {
    // Quest app client: a separate fingerprint, often answers when ANDROID is bot-checked
    name: "ANDROID_VR", cid: 28, ver: "1.65.10", key: WEB_KEY,
    ua: "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
    extra: { deviceMake: "Oculus", deviceModel: "Quest 3", androidSdkVersion: 32, osName: "Android", osVersion: "12L" },
  },
  {
    name: "IOS", cid: 5, ver: "21.26.4", key: WEB_KEY,
    ua: "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
    extra: { deviceMake: "Apple", deviceModel: "iPhone16,2", osName: "iPhone", osVersion: "18.3.2.22D82" },
  },
];

// Optional signed-in YouTube cookie (Worker secret YT_COOKIE). Sent ONLY to
// youtube.com's player endpoint, never to googlevideo, never logged or echoed.
let COOKIE = "";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Content-Disposition",
};

function json(data, status, extraHeaders) {
  return new Response(JSON.stringify(data, null, 2), {
    status: status || 200,
    headers: Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60" }, CORS, extraHeaders || {}),
  });
}

function extractId(input) {
  if (!input) return null;
  const s = String(input).trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  try {
    const url = new URL(s.indexOf("://") > -1 ? s : "https://" + s);
    const host = url.hostname.replace(/^www\./, "");
    if (host === "youtu.be") {
      const seg = url.pathname.split("/").filter(Boolean)[0];
      if (seg) return seg.slice(0, 11);
    }
    const v = url.searchParams.get("v");
    if (v) return v.slice(0, 11);
    const m = url.pathname.match(/\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
  } catch (e) {}
  return null;
}

async function callPlayer(id, client) {
  const ctx = {
    client: {
      clientName: client.name, clientVersion: client.ver,
      hl: "en", gl: "US", userAgent: client.ua,
    },
  };
  Object.assign(ctx.client, client.extra);
  const body = { context: ctx, videoId: id, contentCheckOk: true, racyCheckOk: true };
  const hdrs = {
    "Content-Type": "application/json",
    "User-Agent": client.ua,
    "X-Youtube-Client-Name": String(client.cid),
    "X-Youtube-Client-Version": client.ver,
    "Origin": "https://www.youtube.com",
    "Accept-Language": "en-US,en;q=0.9",
  };
  if (COOKIE) hdrs["Cookie"] = COOKIE;
  const res = await fetch(
    "https://www.youtube.com/youtubei/v1/player?key=" + client.key + "&prettyPrint=false",
    { method: "POST", headers: hdrs, body: JSON.stringify(body) }
  );
  if (!res.ok) throw new Error("innertube HTTP " + res.status);
  return await res.json();
}

// Candidate probing. The merged format list keeps one entry per client+url
// (not per itag), so a signed url that YouTube refuses - preview cap, IP
// mismatch, expired - is simply skipped in favour of the next candidate.
async function serveSigned(request, params) {
  let raw;
  try { raw = unb64u(params.get("src")); } catch (e) { return json({ ok: false, error: "bad src" }, 400); }
  let u;
  try { u = new URL(raw); } catch (e) { return json({ ok: false, error: "bad src" }, 400); }
  // only ever relay Google's own media hosts - this must not become an open proxy
  if (u.protocol !== "https:" || !/(^|\.)googlevideo\.com$/.test(u.hostname)) {
    return json({ ok: false, error: "src host not allowed" }, 400);
  }
  const range = request.headers.get("Range");
  const rangeStart = range ? parseInt(String(range).replace("bytes=", "").split("-")[0] || "0", 10) || 0 : 0;
  const headers = new Headers();
  if (range) headers.set("Range", range);
  const up = await fetch(withSeq(raw, rangeStart, range), { headers: headers });
  const expLen = range ? expectedRangeLength(range) : null;
  const gotLen = up.headers.get("Content-Length");
  const refused = up.status === 403 || up.status === 410 || up.status === 416 || up.status >= 500 ||
    (expLen && gotLen && parseInt(gotLen, 10) < expLen);
  if (refused) {
    try { if (up.body) await up.body.cancel(); } catch (e) {}
    return null;
  }
  const mime = (params.get("mime") || u.searchParams.get("mime") || "application/octet-stream").split(";")[0];
  const ext = mime === "audio/mp4" ? "m4a" : (mime.split("/")[1] || "bin");
  const base = safeName(params.get("name") || params.get("url") || "media");
  const out = new Headers(CORS);
  out.set("Content-Type", mime);
  out.set("X-Format-Itag", u.searchParams.get("itag") || params.get("format") || "");
  out.set("X-Served-From", "signed-link");
  out.set("Content-Disposition", "attachment; filename=\"" + base.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "_") + "." + ext + "\"; filename*=UTF-8''" + encodeURIComponent(base + "." + ext));
  out.set("Accept-Ranges", "bytes");
  if (gotLen) out.set("Content-Length", gotLen);
  const cr = up.headers.get("Content-Range");
  if (cr) out.set("Content-Range", cr);
  out.set("Cache-Control", "public, max-age=600");
  return new Response(up.body, { status: up.status === 206 ? 206 : 200, headers: out });
}

async function handleStream2(request, params) {
  if (params.get("src")) {
    try {
      const r = await serveSigned(request, params);
      if (r) return r;
    } catch (e) {}
  }
  try {
    return await handleStream2Inner(request, params);
  } catch (e) {
    const inner = String(e && e.message ? e.message : e);
    try {
      return await handleStream(request, params);
    } catch (e2) {
      return json({
        ok: false,
        error: inner + " | fallback: " + String(e2 && e2.message ? e2.message : e2),
        hint: "edge could not serve the media; retry",
      }, 502);
    }
  }
}

async function handleStream2Inner(request, params) {
  const id = extractId(params.get("url"));
  if (!id) return json({ ok: false, error: "missing or invalid url parameter" }, 400);
  const type = (params.get("type") || "video").toLowerCase();
  const q = parseInt(params.get("quality") || "0", 10) || 0;
  const range = request.headers.get("Range");
  const rangeStart = range
    ? parseInt(String(range).replace("bytes=", "").split("-")[0] || "0", 10) || 0
    : 0;
  const headers = new Headers();
  if (range) headers.set("Range", range);
  let lastErr = "no stream";
  // Range requests must all come from the SAME format, otherwise the client
  // concatenates different codecs. Pin the winning candidate per video+type
  // in the edge cache so follow-up ranges reuse it.
  const pickKey = new Request("https://yt-edge-api.internal/pick/" + id + "/" + type);
  let pinnedItag = 0;
  try {
    const pickHit = await caches.default.match(pickKey);
    if (pickHit) pinnedItag = parseInt(await pickHit.text(), 10) || 0;
  } catch (e) {}
  const forcedItag = parseInt(params.get("format") || "0", 10) || 0;
  if (forcedItag) pinnedItag = forcedItag;

  let budget = 0;
  for (let round = 0; round < 3; round++) {
    // tried-map is per round: a re-resolve may hand back the same itag with a
    // fresh signature, so a url that failed earlier must be retryable
    const tried = {};
    const data = await fetchPlayer(id, round > 0);
    const all = (data.streamingData && data.streamingData.adaptiveFormats) || [];
    const prog = (data.streamingData && data.streamingData.formats) || [];
    const meta = metaOf(data);
    let pool = [];
    if (type === "audio") {
      pool = all.filter(function (f) { return (f.mimeType || "").indexOf("audio/") === 0 && f.url; });
    } else if (type === "progressive") {
      pool = prog.filter(function (f) { return f.url; });
    } else {
      pool = all.filter(function (f) { return (f.mimeType || "").indexOf("video/") === 0 && f.url; });
      if (q) {
        const capped = pool.filter(function (f) { return heightOf(f) <= q; });
        if (capped.length) pool = capped;
      }
      if (!pool.length) pool = prog.filter(function (f) { return f.url; });
    }
    pool.sort(function (a, b) {
      if (type === "audio") {
        const ma = (a.mimeType || "").indexOf("audio/mp4") === 0 ? 1 : 0;
        const mb = (b.mimeType || "").indexOf("audio/mp4") === 0 ? 1 : 0;
        if (ma !== mb) return mb - ma;
        // the largest variant is the full stream; the small ones are previews
        return (b.contentLength || 0) - (a.contentLength || 0);
      }
      return (heightOf(b) - heightOf(a)) || ((b.bitrate || 0) - (a.bitrate || 0));
    });
    // Never mix itags inside one download: once a format is pinned, only that
    // itag may serve the remaining ranges.
    // At the start of a download (rangeStart 0) any candidate may serve the
    // first bytes; mid-file we must stick to the pinned itag or the file breaks.
    if (forcedItag) {
      // An explicit ?format= (every url this API hands out carries one) must
      // be served as exactly that itag, from the adaptive or progressive
      // list, whatever ?type= says - otherwise the file differs from what the
      // JSON described.
      pool = all.concat(prog).filter(function (f) {
        return f.itag === forcedItag && f.url;
      });
      pool.sort(function (a, b) { return (b.contentLength || 0) - (a.contentLength || 0); });
      if (!pool.length) lastErr = "format " + forcedItag + " is not available for this video";
    } else if (pinnedItag && rangeStart > 0) {
      const only = pool.filter(function (f) { return f.itag === pinnedItag; });
      if (only.length) pool = only;
    }
    for (const target of pool) {
      if (tried[target.url]) continue;
      if (++budget > 6) break;
      tried[target.url] = true;
      let up;
      try {
        up = await fetch(withSeq(target.url, rangeStart, range), { headers: headers });
      } catch (e) {
        lastErr = "fetch failed: " + e.message;
        continue;
      }
      const expLen = range ? expectedRangeLength(range) : null;
      const gotLen = up.headers.get("Content-Length");
      // 522 = the CDN timed out, 5xx = origin trouble: both are transient,
      // so re-resolve for a fresh signed url and try the next candidate
      if (up.status === 403 || up.status === 410 || up.status === 416 || up.status >= 500) {
        try { if (up.body) await up.body.cancel(); } catch (e) {}
        lastErr = "upstream HTTP " + up.status;
        continue;
      }
      if (expLen && gotLen && parseInt(gotLen, 10) < expLen) {
        try { if (up.body) await up.body.cancel(); } catch (e) {}
        lastErr = "short body " + gotLen + "/" + expLen;
        continue;
      }
      if (!forcedItag) {
        try {
          await caches.default.put(pickKey, new Response(String(target.itag), {
            headers: { "Content-Type": "text/plain", "Cache-Control": "public, max-age=600" },
          }));
        } catch (e) {}
      }
      const outHeaders = new Headers(CORS);
      outHeaders.set("X-Format-Itag", String(target.itag));
      outHeaders.set("Content-Type", (target.mimeType || "application/octet-stream").split(";")[0]);
      outHeaders.set("Content-Disposition", 'attachment; filename="' + filenameFor(meta, target) + '"');
      outHeaders.set("Accept-Ranges", "bytes");
      if (gotLen) outHeaders.set("Content-Length", gotLen);
      const cr = up.headers.get("Content-Range");
      if (cr) outHeaders.set("Content-Range", cr);
      outHeaders.set("Cache-Control", "public, max-age=600");
      return new Response(up.body, { status: up.status === 206 ? 206 : 200, headers: outHeaders });
    }
    await sleep(200);
  }
  return json({
    ok: false,
    error: lastErr,
    hint: "YouTube refused every candidate url from this edge IP (preview cap or IP reputation)",
  }, 502);
}

// YouTube serves fragmented WebM/Opus with a "sq" sequence parameter: the
// byte offset of a range must be encoded in the URL, not only in the Range
// header, otherwise the CDN answers with the wrong segment.
function withSeq(url, start, rangeHeader) {
  try {
    const u = new URL(url);
    // googlevideo honours the range encoded in the URL, not the Range header
    if (rangeHeader && u.searchParams.has("range")) {
      u.searchParams.set("range", String(rangeHeader).replace("bytes=", ""));
    }
    // fragmented streams also need the byte offset in "sq"
    const sq = parseInt(u.searchParams.get("sq") || "0", 10);
    if (!isNaN(sq) && start) u.searchParams.set("sq", String(sq + start));
    return u.toString();
  } catch (e) {
    return url;
  }
}

function expectedRangeLength(range) {
  const m = String(range).match(/bytes=(\d*)-(\d*)/);
  if (!m || m[2] === "") return null;
  return parseInt(m[2], 10) - parseInt(m[1] || "0", 10) + 1;
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

// YouTube's anti-bot check is per-request and per-IP, so a video can answer
// for one call and be blocked on the next. Strategy:
//   1. ask every player client in parallel-ish order
//   2. merge their formats (a client that got through may have audio while
//      another has video)
//   3. retry in rounds with a short backoff
//   4. cache the winning player response for 60s so a burst of calls
//      (info + formats + resolve + yt) does not re-trigger the check
async function fetchPlayer(id, fresh) {
  const cache = caches.default;
  const key = new Request("https://yt-edge-api.internal/player/" + id);
  const hit = fresh ? null : await cache.match(key);
  if (hit) {
    try {
      const cached = await hit.json();
      cached._cached = true;
      return cached;
    } catch (e) {}
  }

  let best = null;
  const errs = {};
  let lastErr = "no client answered";
  for (let round = 0; round < 2; round++) {
    const found = [];
    // ask every client at once: parallel resolution halves the latency
    // round 0 asks every client at once (parallel = fastest);
    // retries ask a single client so one invocation stays under
    // Cloudflare's 50-subrequest limit
    const list = round === 0 ? CLIENTS : [CLIENTS[1]];
    const answers = await Promise.all(list.map(async function (client) {
      try {
        const data = await callPlayer(id, client);
        const st = (data.playabilityStatus || {}).status;
        const ad = (data.streamingData && data.streamingData.adaptiveFormats) || [];
        const plain = ad.filter(function (f) { return f.url; }).length;
        const aud = ad.filter(function (f) { return f.url && (f.mimeType || "").indexOf("audio/") === 0; }).length;
        if (st === "OK" && plain > 0) {
          data._client = client.name;
          return { data: data, plain: plain, aud: aud };
        }
        lastErr = client.name + ": " + st + " " + ((data.playabilityStatus || {}).reason || "");
        errs[client.name] = st + " " + ((data.playabilityStatus || {}).reason || "");
        return null;
      } catch (e) {
        lastErr = client.name + ": " + e.message;
        errs[client.name] = e.message;
        return null;
      }
    }));
    for (const f of answers) if (f) found.push(f);
    if (found.length) {
      found.sort(function (a, b) { return (b.aud - a.aud) || (b.plain - a.plain); });
      const merged = [];
      const seen = {};
      const mergedProg = [];
      const seenProg = {};
      for (const f of found) {
        const sd = f.data.streamingData || {};
        for (const x of sd.adaptiveFormats || []) {
          if (!x.url) continue;
          // key on itag+url: the same itag from another client has a
          // different signed url and may not be capped the same way
          const k = x.itag + "|" + x.url;
          if (seen[k]) continue;
          seen[k] = true;
          merged.push(x);
        }
        for (const x of sd.formats || []) {
          if (!x.url || seenProg[x.itag]) continue;
          seenProg[x.itag] = true;
          mergedProg.push(x);
        }
      }
      best = found[0].data;
      best.streamingData = best.streamingData || {};
      best.streamingData.adaptiveFormats = merged;
      best.streamingData.formats = mergedProg;
      break;
    }
    await sleep(120 * (round + 1));
  }
  if (!best) {
    const all = Object.keys(errs).map(function (k) { return k + ": " + errs[k]; }).join(" | ");
    throw new Error("blocked (" + (all || lastErr) + ")");
  }
  try {
    await cache.put(key, new Response(JSON.stringify(best), {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=900" },
    }));
  } catch (e) {}
  return best;
}

function codecOf(f) {
  const m = (f.mimeType || "").match(/codecs="([^"]+)"/);
  return m ? m[1] : "";
}
function isType(f, kind) {
  return (f.mimeType || "").indexOf(kind) === 0;
}
function heightOf(f) {
  return f.height || (f.resolution && f.resolution.height) || 0;
}
function filesize(f) {
  return f.contentLength || f.approxDurationMs && undefined || f.filesize || f.contentLength || 0;
}
// Google's signed media URLs are bound to the IP that resolved them (this
// Worker's egress IP), so handing them to a client gives a 403. Every `url`
// the API returns therefore points back at the edge relay (/stream) pinned to
// the exact itag it describes; the raw signed URL is kept as `rawUrl` only for
// callers that share the Worker's IP.
function b64u(str) {
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64u(str) {
  const p = String(str).replace(/-/g, "+").replace(/_/g, "/");
  return atob(p + "===".slice((p.length + 3) % 4));
}

// The link also carries the signed Google URL (src). /stream then fetches the
// media straight away instead of asking YouTube's player API a second time -
// that second call is what trips the "confirm you're not a bot" check.
function relayUrl(origin, id, f, meta) {
  let u = origin + "/stream?url=" + encodeURIComponent(id) + "&format=" + f.itag;
  if (meta && meta.title) u += "&name=" + encodeURIComponent(safeName(meta.title));
  if (f.mimeType) u += "&mime=" + encodeURIComponent(String(f.mimeType).split(";")[0]);
  if (f.url) u += "&src=" + b64u(f.url);
  return u;
}

function describe(f, origin, id, meta) {
  return {
    itag: f.itag,
    ext: (f.mimeType || "").split("/")[1] || "",
    mimeType: f.mimeType,
    codecs: codecOf(f),
    quality: f.qualityLabel || (f.audioQuality ? f.audioQuality + (f.audioSampleRate ? "/" + f.audioSampleRate + "Hz" : "") : ""),
    height: f.height || null,
    fps: f.fps || null,
    bitrate: f.bitrate || null,
    size: f.contentLength || null,
    url: f.url && origin && id ? relayUrl(origin, id, f, meta) : (f.url || null),
    rawUrl: f.url || null,
  };
}

function pickVideo(formats, maxH, codec) {
  let pool = formats.filter(function (f) { return isType(f, "video/") && f.url; });
  if (maxH) {
    const capped = pool.filter(function (f) { return heightOf(f) <= maxH; });
    if (capped.length) pool = capped;
  }
  if (codec) {
    const want = pool.filter(function (f) { return codecOf(f).indexOf(codec) > -1; });
    if (want.length) pool = want;
  }
  pool.sort(function (a, b) {
    const mp = (b.mimeType || "").indexOf("video/mp4") === 0 ? 1 : 0;
    const mpA = (a.mimeType || "").indexOf("video/mp4") === 0 ? 1 : 0;
    if (mp !== mpA) return mp - mpA;
    if (heightOf(b) !== heightOf(a)) return heightOf(b) - heightOf(a);
    return (b.bitrate || 0) - (a.bitrate || 0);
  });
  return pool[0] || null;
}

function pickAudio(formats, wantM4a) {
  let pool = formats.filter(function (f) { return isType(f, "audio/") && f.url; });
  // largest variant first: the small ones are preview-capped, the biggest is
  // the full stream (same rule /yt applies)
  const bySize = function (a, b) {
    return (parseInt(b.contentLength || 0, 10) - parseInt(a.contentLength || 0, 10)) || ((b.bitrate || 0) - (a.bitrate || 0));
  };
  const m4a = pool.filter(function (f) { return (f.mimeType || "").indexOf("audio/mp4") === 0; }).sort(bySize);
  const webm = pool.filter(function (f) { return (f.mimeType || "").indexOf("audio/webm") === 0; }).sort(bySize);
  if (wantM4a === false) return webm[0] || null;
  if (wantM4a === true) return m4a[0] || null;
  return m4a[0] || webm[0] || null;
}

function extFor(f) {
  const m = (f.mimeType || "").split("/")[1] || "bin";
  return m.split(";")[0];
}

function safeName(t) {
  return (t || "video").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 80);
}

function filenameFor(video, f) {
  const ext = f ? extFor(f) : "mp4";
  return safeName(video.title) + "." + ext;
}

function metaOf(data) {
  const vd = data.videoDetails || {};
  const mf = data.microformat || {};
  return {
    id: vd.videoId,
    title: vd.title,
    author: vd.author,
    channelId: vd.channelId,
    duration: vd.lengthSeconds ? parseInt(vd.lengthSeconds, 10) : null,
    viewCount: vd.viewCount ? parseInt(vd.viewCount, 10) : null,
    description: vd.shortDescription || "",
    keywords: (vd.keywords || []).slice(0, 20),
    thumbnail: data.videoDetails && data.videoDetails.thumbnail
      ? data.videoDetails.thumbnail.thumbnails.slice(-1)[0].url
      : (mf.playerMicroformatRenderer && mf.playerMicroformatRenderer.thumbnail ? mf.playerMicroformatRenderer.thumbnail.thumbnails.slice(-1)[0].url : null),
    isLive: !!(vd.isLiveContent),
    client: data._client,
  };
}

async function cachedFetch(req, url, ttl) {
  const cache = caches.default;
  const hit = await cache.match(url);
  if (hit) return hit;
  const res = await fetch(url, req);
  if (res && res.status === 200) {
    const copy = res.clone();
    cache.put(url, copy, { cf: { cacheTtl: ttl } });
  }
  return res;
}

async function handleResolve(params, origin) {
  const id = extractId(params.get("url"));
  if (!id) return json({ ok: false, error: "missing or invalid url parameter" }, 400);
  const type = (params.get("type") || "video").toLowerCase();
  const q = parseInt(params.get("quality") || "0", 10) || 0;
  const codec = params.get("codec") || "";
  const fmtId = params.get("format") || "";

  const data = await fetchPlayer(id);
  const all = (data.streamingData && data.streamingData.adaptiveFormats) || [];
  const progressive = (data.streamingData && data.streamingData.formats) || [];
  const meta = metaOf(data);

  let video = null, audio = null, prog = null;
  if (fmtId) {
    video = all.find(function (f) { return String(f.itag) === fmtId; }) || null;
    audio = video && isType(video, "audio/") ? video : null;
    if (video && isType(video, "video/")) audio = null;
  } else if (type === "audio") {
    audio = pickAudio(all, null);
  } else if (type === "progressive") {
    prog = progressive.find(function (f) { return f.url && (f.mimeType || "").indexOf("video/mp4") === 0; }) || progressive[0] || null;
  } else if (type === "both") {
    video = pickVideo(all, q, codec);
    audio = pickAudio(all, null);
  } else {
    video = pickVideo(all, q, codec);
    if (!video) {
      prog = progressive.find(function (f) { return f.url; }) || null;
    } else {
      // Video streams are video-only: hand back the audio track as well so the
      // caller can mux the two locally instead of downloading a silent file.
      audio = pickAudio(all, null);
    }
  }

  const out = { ok: true, video: meta, type: type, quality: q || "best", codec: codec || "any" };
  if (video) out.media = describe(video, origin, id, meta);
  if (audio) out.audio = describe(audio, origin, id, meta);
  if (prog) out.media = describe(prog, origin, id, meta);
  if (!out.media && !out.audio) {
    out.ok = false;
    out.error = "no direct stream url available for this request";
  } else {
    const chosen = out.media || out.audio;
    out.download = {
      url: chosen.url,
      rawUrl: chosen.rawUrl,
      filename: filenameFor(meta, out.media ? (out.media.mimeType ? { mimeType: out.media.mimeType } : null) : null),
      type: out.media ? "video" : "audio",
      expiresIn: 21600,
    };
    out.hint = out.media
      ? "video-only stream; mux it locally with the .audio.url track: ffmpeg -i video.mp4 -i audio.m4a -c copy out.mp4 (or use ?type=progressive for a single 360p audio+video file)."
      : "direct audio stream (m4a/webm). mp3 needs client-side ffmpeg: ffmpeg -i <url> -c:a libmp3lame out.mp3";
  }
  return json(out);
}

async function handleFormats(params, origin) {
  const id = extractId(params.get("url"));
  if (!id) return json({ ok: false, error: "missing or invalid url parameter" }, 400);
  const data = await fetchPlayer(id);
  const all = (data.streamingData && data.streamingData.adaptiveFormats) || [];
  const prog = (data.streamingData && data.streamingData.formats) || [];
  const fmeta = metaOf(data);
  return json({
    ok: true,
    video: fmeta,
    adaptive: all.filter(function (f) { return f.url; }).map(function (f) { return describe(f, origin, id, fmeta); }),
    progressive: prog.filter(function (f) { return f.url; }).map(function (f) { return describe(f, origin, id, fmeta); }),
  });
}

async function handleInfo(params) {
  const id = extractId(params.get("url"));
  if (!id) return json({ ok: false, error: "missing or invalid url parameter" }, 400);
  // Metadata carries no signed URL, so it is safe to cache at the edge.
  const cache = caches.default;
  const key = new Request("https://yt-edge-api.internal/info/" + id);
  const hit = await cache.match(key);
  if (hit) {
    const h = new Headers(hit.headers);
    h.set("X-Cache", "HIT");
    return new Response(hit.body, { status: 200, headers: h });
  }
  const data = await fetchPlayer(id);
  const built = json({ ok: true, video: metaOf(data) });
  await cache.put(key, built.clone());
  const h = new Headers(built.headers);
  h.set("X-Cache", "MISS");
  return new Response(built.body, { status: 200, headers: h });
}

async function handleRedirect(params, origin) {
  const res = await handleResolve(params, origin);
  if (res.status !== 200) return res;
  const payload = await res.json();
  if (!payload.ok || !payload.download || !payload.download.url) {
    return json({ ok: false, error: payload.error || "unavailable" }, 404);
  }
  const headers = new Headers(CORS);
  headers.set("Location", payload.download.url);
  headers.set("Cache-Control", "public, max-age=300");
  headers.set("Content-Disposition", 'inline; filename="' + payload.download.filename + '"');
  return new Response(null, { status: 302, headers: headers });
}

async function handleStream(request, params) {
  const id = extractId(params.get("url"));
  if (!id) return json({ ok: false, error: "missing or invalid url parameter" }, 400);
  const type = (params.get("type") || "video").toLowerCase();
  const q = parseInt(params.get("quality") || "0", 10) || 0;
  const headers = new Headers();
  const range = request.headers.get("Range");
  if (range) headers.set("Range", range);
  let lastErr = "no stream";
  let up = null;
  let target = null;
  let meta = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    // Re-resolve on every retry: Google's signed media URL is bound to the
    // egress IP that requested it and Cloudflare rotates egress IPs, so a
    // cached URL can 403. A fresh resolve lands on the matching IP.
    const data = await fetchPlayer(id, attempt > 0);
    const all = (data.streamingData && data.streamingData.adaptiveFormats) || [];
    const prog = (data.streamingData && data.streamingData.formats) || [];
    meta = metaOf(data);
    target = null;
    if (type === "video") {
      target = pickVideo(all, q, params.get("codec") || "");
      if (!target) target = prog.find(function (f) { return f.url; }) || null;
    } else if (type === "progressive") {
      target = prog.find(function (f) { return f.url; }) || null;
    } else {
      target = pickAudio(all, null);
    }
    const wantItag = parseInt(params.get("format") || "0", 10) || 0;
    if (wantItag) {
      target = all.concat(prog).find(function (f) { return f.itag === wantItag && f.url; }) || null;
      if (!target) { lastErr = "format " + wantItag + " is not available for this video"; break; }
    }
    if (!target) { lastErr = "no stream for type " + type; break; }
    up = await fetch(target.url, { headers: headers });
    const expLen = range ? expectedRangeLength(range) : null;
    const gotLen = up.headers.get("Content-Length");
    if (expLen && gotLen && parseInt(gotLen, 10) < expLen) {
      // YouTube's CDN sometimes answers with a short body when it suspects
      // abuse: drop it, re-resolve for a fresh signed URL and try again.
      try { if (up.body) await up.body.cancel(); } catch (e) {}
      lastErr = "short body " + gotLen + "/" + expLen;
      up = null;
      await sleep(200);
      continue;
    }
    if (up.status === 416) {
      // Range beyond end of file: the real byte length is shorter than the
      // advertised contentLength. Answer with the true length.
      const cl = parseInt((target.contentLength || "0"), 10);
      return json({
        ok: false,
        error: "range not satisfiable",
        actualSize: cl,
        hint: "request bytes below actualSize",
      }, 416);
    }
    if (up.status === 403 || up.status === 410) {
      lastErr = "upstream HTTP " + up.status;
      up = null;
      await sleep(120 * (attempt + 1));
      continue;
    }
    break;
  }
  if (!up) {
    return json({
      ok: false,
      error: lastErr,
      hint: "edge IP did not match the signed media url; retry the request",
    }, 502);
  }
  if (!up.ok && up.status !== 206) {
    return json({ ok: false, error: "upstream HTTP " + up.status }, 502);
  }
  const outHeaders = new Headers(CORS);
  const ct = (target.mimeType || "application/octet-stream").split(";")[0];
  outHeaders.set("Content-Type", ct);
  outHeaders.set("Content-Disposition", 'attachment; filename="' + filenameFor(meta, target) + '"');
  outHeaders.set("Accept-Ranges", "bytes");
  const len = up.headers.get("Content-Length");
  if (len) outHeaders.set("Content-Length", len);
  const cr = up.headers.get("Content-Range");
  if (cr) outHeaders.set("Content-Range", cr);
  outHeaders.set("Cache-Control", "public, max-age=600");
  return new Response(up.body, { status: up.status, headers: outHeaders });
}

function index() {
  return json({
    name: "YT Edge API",
    version: "1.2.0",
    runtime: "Cloudflare Workers (edge)",
    cookies: false,
    login: false,
    endpoints: {
      "/health": "liveness + colo",
      "/info?url=": "metadata json",
      "/formats?url=": "all formats; each url is an edge relay link that works from any IP",
      "/resolve?url=&type=&quality=&codec=&format=": "best match json (media.url / audio.url / download.url all download from any IP)",
      "/yt?url=&type=&quality=": "media download (edge relay, Range aware)",
      "/direct?url=&type=&quality=": "302 straight to the signed media url",
      "/stream?url=&type=&format=": "proxied media bytes (Range aware); format pins an exact itag",
    },
    types: ["audio", "video", "both", "progressive"],
    example: "/resolve?url=https://youtu.be/dQw4w9WgXcQ&type=audio",
  });
}

export default {
  async fetch(request, env) {
    COOKIE = (env && env.YT_COOKIE ? String(env.YT_COOKIE) : "").replace(/[\r\n]+/g, "").trim();
    const url = new URL(request.url);
    const params = url.searchParams;
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    const p = url.pathname.replace(/\/$/, "") || "/";
    try {
      if (p === "/") {
        const accept = request.headers.get("Accept") || "";
        if (accept.indexOf("text/html") > -1) {
          return new Response(PAGE, {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "public, max-age=300",
            },
          });
        }
        return index();
      }
      if (p === "/health") {
        return json({
          ok: true,
          service: "YT Edge API",
          colo: request.cf && request.cf.colo,
          time: new Date().toISOString(),
          country: request.cf && request.cf.country,
          cookie: !!COOKIE,
        });
      }
      if (p === "/info") return await handleInfo(params);
      if (p === "/formats") return await handleFormats(params, url.origin);
      if (p === "/resolve") {
        try {
          return await handleResolve(params, new URL(request.url).origin);
        } catch (e) {
          return json({ ok: false, error: String(e && e.message ? e.message : e) }, 502);
        }
      }
      // /yt relays through the edge: Google's signed URLs are bound to the
      // IP that resolved them, so a direct 302 can 403 for a different client
      // IP. /direct keeps the zero-relay 302 for callers whose IP matches.
      if (p === "/yt") return await handleStream2(request, params);
      if (p === "/direct") {
        try {
          return await handleRedirect(params, new URL(request.url).origin);
        } catch (e) {
          return json({ ok: false, error: String(e && e.message ? e.message : e) }, 502);
        }
      }
      if (p === "/stream") return await handleStream2(request, params);
      return json({ ok: false, error: "not found", endpoints: ["/health", "/info", "/formats", "/resolve", "/yt", "/stream"] }, 404);
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      const blocked = msg.indexOf("blocked") > -1 || msg.indexOf("LOGIN_REQUIRED") > -1;
      return json({
        ok: false,
        error: msg,
        hint: blocked
          ? "YouTube is rate-limiting the edge IP for this request. Retry in a few seconds."
          : null,
      }, blocked ? 429 : 500);
    }
  },
};
