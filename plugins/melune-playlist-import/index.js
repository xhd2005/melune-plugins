// melune-playlist-import — Official MELUNE Playlist Migration Plugin (melune-ext/v1)
// Supports NetEase Cloud Music (2-stage full trackIds hydration), QQ Music (dual-channel),
// shortlink redirects (163cn.tv / c6.y.qq.com), and plain-text track lists.

const STORAGE_HISTORY_KEY = 'history.v1';
const MAX_IMPORT_TRACKS = 300;
const MATCH_CONCURRENCY = 3;
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

const VERSION_PENALTY_RE =
  /\b(dj|remix|live|karaoke|instrumental|cover|mashup)\b|伴奏|纯音乐|翻唱|铃声|串烧|慢摇|电音|现场版|吉他版|钢琴版/i;

function normalizeText(input) {
  return String(input || '')
    .toLowerCase()
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[（(\[【][^）)\]】]{0,40}[）)\]】]/g, ' ')
    .replace(/[^\p{L}\p{N}\u4e00-\u9fff]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitArtistTokens(artist) {
  return String(artist || '')
    .split(/\s*(?:\/|、|&|,|，|\||;|\bfeat\.?\b|\bft\.?\b|\bx\b)\s*/i)
    .map((s) => normalizeText(s))
    .filter((s) => s.length >= 1);
}

function parsePlainTextTracks(rawText) {
  const lines = String(rawText || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const out = [];
  const seen = new Set();

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || /^https?:\/\//i.test(line)) continue;
    // Strip leading track numbering like "01. ", "1、", "[3] ", "- "
    line = line.replace(/^(?:\[\d+\]|\(?\d{1,4}\)?[.)、\s-]+|[-•·]\s+)/, '').trim();
    if (!line) continue;

    let title = '';
    let artist = '';

    // Patterns: "歌名 - 歌手", "歌名 — 歌手", "歌名 / 歌手", "《歌名》 歌手"
    const bookMatch = /^《([^》]+)》\s*(?:[-—/|·]\s*)?(.*)$/.exec(line);
    if (bookMatch) {
      title = bookMatch[1].trim();
      artist = (bookMatch[2] || '').trim();
    } else {
      const sepMatch = /^(.+?)\s+(?:-|—|–|\/|\|)\s+(.+)$/.exec(line);
      if (sepMatch) {
        title = sepMatch[1].trim();
        artist = sepMatch[2].trim();
      } else {
        const tightDash = /^([^-\n]{2,}?)-([^-\n]{1,})$/.exec(line);
        if (tightDash) {
          title = tightDash[1].trim();
          artist = tightDash[2].trim();
        } else {
          title = line;
        }
      }
    }

    title = title.replace(/^["'《「『]+|["'》」』]+$/g, '').trim();
    artist = artist.replace(/^["'《「『]+|["'》」』]+$/g, '').trim();
    if (!title) continue;

    const dedupeKey = `${normalizeText(title)}::${normalizeText(artist)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ title, artist, durationSec: 0 });
    if (out.length >= MAX_IMPORT_TRACKS) break;
  }
  return out;
}

function parseSourceInput(rawInput) {
  const text = String(rawInput || '').trim();
  if (!text) return { kind: 'empty' };

  // Explicit shorthand prefixes: "netease:12345" / "网易云:12345" / "qq:12345"
  const explicitNe = /^(?:netease|wy|wyy|网易云)\s*[:：#]\s*(\d{5,15})$/i.exec(text);
  if (explicitNe) {
    return { kind: 'netease', id: explicitNe[1] };
  }
  const explicitQq = /^(?:qq|qqmusic|qq音乐)\s*[:：#]\s*(\d{5,15})$/i.exec(text);
  if (explicitQq) {
    return { kind: 'qq', id: explicitQq[1] };
  }

  // Extract first HTTP/HTTPS URL if pasted inside share copy
  const urlMatch = /https?:\/\/[^\s"'<>）)】》]+/i.exec(text);
  const url = urlMatch ? urlMatch[0].replace(/[.,;!?，。；！？]+$/, '') : '';

  if (url) {
    // NetEase shortlink
    if (/^https?:\/\/163cn\.tv\/[a-z0-9]+/i.test(url) || /^https?:\/\/163cn\.link\//i.test(url)) {
      return { kind: 'netease-short', url };
    }
    // NetEase direct playlist URL
    if (/music\.163\.com/i.test(url)) {
      const idMatch =
        /[?&#/]playlist(?:\/|\?[^#]*\bid=)(\d{5,15})/i.exec(url) ||
        /[?&]id=(\d{5,15})/i.exec(url);
      if (idMatch) {
        return { kind: 'netease', id: idMatch[1], url };
      }
      return { kind: 'netease-short', url };
    }

    // QQ Music shortlink
    if (/^https?:\/\/c6\.y\.qq\.com\//i.test(url) || /^https?:\/\/c\.y\.qq\.com\/base\/fcgi-bin\/u/i.test(url)) {
      return { kind: 'qq-short', url };
    }
    // QQ Music direct playlist URL
    if (/y\.qq\.com/i.test(url)) {
      const idMatch =
        /\/(?:playlist|playsquare|details)\/(\d{5,15})/i.exec(url) ||
        /[?&](?:id|disstid|tid)=(\d{5,15})/i.exec(url);
      if (idMatch) {
        return { kind: 'qq', id: idMatch[1], url };
      }
      return { kind: 'qq-short', url };
    }
  }

  // Multi-line or single-line plain text fallback
  const tracks = parsePlainTextTracks(text);
  if (tracks.length > 0) {
    return { kind: 'text', tracks };
  }
  return { kind: 'unknown' };
}

function scoreCandidate(source, candidate) {
  if (!candidate || !candidate.hash) return -999;

  const srcTitleRaw = String(source.title || '');
  const srcTitle = normalizeText(srcTitleRaw);
  const candTitleRaw = String(candidate.title || '');
  const candTitle = normalizeText(candTitleRaw);
  if (!srcTitle || !candTitle) return 0;

  let score = 0;

  // 1. Title similarity
  if (candTitle === srcTitle) {
    score += 52;
  } else if (candTitle.includes(srcTitle) || srcTitle.includes(candTitle)) {
    const ratio = Math.min(candTitle.length, srcTitle.length) / Math.max(candTitle.length, srcTitle.length, 1);
    score += Math.round(24 + ratio * 20);
  } else {
    const srcWords = srcTitle.split(' ').filter(Boolean);
    const hits = srcWords.filter((w) => candTitle.includes(w)).length;
    if (srcWords.length > 0 && hits > 0) {
      score += Math.round((hits / srcWords.length) * 26);
    }
  }

  // 2. Artist similarity
  const srcArtists = splitArtistTokens(source.artist);
  const candArtists = splitArtistTokens(candidate.artist);
  if (srcArtists.length > 0 && candArtists.length > 0) {
    let artistMatched = false;
    for (const sa of srcArtists) {
      if (candArtists.some((ca) => ca === sa || ca.includes(sa) || sa.includes(ca))) {
        artistMatched = true;
        break;
      }
    }
    if (artistMatched) {
      score += 34;
    } else {
      score -= 10;
    }
  } else if (srcArtists.length === 0) {
    score += 10;
  }

  // 3. Duration consistency
  const srcDur = Number(source.durationSec || 0);
  const candDur = Number(candidate.duration || 0);
  if (srcDur > 20 && candDur > 20) {
    const diff = Math.abs(srcDur - candDur);
    if (diff <= 4) score += 16;
    else if (diff <= 12) score += 8;
    else if (diff > 45) score -= 18;
  }

  // 4. Filter out unintended DJ / Remix / Live / Instrumental covers
  const srcWantsAlt = VERSION_PENALTY_RE.test(srcTitleRaw);
  const candIsAlt = VERSION_PENALTY_RE.test(candTitleRaw);
  if (candIsAlt && !srcWantsAlt) {
    score -= 34;
  }

  if (candidate.isGray) {
    score -= 12;
  }

  return score;
}

function pickBestCandidate(source, candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  let best = null;
  let bestScore = -999;
  for (const cand of candidates) {
    const s = scoreCandidate(source, cand);
    if (s > bestScore) {
      bestScore = s;
      best = cand;
    }
  }
  return bestScore >= 38 ? best : null;
}

function extractNetEaseTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.name || '').trim();
  if (!title) return null;
  const artistsArr = Array.isArray(raw.ar) ? raw.ar : Array.isArray(raw.artists) ? raw.artists : [];
  const artist = artistsArr
    .map((a) => String((a && a.name) || '').trim())
    .filter(Boolean)
    .join(' / ');
  const durMs = Number(raw.dt || raw.duration || 0);
  const durationSec = durMs > 1000 ? Math.round(durMs / 1000) : Math.round(durMs || 0);
  return { id: String(raw.id || ''), title, artist, durationSec };
}

function extractQqTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.songname || raw.name || raw.title || '').trim();
  if (!title) return null;
  const singers = Array.isArray(raw.singer) ? raw.singer : [];
  const artist = singers
    .map((s) => String((s && (s.name || s.title)) || '').trim())
    .filter(Boolean)
    .join(' / ');
  const durationSec = Math.round(Number(raw.interval || raw.duration || 0) || 0);
  return { title, artist, durationSec };
}

function extractQqHtmlInitialTracks(html) {
  const text = String(html || '');
  if (!text) return null;
  let name = '';
  const titleMatch = /"dissname"\s*:\s*"([^"]+)"/.exec(text) || /<title>([^<]+)<\/title>/i.exec(text);
  if (titleMatch) {
    name = titleMatch[1].replace(/\s*[-–|].*QQ音乐.*$/i, '').trim();
  }
  const initMatch =
    /window\.__INITIAL_DATA__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i.exec(text) ||
    /var\s+firstPageData\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i.exec(text);
  if (!initMatch) return null;
  try {
    const cleaned = initMatch[1].replace(/\bundefined\b/g, 'null');
    const data = JSON.parse(cleaned);
    const cd =
      (data && data.cdlist && data.cdlist[0]) ||
      (data && data.taogeData) ||
      (data && data.detail) ||
      data;
    const rawList =
      (cd && (cd.songlist || cd.songList || cd.list)) ||
      (data && (data.songList || data.songlist)) ||
      [];
    if (!Array.isArray(rawList) || !rawList.length) return null;
    const tracks = rawList.map(extractQqTrack).filter(Boolean).slice(0, MAX_IMPORT_TRACKS);
    return {
      name: String((cd && (cd.dissname || cd.title || cd.name)) || name || 'QQ 音乐歌单').trim(),
      tracks,
    };
  } catch {
    return null;
  }
}

const pluginDefinition = defineMelunePlugin({
  async setup(ctx) {
    let history = await ctx.storage.get(STORAGE_HISTORY_KEY, []);
    if (!Array.isArray(history)) history = [];

    let rawInput = '';
    let phase = 'idle'; // 'idle' | 'parsing' | 'matching' | 'ready' | 'importing' | 'done' | 'error'
    let statusMessage = '';
    let sourceLabel = '';
    let playlistName = '';
    let sourceTracks = [];
    let matchedSongs = [];
    let unmatchedTracks = [];
    let matchedChecked = 0;
    let stopRequested = false;
    let userPlaylists = [];
    let loadingPlaylists = false;
    let lastImportedSummary = '';
    let runSeq = 0;

    async function resolveShortlinkId(url, platform) {
      const res = await ctx.http.request({
        method: 'GET',
        url,
        headers: { 'User-Agent': MOBILE_UA, Accept: 'text/html,application/xhtml+xml,*/*' },
        connectTimeoutMs: 5000,
        readTimeoutMs: 8000,
        followRedirects: true,
      });
      const finalUrl = String((res && res.url) || '');
      const locHeader = String((res && res.headers && (res.headers.location || res.headers.Location)) || '');
      const body = String((res && res.body) || '');
      const combined = `${finalUrl}\n${locHeader}\n${body.slice(0, 6000)}`;

      if (platform === 'netease') {
        const m =
          /playlist(?:\/|\?[^"'\s<>#]*\bid=)(\d{5,15})/i.exec(combined) ||
          /[?&]id=(\d{5,15})/i.exec(finalUrl || locHeader);
        return m ? m[1] : '';
      }
      const m =
        /\/(?:playlist|playsquare|details)\/(\d{5,15})/i.exec(combined) ||
        /[?&](?:id|disstid|tid)=(\d{5,15})/i.exec(combined) ||
        /"disstid"\s*:\s*"?(\d{5,15})"?/i.exec(combined);
      return m ? m[1] : '';
    }

    async function fetchNetEasePlaylist(id) {
      const headers = {
        'User-Agent': DESKTOP_UA,
        Referer: 'https://music.163.com/',
        Accept: 'application/json, text/plain, */*',
      };
      let json = await ctx.http.getJson(
        `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(id)}&n=1000&s=0`,
        headers,
        9000,
      );
      let pl = (json && json.playlist) || null;
      if (!pl) {
        json = await ctx.http.getJson(
          `https://music.163.com/api/playlist/detail?id=${encodeURIComponent(id)}`,
          headers,
          9000,
        );
        pl = (json && (json.playlist || json.result)) || null;
      }
      if (!pl) {
        throw new Error('未能读取该网易云歌单，请确认歌单已设为公开或检查链接');
      }

      const name = String(pl.name || `网易云歌单 ${id}`).trim();
      const hydratedById = new Map();
      const initialList = Array.isArray(pl.tracks) ? pl.tracks : [];
      for (const raw of initialList) {
        const parsed = extractNetEaseTrack(raw);
        if (parsed && parsed.id) {
          hydratedById.set(parsed.id, parsed);
        }
      }

      const trackIds = Array.isArray(pl.trackIds)
        ? pl.trackIds
            .map((t) => String((t && t.id) || '').trim())
            .filter(Boolean)
            .slice(0, MAX_IMPORT_TRACKS)
        : [];

      // Stage 2: Batch hydrate remaining trackIds via /api/v3/song/detail (eliminates 10-track cap!)
      const missingIds = trackIds.filter((tid) => !hydratedById.has(tid));
      for (let i = 0; i < missingIds.length; i += 100) {
        const chunk = missingIds.slice(i, i + 100);
        const cParam = JSON.stringify(chunk.map((tid) => ({ id: Number(tid) })));
        let batch = await ctx.http.getJson(
          `https://music.163.com/api/v3/song/detail?c=${encodeURIComponent(cParam)}`,
          headers,
          9000,
        );
        let songs = (batch && Array.isArray(batch.songs) ? batch.songs : null) || null;
        if (!songs || !songs.length) {
          batch = await ctx.http.getJson(
            `https://music.163.com/api/song/detail?ids=${encodeURIComponent(`[${chunk.join(',')}]`)}`,
            headers,
            9000,
          );
          songs = (batch && Array.isArray(batch.songs) ? batch.songs : null) || [];
        }
        for (const raw of songs) {
          const parsed = extractNetEaseTrack(raw);
          if (parsed && parsed.id) {
            hydratedById.set(parsed.id, parsed);
          }
        }
      }

      const tracks = [];
      if (trackIds.length > 0) {
        for (const tid of trackIds) {
          const item = hydratedById.get(tid);
          if (item) tracks.push(item);
        }
      } else {
        for (const raw of initialList.slice(0, MAX_IMPORT_TRACKS)) {
          const parsed = extractNetEaseTrack(raw);
          if (parsed) tracks.push(parsed);
        }
      }

      if (!tracks.length) {
        throw new Error('该网易云歌单暂无可读取曲目，请检查歌单隐私设置');
      }
      return { name, tracks, label: `网易云音乐 · #${id}` };
    }

    async function fetchQqPlaylist(id) {
      const headers = {
        'User-Agent': DESKTOP_UA,
        Referer: 'https://y.qq.com/',
        Origin: 'https://y.qq.com',
        Accept: 'application/json, text/plain, */*',
      };

      // Channel 1: Classic JSON endpoint
      const json1 = await ctx.http.getJson(
        `https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&new_format=1&disstid=${encodeURIComponent(id)}&format=json&inCharset=utf8&outCharset=utf-8`,
        headers,
        9000,
      );
      const cd1 = json1 && Array.isArray(json1.cdlist) ? json1.cdlist[0] : null;
      if (cd1 && Array.isArray(cd1.songlist) && cd1.songlist.length > 0) {
        const tracks = cd1.songlist.map(extractQqTrack).filter(Boolean).slice(0, MAX_IMPORT_TRACKS);
        if (tracks.length > 0) {
          return {
            name: String(cd1.dissname || `QQ 音乐歌单 ${id}`).trim(),
            tracks,
            label: `QQ 音乐 · #${id}`,
          };
        }
      }

      // Channel 2: MusicU RPC endpoint
      const rpcRes = await ctx.http.postJson(
        'https://u.y.qq.com/cgi-bin/musicu.fcg',
        {
          comm: { ct: 24, cv: 0 },
          req_0: {
            module: 'srf_diss_info.DissInfoServer',
            method: 'CgiGetDiss',
            param: {
              disstid: Number(id) || 0,
              dirid: 0,
              onlysonglist: 0,
              song_begin: 0,
              song_num: MAX_IMPORT_TRACKS,
            },
          },
        },
        headers,
        9000,
      );
      const rpcData = rpcRes && rpcRes.json && rpcRes.json.req_0 && rpcRes.json.req_0.data;
      const rpcSongs = (rpcData && (rpcData.songlist || rpcData.list)) || [];
      if (Array.isArray(rpcSongs) && rpcSongs.length > 0) {
        const tracks = rpcSongs.map(extractQqTrack).filter(Boolean).slice(0, MAX_IMPORT_TRACKS);
        if (tracks.length > 0) {
          const dissName =
            (rpcData.dirinfo && rpcData.dirinfo.title) ||
            rpcData.dissname ||
            `QQ 音乐歌单 ${id}`;
          return { name: String(dissName).trim(), tracks, label: `QQ 音乐 · #${id}` };
        }
      }

      // Channel 3: Mobile share HTML __INITIAL_DATA__ fallback
      const page = await ctx.http.getText(
        `https://i.y.qq.com/n2/m/share/details/taoge.html?id=${encodeURIComponent(id)}`,
        { 'User-Agent': MOBILE_UA, Referer: 'https://y.qq.com/' },
        9000,
      );
      if (page && page.body) {
        const htmlParsed = extractQqHtmlInitialTracks(page.body);
        if (htmlParsed && htmlParsed.tracks.length > 0) {
          return {
            name: htmlParsed.name,
            tracks: htmlParsed.tracks,
            label: `QQ 音乐 · #${id}`,
          };
        }
      }

      throw new Error('未能读取该 QQ 音乐歌单，请确认歌单已公开，或复制文本歌单粘贴导入');
    }

    async function matchOneTrack(track) {
      const primaryQuery = track.artist ? `${track.title} ${track.artist}` : track.title;
      try {
        const first = await ctx.kugou.searchSongs(primaryQuery, 1, 8);
        let picked = pickBestCandidate(track, (first && first.songs) || []);
        if (!picked && track.artist) {
          const retry = await ctx.kugou.searchSongs(track.title, 1, 8);
          picked = pickBestCandidate(track, (retry && retry.songs) || []);
        }
        return picked;
      } catch {
        return null;
      }
    }

    async function runParseAndMatch(inputText) {
      const mySeq = ++runSeq;
      rawInput = String(inputText || '').trim();
      stopRequested = false;
      lastImportedSummary = '';

      if (!rawInput) {
        phase = 'error';
        statusMessage = '请先粘贴网易云/QQ 音乐歌单链接，或每行输入「歌名 - 歌手」';
        ctx.ui.toast(statusMessage);
        return;
      }

      const parsed = parseSourceInput(rawInput);
      if (parsed.kind === 'empty' || parsed.kind === 'unknown') {
        phase = 'error';
        statusMessage = '未识别到有效歌单链接或曲目行，请检查粘贴内容';
        ctx.ui.toast(statusMessage);
        return;
      }

      phase = 'parsing';
      statusMessage = '正在解析歌单与全部曲目…';
      sourceTracks = [];
      matchedSongs = [];
      unmatchedTracks = [];
      matchedChecked = 0;
      ctx.ui.refreshPanel();

      try {
        let fetched = null;
        if (parsed.kind === 'netease-short') {
          const resolvedId = await resolveShortlinkId(parsed.url, 'netease');
          if (!resolvedId) throw new Error('网易云短链解析失败，请直接复制歌单网页链接');
          fetched = await fetchNetEasePlaylist(resolvedId);
        } else if (parsed.kind === 'netease') {
          fetched = await fetchNetEasePlaylist(parsed.id);
        } else if (parsed.kind === 'qq-short') {
          const resolvedId = await resolveShortlinkId(parsed.url, 'qq');
          if (!resolvedId) throw new Error('QQ 音乐短链解析失败，请直接复制完整歌单链接');
          fetched = await fetchQqPlaylist(resolvedId);
        } else if (parsed.kind === 'qq') {
          fetched = await fetchQqPlaylist(parsed.id);
        } else if (parsed.kind === 'text') {
          const today = new Date().toISOString().slice(0, 10);
          fetched = {
            name: `导入歌单 ${today}`,
            tracks: parsed.tracks,
            label: `纯文本歌单 · ${parsed.tracks.length} 首`,
          };
        }

        if (mySeq !== runSeq) return;
        sourceTracks = fetched.tracks;
        playlistName = fetched.name || '导入歌单';
        sourceLabel = fetched.label || '外部歌单';

        phase = 'matching';
        statusMessage = `正在匹配酷狗曲库（0 / ${sourceTracks.length}）…`;
        ctx.log('info', `解析完成：${sourceLabel}，共 ${sourceTracks.length} 首，开始 3 路并发匹配`);
        ctx.ui.refreshPanel();

        const results = new Array(sourceTracks.length).fill(null);
        let cursor = 0;
        let lastUiFlushAt = Date.now();

        const worker = async () => {
          while (!stopRequested && mySeq === runSeq) {
            const idx = cursor++;
            if (idx >= sourceTracks.length) break;
            const hit = await matchOneTrack(sourceTracks[idx]);
            if (mySeq !== runSeq) return;
            results[idx] = hit;
            matchedChecked += 1;

            const now = Date.now();
            if (now - lastUiFlushAt >= 320 || matchedChecked === sourceTracks.length) {
              lastUiFlushAt = now;
              statusMessage = `正在匹配酷狗曲库（${matchedChecked} / ${sourceTracks.length}）…`;
              ctx.ui.refreshPanel();
            }
          }
        };

        const workerCount = Math.min(MATCH_CONCURRENCY, Math.max(1, sourceTracks.length));
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
        if (mySeq !== runSeq) return;

        const seenHash = new Set();
        const hits = [];
        const misses = [];
        for (let i = 0; i < sourceTracks.length; i += 1) {
          const song = results[i];
          if (song && song.hash) {
            const h = String(song.hash).toLowerCase();
            if (!seenHash.has(h)) {
              seenHash.add(h);
              hits.push(song);
            }
          } else if (i < matchedChecked) {
            misses.push(sourceTracks[i]);
          }
        }

        matchedSongs = hits;
        unmatchedTracks = misses;
        phase = 'ready';
        statusMessage = stopRequested
          ? `已提前停止：共命中 ${hits.length} 首（已检索 ${matchedChecked}/${sourceTracks.length}）`
          : `匹配完成：共命中 ${hits.length} / ${sourceTracks.length} 首`;
        ctx.ui.haptic(hits.length > 0 ? 'success' : 'light');
        ctx.log('info', statusMessage);
        ctx.ui.refreshPanel();
      } catch (err) {
        if (mySeq !== runSeq) return;
        phase = 'error';
        statusMessage = (err && err.message) || '歌单解析失败，请稍后重试';
        ctx.log('error', statusMessage);
        ctx.ui.toast(statusMessage, 3200);
        ctx.ui.refreshPanel();
      }
    }

    async function recordHistory(entry) {
      history = [entry, ...history].slice(0, 8);
      await ctx.storage.set(STORAGE_HISTORY_KEY, history);
    }

    async function importIntoNewPlaylist() {
      if (!matchedSongs.length) {
        ctx.ui.toast('暂无已匹配歌曲可导入');
        return;
      }
      const targetName = String(playlistName || '').trim() || `导入歌单 ${new Date().toISOString().slice(0, 10)}`;
      phase = 'importing';
      statusMessage = `正在新建云端歌单「${targetName}」并写入 ${matchedSongs.length} 首歌曲…`;
      ctx.ui.refreshPanel();

      try {
        // Zero empty playlists: ONLY create cloud playlist once matchedSongs is non-empty!
        const created = await ctx.kugou.createPlaylist(targetName, false);
        const listId = created && (created.listId || created.id);
        if (!listId) {
          throw new Error('新建云端歌单失败，请确认已登录酷狗账号');
        }
        const added = await ctx.kugou.addTracksToPlaylist(listId, matchedSongs);
        phase = 'done';
        lastImportedSummary = `已导入 ${added} 首到新建歌单「${targetName}」`;
        statusMessage = lastImportedSummary;
        await recordHistory({
          name: targetName,
          source: sourceLabel,
          matched: added,
          total: sourceTracks.length,
          at: new Date().toISOString().slice(0, 16).replace('T', ' '),
        });
        ctx.ui.haptic('success');
        ctx.ui.toast(lastImportedSummary, 3200);
        ctx.log('info', lastImportedSummary);
      } catch (err) {
        phase = 'ready';
        const msg = (err && err.message) || '导入云端歌单失败';
        statusMessage = msg;
        ctx.log('error', msg);
        ctx.ui.toast(msg, 3200);
      } finally {
        ctx.ui.refreshPanel();
      }
    }

    async function importIntoExistingPlaylist(listId, name) {
      if (!matchedSongs.length || !listId) return;
      phase = 'importing';
      statusMessage = `正在写入 ${matchedSongs.length} 首歌曲到「${name}」…`;
      ctx.ui.refreshPanel();
      try {
        const added = await ctx.kugou.addTracksToPlaylist(listId, matchedSongs);
        phase = 'done';
        lastImportedSummary = `已追加 ${added} 首到歌单「${name}」`;
        statusMessage = lastImportedSummary;
        await recordHistory({
          name,
          source: sourceLabel,
          matched: added,
          total: sourceTracks.length,
          at: new Date().toISOString().slice(0, 16).replace('T', ' '),
        });
        ctx.ui.haptic('success');
        ctx.ui.toast(lastImportedSummary, 3200);
      } catch (err) {
        phase = 'ready';
        const msg = (err && err.message) || '写入已有歌单失败';
        statusMessage = msg;
        ctx.ui.toast(msg, 3200);
      } finally {
        ctx.ui.refreshPanel();
      }
    }

    async function loadUserPlaylistsForPicker() {
      loadingPlaylists = true;
      ctx.ui.refreshPanel();
      try {
        const list = await ctx.kugou.listUserPlaylists();
        userPlaylists = Array.isArray(list)
          ? list.filter((p) => p && p.isOwner !== false && (p.listId || p.id))
          : [];
        if (!userPlaylists.length) {
          ctx.ui.toast('未获取到自建歌单，请确认已登录酷狗账号');
        }
      } catch (err) {
        ctx.ui.toast((err && err.message) || '加载云端歌单失败');
      } finally {
        loadingPlaylists = false;
        ctx.ui.refreshPanel();
      }
    }

    ctx.registerPanel({
      getBadge() {
        if (phase === 'matching' || phase === 'parsing') {
          return { text: `${matchedChecked}/${sourceTracks.length || '…'}`, tone: 'accent' };
        }
        if (phase === 'ready' && matchedSongs.length > 0) {
          return { text: `待导入 ${matchedSongs.length} 首`, tone: 'success' };
        }
        return null;
      },
      render() {
        const sections = [
          {
            title: '粘贴外部歌单链接或纯文本',
            blocks: [
              {
                type: 'text-input',
                id: 'source_input',
                label: '支持网易云 / QQ 音乐分享文案、短链或纯文本歌单',
                placeholder:
                  '粘贴网易云 / QQ 音乐歌单分享链接（含 163cn.tv / c6.y.qq.com 短链）\n或直接粘贴每行一首：晴天 - 周杰伦',
                value: rawInput,
                submitLabel: phase === 'matching' || phase === 'parsing' ? '解析中…' : '解析并匹配',
                action: 'parse_and_match',
                multiline: true,
                rows: 4,
                clearable: true,
                hint: '网易云自动二段拉取全量曲目（打破 10 首限制）；纯文本支持「歌名 - 歌手」格式，单次最多 300 首。',
              },
            ],
          },
        ];

        if (phase === 'parsing' || phase === 'matching') {
          sections.push({
            title: '实时匹配进度',
            blocks: [
              {
                type: 'hero-stat',
                label: sourceLabel || '正在读取歌单',
                value: `${matchedChecked}`,
                unit: `/ ${sourceTracks.length || '…'} 首`,
                sub: statusMessage,
                badge: phase === 'parsing' ? '拉取中' : '3 路匹配中',
              },
              {
                type: 'button-row',
                buttons: [
                  {
                    id: 'stop_match',
                    label: '停止并保留已匹配',
                    action: 'stop_match',
                    variant: 'danger',
                    disabled: phase !== 'matching' || stopRequested,
                  },
                ],
              },
            ],
          });
        } else if (phase === 'ready' || phase === 'importing' || phase === 'done') {
          const hitRate =
            sourceTracks.length > 0 ? `${Math.round((matchedSongs.length / sourceTracks.length) * 100)}%` : '0%';
          const resultBlocks = [
            {
              type: 'hero-stat',
              label: sourceLabel || '歌单匹配结果',
              value: String(matchedSongs.length),
              unit: `/ ${sourceTracks.length} 首已命中`,
              sub: statusMessage,
              badge: `命中率 ${hitRate}`,
            },
            {
              type: 'kv-grid',
              columns: 3,
              items: [
                { label: '已匹配', value: `${matchedSongs.length} 首`, accent: true },
                { label: '未匹配', value: `${unmatchedTracks.length} 首`, muted: unmatchedTracks.length === 0 },
                { label: '待建单名', value: playlistName || '导入歌单' },
              ],
            },
          ];

          if (matchedSongs.length > 0) {
            resultBlocks.push(
              {
                type: 'text-input',
                id: 'playlist_name',
                label: '自定义新歌单名称',
                placeholder: '输入要新建的云端歌单名称…',
                value: playlistName,
                submitLabel: '确认名称',
                action: 'set_playlist_name',
              },
              {
                type: 'button-row',
                buttons: [
                  {
                    id: 'import_new',
                    label: phase === 'importing' ? '正在写入…' : `新建歌单并导入 (${matchedSongs.length})`,
                    action: 'import_new',
                    variant: 'primary',
                    loading: phase === 'importing',
                    disabled: phase === 'importing',
                  },
                  {
                    id: 'play_matched',
                    label: '直接送入队列开听',
                    action: 'play_matched',
                    variant: 'secondary',
                    disabled: phase === 'importing',
                  },
                ],
              },
            );

            const existingBlocks = [];
            if (userPlaylists.length > 0) {
              existingBlocks.push({
                type: 'badge-list',
                title: '轻点下方歌单直接追加写入',
                items: userPlaylists.slice(0, 12).map((pl) => ({
                  label: `${pl.isFavorite ? '我喜欢' : pl.name} (${pl.trackCount})`,
                  action: 'import_existing',
                  payload: { listId: pl.listId || pl.id, name: pl.isFavorite ? '我喜欢' : pl.name },
                })),
              });
            }
            existingBlocks.push({
              type: 'button-row',
              buttons: [
                {
                  id: 'load_existing',
                  label: loadingPlaylists ? '加载歌单中…' : userPlaylists.length ? '刷新已有歌单' : '加载已有云端歌单',
                  action: 'load_existing',
                  variant: 'secondary',
                  loading: loadingPlaylists,
                },
              ],
            });

            resultBlocks.push({
              type: 'collapsible',
              id: 'existing_playlists',
              title: '或追加到已有云端歌单',
              summary: userPlaylists.length ? `${userPlaylists.length} 个` : '展开选择',
              defaultOpen: false,
              blocks: existingBlocks,
            });
          }

          if (unmatchedTracks.length > 0) {
            const previewLines = unmatchedTracks
              .slice(0, 15)
              .map((u, idx) => ({
                label: `${idx + 1}. ${u.title}`,
                status: 'skipped',
                detail: u.artist || '未命中',
              }));
            resultBlocks.push({
              type: 'collapsible',
              id: 'unmatched_list',
              title: `查看未匹配曲目（${unmatchedTracks.length} 首）`,
              summary: '可一键复制',
              defaultOpen: false,
              blocks: [
                { type: 'steps', items: previewLines },
                {
                  type: 'button-row',
                  buttons: [
                    {
                      id: 'copy_unmatched',
                      label: '复制全部未匹配清单',
                      action: 'copy_unmatched',
                      variant: 'secondary',
                    },
                  ],
                },
              ],
            });
          }

          if (lastImportedSummary) {
            resultBlocks.push({
              type: 'notice',
              tone: 'success',
              title: '导入已完成',
              text: `${lastImportedSummary}。回到「资料库」即可 0ms 查看新歌单。`,
            });
          }

          sections.push({
            title: '匹配结果与导入操作',
            blocks: resultBlocks,
          });
        } else if (phase === 'error' && statusMessage) {
          sections.push({
            title: '解析提示',
            blocks: [
              {
                type: 'notice',
                tone: 'error',
                title: '未能完成解析',
                text: statusMessage,
              },
            ],
          });
        }

        if (history.length > 0) {
          sections.push({
            title: '最近导入记录',
            blocks: [
              {
                type: 'steps',
                items: history.slice(0, 5).map((h) => ({
                  label: h.name,
                  status: 'success',
                  detail: `${h.matched}/${h.total} 首 · ${h.at}`,
                })),
              },
            ],
          });
        }

        return {
          subtitle: '无头纯数据迁入 · 先精准匹配再建单，绝不残留空歌单',
          sections,
        };
      },

      async onAction(action, payload) {
        if (action === 'parse_and_match') {
          const val = String((payload && payload.value) || rawInput || '').trim();
          // Start matching asynchronously so panel stays responsive for stop_match!
          void runParseAndMatch(val);
          return;
        }
        if (action === 'stop_match') {
          stopRequested = true;
          ctx.ui.toast('正在停止并整理已匹配歌曲…');
          return;
        }
        if (action === 'set_playlist_name') {
          const nextName = String((payload && payload.value) || '').trim();
          if (nextName) {
            playlistName = nextName.slice(0, 40);
            ctx.ui.toast(`目标歌单名已设为「${playlistName}」`);
          }
          return;
        }
        if (action === 'import_new') {
          await importIntoNewPlaylist();
          return;
        }
        if (action === 'import_existing') {
          const listId = String((payload && payload.listId) || '').trim();
          const name = String((payload && payload.name) || '歌单').trim();
          await importIntoExistingPlaylist(listId, name);
          return;
        }
        if (action === 'load_existing') {
          await loadUserPlaylistsForPicker();
          return;
        }
        if (action === 'play_matched') {
          if (!matchedSongs.length) {
            ctx.ui.toast('暂无已匹配歌曲');
            return;
          }
          await ctx.player.playTracks(matchedSongs, 0);
          ctx.ui.haptic('success');
          ctx.ui.toast(`已将 ${matchedSongs.length} 首导入歌曲送入播放队列`);
          return;
        }
        if (action === 'copy_unmatched') {
          const text = unmatchedTracks
            .map((u) => (u.artist ? `${u.title} - ${u.artist}` : u.title))
            .join('\n');
          await ctx.ui.copy(text);
          ctx.ui.haptic('success');
          ctx.ui.toast(`已复制 ${unmatchedTracks.length} 首未匹配清单`);
        }
      },
    });
  },
  teardown() {
    // Cleanup handled cleanly via runSeq invalidation on reload
  },
});

pluginDefinition._helpers = {
  normalizeText,
  parsePlainTextTracks,
  parseSourceInput,
  scoreCandidate,
  pickBestCandidate,
  extractNetEaseTrack,
  extractQqTrack,
  extractQqHtmlInitialTracks,
};

module.exports = pluginDefinition;
