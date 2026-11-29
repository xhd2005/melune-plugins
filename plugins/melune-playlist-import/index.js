// melune-playlist-import v1.1.0 — Official MELUNE Large-Scale Playlist Migration Plugin (melune-ext/v1)
// Supports up to 2,000 tracks across NetEase Cloud Music (batched trackIds hydration),
// QQ Music (paginated musicu.fcg + classic + HTML fallback), shortlink redirects, and plain text.
// Features: 4-way concurrent matcher with adaptive 429 backoff, 25-track persistent checkpoint resume,
// non-blocking stop, 30-track chunked cloud writes with live progress, retries, and auto-volume split.

const STORAGE_HISTORY_KEY = 'history.v1';
const STORAGE_CHECKPOINT_KEY = 'checkpoint.v1';
const MAX_IMPORT_TRACKS = 2000;
const MATCH_CONCURRENCY = 4;
const CHECKPOINT_INTERVAL = 25;
const WRITE_BATCH_SIZE = 30;
const QQ_PAGE_SIZE = 300;
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

const VERSION_PENALTY_RE =
  /\b(dj|remix|live|karaoke|instrumental|cover|mashup)\b|伴奏|纯音乐|翻唱|铃声|串烧|慢摇|电音|现场版|吉他版|钢琴版/i;
const PLAYLIST_CAPACITY_ERROR_RE = /上限|已满|最多|超过|limit|max\s*(?:track|song|size|count)|exceed|full|overflow/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms || 0)));
}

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

function isPlaylistCapacityError(err) {
  const msg = String((err && (err.message || err.errmsg)) || err || '');
  return PLAYLIST_CAPACITY_ERROR_RE.test(msg);
}

function buildSplitPlaylistName(baseName, volumeIndex) {
  const clean = String(baseName || '导入歌单').trim() || '导入歌单';
  if (volumeIndex <= 1) return clean.slice(0, 40);
  const suffix = ` (${volumeIndex})`;
  return `${clean.slice(0, Math.max(1, 40 - suffix.length))}${suffix}`;
}

function compactSongForCheckpoint(song) {
  if (!song || !song.hash) return null;
  return {
    id: String(song.id || song.hash),
    hash: String(song.hash),
    hash320: song.hash320 || undefined,
    hashFlac: song.hashFlac || undefined,
    hashHigh: song.hashHigh || undefined,
    mixSongId: song.mixSongId || undefined,
    albumId: song.albumId || undefined,
    title: String(song.title || ''),
    artist: String(song.artist || ''),
    album: String(song.album || ''),
    duration: Number(song.duration || 0),
    coverUrl: String(song.coverUrl || ''),
  };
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
    line = line.replace(/^(?:\[\d+\]|\(?\d{1,4}\)?[.)、\s-]+|[-•·]\s+)/, '').trim();
    if (!line) continue;

    let title = '';
    let artist = '';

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

  const explicitNe = /^(?:netease|wy|wyy|网易云)\s*[:：#]\s*(\d{5,15})$/i.exec(text);
  if (explicitNe) {
    return { kind: 'netease', id: explicitNe[1] };
  }
  const explicitQq = /^(?:qq|qqmusic|qq音乐)\s*[:：#]\s*(\d{5,15})$/i.exec(text);
  if (explicitQq) {
    return { kind: 'qq', id: explicitQq[1] };
  }

  const urlMatch = /https?:\/\/[^\s"'<>）)】》]+/i.exec(text);
  const url = urlMatch ? urlMatch[0].replace(/[.,;!?，。；！？]+$/, '') : '';

  if (url) {
    if (/^https?:\/\/163cn\.tv\/[a-z0-9]+/i.test(url) || /^https?:\/\/163cn\.link\//i.test(url)) {
      return { kind: 'netease-short', url };
    }
    if (/music\.163\.com/i.test(url)) {
      const idMatch =
        /[?&#/]playlist(?:\/|\?[^#]*\bid=)(\d{5,15})/i.exec(url) ||
        /[?&]id=(\d{5,15})/i.exec(url);
      if (idMatch) {
        return { kind: 'netease', id: idMatch[1], url };
      }
      return { kind: 'netease-short', url };
    }

    if (/^https?:\/\/c6\.y\.qq\.com\//i.test(url) || /^https?:\/\/c\.y\.qq\.com\/base\/fcgi-bin\/u/i.test(url)) {
      return { kind: 'qq-short', url };
    }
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
    score += artistMatched ? 34 : -10;
  } else if (srcArtists.length === 0) {
    score += 10;
  }

  const srcDur = Number(source.durationSec || 0);
  const candDur = Number(candidate.duration || 0);
  if (srcDur > 20 && candDur > 20) {
    const diff = Math.abs(srcDur - candDur);
    if (diff <= 4) score += 16;
    else if (diff <= 12) score += 8;
    else if (diff > 45) score -= 18;
  }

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
    let savedCheckpoint = await ctx.storage.get(STORAGE_CHECKPOINT_KEY, null);
    if (!savedCheckpoint || !Array.isArray(savedCheckpoint.sourceTracks) || !savedCheckpoint.sourceTracks.length) {
      savedCheckpoint = null;
    }

    let rawInput = (savedCheckpoint && savedCheckpoint.rawInput) || '';
    let phase = 'idle'; // 'idle' | 'parsing' | 'matching' | 'ready' | 'importing' | 'done' | 'error'
    let statusMessage = '';
    let sourceLabel = '';
    let playlistName = '';
    let sourceTracks = [];
    let matchedSongs = [];
    let unmatchedTracks = [];
    let matchedChecked = 0;
    let fetchDone = 0;
    let fetchTotal = 0;
    let writeDone = 0;
    let writeTotal = 0;
    let writeTargetLabel = '';
    let stopRequested = false;
    let userPlaylists = [];
    let loadingPlaylists = false;
    let lastImportedSummary = '';
    let truncatedFromTotal = 0;
    let runSeq = 0;

    async function saveCheckpointSnapshot(checkedCount, hitsArr, missesArr) {
      if (!sourceTracks.length) return;
      const snap = {
        version: 1,
        rawInput,
        sourceLabel,
        playlistName,
        sourceTracks: sourceTracks.map((t) => ({
          title: t.title,
          artist: t.artist || '',
          durationSec: Number(t.durationSec || 0),
        })),
        cursor: Math.min(checkedCount, sourceTracks.length),
        matchedSongs: hitsArr.map(compactSongForCheckpoint).filter(Boolean),
        unmatchedTracks: missesArr.map((u) => ({
          title: u.title,
          artist: u.artist || '',
          durationSec: Number(u.durationSec || 0),
        })),
        updatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
      };
      savedCheckpoint = snap;
      await ctx.storage.set(STORAGE_CHECKPOINT_KEY, snap);
    }

    async function clearCheckpointSnapshot() {
      savedCheckpoint = null;
      await ctx.storage.remove(STORAGE_CHECKPOINT_KEY);
    }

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

    async function fetchNetEasePlaylist(id, mySeq) {
      const headers = {
        'User-Agent': DESKTOP_UA,
        Referer: 'https://music.163.com/',
        Accept: 'application/json, text/plain, */*',
      };
      let json = await ctx.http.getJson(
        `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(id)}&n=1000&s=0`,
        headers,
        10000,
      );
      let pl = (json && json.playlist) || null;
      if (!pl) {
        json = await ctx.http.getJson(
          `https://music.163.com/api/playlist/detail?id=${encodeURIComponent(id)}`,
          headers,
          10000,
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

      const allTrackIds = Array.isArray(pl.trackIds)
        ? pl.trackIds.map((t) => String((t && t.id) || '').trim()).filter(Boolean)
        : [];
      const totalRaw = Math.max(allTrackIds.length, initialList.length);
      truncatedFromTotal = totalRaw > MAX_IMPORT_TRACKS ? totalRaw : 0;
      const trackIds = allTrackIds.slice(0, MAX_IMPORT_TRACKS);

      const missingIds = trackIds.filter((tid) => !hydratedById.has(tid));
      fetchTotal = trackIds.length || initialList.length;
      fetchDone = Math.min(fetchTotal, hydratedById.size);
      if (missingIds.length > 0) {
        sourceLabel = `网易云音乐 · #${id}`;
        statusMessage = `正在拉取曲目详情 ${fetchDone} / ${fetchTotal}…`;
        ctx.ui.refreshPanel();
      }

      for (let i = 0; i < missingIds.length; i += 100) {
        if (stopRequested || mySeq !== runSeq) break;
        const chunk = missingIds.slice(i, i + 100);
        const cParam = JSON.stringify(chunk.map((tid) => ({ id: Number(tid) })));
        let batch = await ctx.http.getJson(
          `https://music.163.com/api/v3/song/detail?c=${encodeURIComponent(cParam)}`,
          headers,
          10000,
        );
        let songs = (batch && Array.isArray(batch.songs) ? batch.songs : null) || null;
        if (!songs || !songs.length) {
          batch = await ctx.http.getJson(
            `https://music.163.com/api/song/detail?ids=${encodeURIComponent(`[${chunk.join(',')}]`)}`,
            headers,
            10000,
          );
          songs = (batch && Array.isArray(batch.songs) ? batch.songs : null) || [];
        }
        for (const raw of songs) {
          const parsed = extractNetEaseTrack(raw);
          if (parsed && parsed.id) {
            hydratedById.set(parsed.id, parsed);
          }
        }
        fetchDone = Math.min(fetchTotal, hydratedById.size);
        statusMessage = `正在拉取曲目详情 ${fetchDone} / ${fetchTotal}…`;
        ctx.ui.refreshPanel();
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

    async function fetchQqPlaylist(id, mySeq) {
      const headers = {
        'User-Agent': DESKTOP_UA,
        Referer: 'https://y.qq.com/',
        Origin: 'https://y.qq.com',
        Accept: 'application/json, text/plain, */*',
      };

      // Channel 1: Classic JSON endpoint (use directly if not truncated)
      let classicFallback = null;
      const json1 = await ctx.http.getJson(
        `https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&new_format=1&disstid=${encodeURIComponent(id)}&format=json&inCharset=utf8&outCharset=utf-8`,
        headers,
        10000,
      );
      const cd1 = json1 && Array.isArray(json1.cdlist) ? json1.cdlist[0] : null;
      if (cd1 && Array.isArray(cd1.songlist) && cd1.songlist.length > 0) {
        const declaredTotal = Number(cd1.songnum || cd1.total_song_num || cd1.songlist.length) || cd1.songlist.length;
        const tracks = cd1.songlist.map(extractQqTrack).filter(Boolean).slice(0, MAX_IMPORT_TRACKS);
        const resultObj = {
          name: String(cd1.dissname || `QQ 音乐歌单 ${id}`).trim(),
          tracks,
          label: `QQ 音乐 · #${id}`,
        };
        if (tracks.length >= Math.min(declaredTotal, MAX_IMPORT_TRACKS)) {
          truncatedFromTotal = declaredTotal > MAX_IMPORT_TRACKS ? declaredTotal : 0;
          return resultObj;
        }
        classicFallback = resultObj;
      }

      // Channel 2: Paginated MusicU RPC (song_begin = 0, 300, 600... up to 2,000!)
      const pagedTracks = [];
      const seenKeys = new Set();
      let dissName = (classicFallback && classicFallback.name) || `QQ 音乐歌单 ${id}`;
      let totalSongNum = 0;

      for (let begin = 0; begin < MAX_IMPORT_TRACKS; begin += QQ_PAGE_SIZE) {
        if (stopRequested || mySeq !== runSeq) break;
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
                onlysonglist: begin === 0 ? 0 : 1,
                song_begin: begin,
                song_num: QQ_PAGE_SIZE,
              },
            },
          },
          headers,
          10000,
        );
        const rpcData = rpcRes && rpcRes.json && rpcRes.json.req_0 && rpcRes.json.req_0.data;
        if (!rpcData) break;

        if (begin === 0) {
          dissName = String(
            (rpcData.dirinfo && rpcData.dirinfo.title) || rpcData.dissname || dissName,
          ).trim();
          totalSongNum = Number(
            (rpcData.dirinfo && rpcData.dirinfo.songnum) || rpcData.total_song_num || rpcData.songnum || 0,
          );
          if (totalSongNum > MAX_IMPORT_TRACKS) {
            truncatedFromTotal = totalSongNum;
          }
        }

        const rpcSongs = (rpcData && (rpcData.songlist || rpcData.list)) || [];
        if (!Array.isArray(rpcSongs) || !rpcSongs.length) break;

        let addedOnPage = 0;
        for (const raw of rpcSongs) {
          const parsed = extractQqTrack(raw);
          if (!parsed) continue;
          const k = `${normalizeText(parsed.title)}::${normalizeText(parsed.artist)}::${parsed.durationSec}`;
          if (seenKeys.has(k)) continue;
          seenKeys.add(k);
          pagedTracks.push(parsed);
          addedOnPage += 1;
          if (pagedTracks.length >= MAX_IMPORT_TRACKS) break;
        }

        fetchTotal = Math.min(MAX_IMPORT_TRACKS, Math.max(totalSongNum || 0, pagedTracks.length));
        fetchDone = pagedTracks.length;
        sourceLabel = `QQ 音乐 · #${id}`;
        statusMessage = `正在分页拉取 QQ 歌单 ${fetchDone} / ${fetchTotal}…`;
        ctx.ui.refreshPanel();

        if (addedOnPage === 0 || rpcSongs.length < QQ_PAGE_SIZE) break;
        if (totalSongNum > 0 && pagedTracks.length >= Math.min(totalSongNum, MAX_IMPORT_TRACKS)) break;
      }

      if (pagedTracks.length > 0 && (!classicFallback || pagedTracks.length >= classicFallback.tracks.length)) {
        return { name: dissName, tracks: pagedTracks, label: `QQ 音乐 · #${id}` };
      }
      if (classicFallback && classicFallback.tracks.length > 0) {
        return classicFallback;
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

    async function runMatchLoop(mySeq, startCursor, initialHits, initialMisses) {
      phase = 'matching';
      const total = sourceTracks.length;
      const seenHash = new Set();
      const hits = [];
      const misses = [];

      for (const s of initialHits || []) {
        if (s && s.hash) {
          const h = String(s.hash).toLowerCase();
          if (!seenHash.has(h)) {
            seenHash.add(h);
            hits.push(s);
          }
        }
      }
      for (const u of initialMisses || []) {
        if (u && u.title) misses.push(u);
      }

      matchedSongs = hits;
      unmatchedTracks = misses;
      matchedChecked = startCursor;
      statusMessage = `正在 4 路并发匹配酷狗曲库（${matchedChecked} / ${total}，已命中 ${hits.length} 首）…`;
      ctx.ui.refreshPanel();

      const remainingCount = Math.max(0, total - startCursor);
      const slotResults = new Array(remainingCount).fill(undefined);
      let nextRelIdx = 0;
      let consecutiveErrors = 0;
      let lastCheckpointAt = matchedChecked;
      let lastUiFlushAt = Date.now();
      let savingCheckpoint = false;

      const matchWithBackoff = async (track) => {
        const primaryQuery = track.artist ? `${track.title} ${track.artist}` : track.title;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const first = await ctx.kugou.searchSongs(primaryQuery, 1, 8);
            consecutiveErrors = 0;
            let picked = pickBestCandidate(track, (first && first.songs) || []);
            if (!picked && track.artist) {
              const retry = await ctx.kugou.searchSongs(track.title, 1, 8);
              picked = pickBestCandidate(track, (retry && retry.songs) || []);
            }
            return picked;
          } catch {
            consecutiveErrors += 1;
            const waitMs = consecutiveErrors >= 3 ? 2000 : 800;
            if (attempt === 0 && !stopRequested && mySeq === runSeq) {
              await sleep(waitMs);
            }
          }
        }
        return null;
      };

      const collectOrderedProgress = () => {
        const nextHits = [...hits];
        const nextMisses = [...misses];
        const localSeen = new Set(seenHash);
        let contiguousChecked = startCursor;
        for (let i = 0; i < slotResults.length; i += 1) {
          const res = slotResults[i];
          if (res === undefined) break;
          contiguousChecked = startCursor + i + 1;
          if (res && res.hash) {
            const h = String(res.hash).toLowerCase();
            if (!localSeen.has(h)) {
              localSeen.add(h);
              nextHits.push(res);
            }
          } else {
            nextMisses.push(sourceTracks[startCursor + i]);
          }
        }
        return { contiguousChecked, nextHits, nextMisses };
      };

      const worker = async () => {
        while (!stopRequested && mySeq === runSeq) {
          const relIdx = nextRelIdx++;
          if (relIdx >= remainingCount) break;
          const hit = await matchWithBackoff(sourceTracks[startCursor + relIdx]);
          if (mySeq !== runSeq) return;
          slotResults[relIdx] = hit || null;
          matchedChecked += 1;

          const shouldCheckpoint =
            !savingCheckpoint &&
            (matchedChecked - lastCheckpointAt >= CHECKPOINT_INTERVAL || matchedChecked === total);
          if (shouldCheckpoint) {
            savingCheckpoint = true;
            lastCheckpointAt = matchedChecked;
            const snapData = collectOrderedProgress();
            if (snapData.contiguousChecked > startCursor) {
              try {
                await saveCheckpointSnapshot(
                  snapData.contiguousChecked,
                  snapData.nextHits,
                  snapData.nextMisses,
                );
              } finally {
                savingCheckpoint = false;
              }
            } else {
              savingCheckpoint = false;
            }
          }

          const now = Date.now();
          if (now - lastUiFlushAt >= 280 || matchedChecked === total) {
            lastUiFlushAt = now;
            let liveHits = hits.length;
            for (let j = 0; j < slotResults.length; j += 1) {
              if (slotResults[j] && slotResults[j].hash) liveHits += 1;
            }
            statusMessage = `正在 4 路并发匹配酷狗曲库（${matchedChecked} / ${total}，已命中 ${liveHits} 首）…`;
            ctx.ui.refreshPanel();
          }
        }
      };

      const workerCount = Math.min(MATCH_CONCURRENCY, Math.max(1, remainingCount));
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (mySeq !== runSeq) return;

      const finalData = collectOrderedProgress();
      // Also gather any completed results beyond the contiguous frontier if stopped early
      const finalSeen = new Set(finalData.nextHits.map((s) => String(s.hash).toLowerCase()));
      for (let i = finalData.contiguousChecked - startCursor; i < slotResults.length; i += 1) {
        const res = slotResults[i];
        if (res === undefined) continue;
        if (res && res.hash) {
          const h = String(res.hash).toLowerCase();
          if (!finalSeen.has(h)) {
            finalSeen.add(h);
            finalData.nextHits.push(res);
          }
        } else {
          finalData.nextMisses.push(sourceTracks[startCursor + i]);
        }
      }

      matchedSongs = finalData.nextHits;
      unmatchedTracks = finalData.nextMisses;
      await saveCheckpointSnapshot(finalData.contiguousChecked, matchedSongs, unmatchedTracks);

      phase = 'ready';
      statusMessage = stopRequested
        ? `已暂停并保存断点：共命中 ${matchedSongs.length} 首（已完成 ${finalData.contiguousChecked}/${total}）`
        : `匹配完成：共命中 ${matchedSongs.length} / ${total} 首${truncatedFromTotal ? `（原歌单 ${truncatedFromTotal} 首，已截取前 ${MAX_IMPORT_TRACKS} 首）` : ''}`;
      ctx.ui.haptic(matchedSongs.length > 0 ? 'success' : 'light');
      ctx.log('info', statusMessage);
      ctx.ui.refreshPanel();
    }

    async function runParseAndMatch(inputText) {
      const mySeq = ++runSeq;
      rawInput = String(inputText || '').trim();
      stopRequested = false;
      lastImportedSummary = '';
      truncatedFromTotal = 0;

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
      fetchDone = 0;
      fetchTotal = 0;
      statusMessage = '正在解析歌单与全量曲目…';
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
          fetched = await fetchNetEasePlaylist(resolvedId, mySeq);
        } else if (parsed.kind === 'netease') {
          fetched = await fetchNetEasePlaylist(parsed.id, mySeq);
        } else if (parsed.kind === 'qq-short') {
          const resolvedId = await resolveShortlinkId(parsed.url, 'qq');
          if (!resolvedId) throw new Error('QQ 音乐短链解析失败，请直接复制完整歌单链接');
          fetched = await fetchQqPlaylist(resolvedId, mySeq);
        } else if (parsed.kind === 'qq') {
          fetched = await fetchQqPlaylist(parsed.id, mySeq);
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
        fetchDone = sourceTracks.length;
        fetchTotal = sourceTracks.length;
        ctx.log('info', `解析完成：${sourceLabel}，共 ${sourceTracks.length} 首，开始 4 路并发匹配`);
        await runMatchLoop(mySeq, 0, [], []);
      } catch (err) {
        if (mySeq !== runSeq) return;
        phase = 'error';
        statusMessage = (err && err.message) || '歌单解析失败，请稍后重试';
        ctx.log('error', statusMessage);
        ctx.ui.toast(statusMessage, 3200);
        ctx.ui.refreshPanel();
      }
    }

    async function resumeFromCheckpoint() {
      if (!savedCheckpoint || !Array.isArray(savedCheckpoint.sourceTracks) || !savedCheckpoint.sourceTracks.length) {
        ctx.ui.toast('暂无可恢复的断点进度');
        return;
      }
      const mySeq = ++runSeq;
      stopRequested = false;
      lastImportedSummary = '';
      rawInput = savedCheckpoint.rawInput || rawInput;
      sourceLabel = savedCheckpoint.sourceLabel || '恢复歌单';
      playlistName = savedCheckpoint.playlistName || '导入歌单';
      sourceTracks = savedCheckpoint.sourceTracks;
      const startCursor = Math.min(Number(savedCheckpoint.cursor || 0), sourceTracks.length);
      const prevHits = Array.isArray(savedCheckpoint.matchedSongs) ? savedCheckpoint.matchedSongs : [];
      const prevMisses = Array.isArray(savedCheckpoint.unmatchedTracks) ? savedCheckpoint.unmatchedTracks : [];
      ctx.log('info', `从断点恢复匹配：${startCursor} / ${sourceTracks.length}`);
      await runMatchLoop(mySeq, startCursor, prevHits, prevMisses);
    }

    function useCheckpointDirectly() {
      if (!savedCheckpoint || !Array.isArray(savedCheckpoint.matchedSongs) || !savedCheckpoint.matchedSongs.length) {
        ctx.ui.toast('断点中暂无已匹配歌曲');
        return;
      }
      rawInput = savedCheckpoint.rawInput || rawInput;
      sourceLabel = savedCheckpoint.sourceLabel || '恢复歌单';
      playlistName = savedCheckpoint.playlistName || '导入歌单';
      sourceTracks = Array.isArray(savedCheckpoint.sourceTracks) ? savedCheckpoint.sourceTracks : [];
      matchedSongs = [...savedCheckpoint.matchedSongs];
      unmatchedTracks = Array.isArray(savedCheckpoint.unmatchedTracks) ? [...savedCheckpoint.unmatchedTracks] : [];
      matchedChecked = Number(savedCheckpoint.cursor || matchedSongs.length);
      phase = 'ready';
      statusMessage = `已载入断点结果：共 ${matchedSongs.length} 首已匹配歌曲，可直接导入`;
      ctx.ui.haptic('success');
      ctx.ui.refreshPanel();
    }

    async function recordHistory(entry) {
      history = [entry, ...history].slice(0, 8);
      await ctx.storage.set(STORAGE_HISTORY_KEY, history);
    }

    async function writeTracksInBatches(initialListId, baseName, tracks, allowAutoSplit) {
      let activeListId = initialListId;
      let volumeIndex = 1;
      const volumeNames = [baseName];
      let totalAdded = 0;
      let failedBatches = 0;

      writeDone = 0;
      writeTotal = tracks.length;
      writeTargetLabel = baseName;
      statusMessage = `正在写入云端歌单「${baseName}」0 / ${tracks.length}…`;
      ctx.ui.refreshPanel();

      for (let offset = 0; offset < tracks.length; offset += WRITE_BATCH_SIZE) {
        const batch = tracks.slice(offset, offset + WRITE_BATCH_SIZE);
        let batchOk = false;

        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            const added = await ctx.kugou.addTracksToPlaylist(activeListId, batch);
            totalAdded += Number(added || batch.length);
            batchOk = true;
            break;
          } catch (err) {
            if (allowAutoSplit && isPlaylistCapacityError(err) && volumeIndex < 8) {
              volumeIndex += 1;
              const nextVolName = buildSplitPlaylistName(baseName, volumeIndex);
              ctx.log('warn', `歌单「${writeTargetLabel}」触发容量上限，自动新建分卷「${nextVolName}」续写`);
              const nextCreated = await ctx.kugou.createPlaylist(nextVolName, false);
              const nextId = nextCreated && (nextCreated.listId || nextCreated.id);
              if (!nextId) {
                throw err;
              }
              activeListId = nextId;
              writeTargetLabel = nextVolName;
              volumeNames.push(nextVolName);
              attempt = -1; // Retry this exact batch against the new volume
              continue;
            }
            if (attempt < 2) {
              await sleep(attempt === 0 ? 600 : 1400);
            }
          }
        }

        if (!batchOk) {
          failedBatches += 1;
        }
        writeDone = Math.min(tracks.length, offset + batch.length);
        statusMessage = `正在写入云端歌单「${writeTargetLabel}」${writeDone} / ${tracks.length}…`;
        ctx.ui.refreshPanel();
      }

      return { totalAdded, failedBatches, volumeNames };
    }

    async function importIntoNewPlaylist() {
      if (!matchedSongs.length) {
        ctx.ui.toast('暂无已匹配歌曲可导入');
        return;
      }
      const targetName = String(playlistName || '').trim() || `导入歌单 ${new Date().toISOString().slice(0, 10)}`;
      phase = 'importing';
      writeDone = 0;
      writeTotal = matchedSongs.length;
      writeTargetLabel = targetName;
      statusMessage = `正在新建云端歌单「${targetName}」并分批写入 ${matchedSongs.length} 首歌曲…`;
      ctx.ui.refreshPanel();

      try {
        const created = await ctx.kugou.createPlaylist(targetName, false);
        const listId = created && (created.listId || created.id);
        if (!listId) {
          throw new Error('新建云端歌单失败，请确认已登录酷狗账号');
        }
        const { totalAdded, failedBatches, volumeNames } = await writeTracksInBatches(
          listId,
          targetName,
          matchedSongs,
          true,
        );
        phase = 'done';
        const volText =
          volumeNames.length > 1
            ? `（已自动分卷：${volumeNames.map((n) => `「${n}」`).join('、')}）`
            : `到新建歌单「${targetName}」`;
        const failText = failedBatches > 0 ? `，${failedBatches} 批网络超时已跳过` : '';
        lastImportedSummary = `已导入 ${totalAdded} 首${volText}${failText}`;
        statusMessage = lastImportedSummary;
        await clearCheckpointSnapshot();
        await recordHistory({
          name: targetName,
          source: sourceLabel,
          matched: totalAdded,
          total: sourceTracks.length,
          at: new Date().toISOString().slice(0, 16).replace('T', ' '),
        });
        ctx.ui.haptic('success');
        ctx.ui.toast(lastImportedSummary, 3500);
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
      writeDone = 0;
      writeTotal = matchedSongs.length;
      writeTargetLabel = name;
      statusMessage = `正在分批写入 ${matchedSongs.length} 首歌曲到「${name}」…`;
      ctx.ui.refreshPanel();
      try {
        const { totalAdded, failedBatches, volumeNames } = await writeTracksInBatches(
          listId,
          name,
          matchedSongs,
          true,
        );
        phase = 'done';
        const extraVol =
          volumeNames.length > 1
            ? `（超限部分已自动分卷至 ${volumeNames.slice(1).map((n) => `「${n}」`).join('、')}）`
            : '';
        const failText = failedBatches > 0 ? `，${failedBatches} 批超时已跳过` : '';
        lastImportedSummary = `已追加 ${totalAdded} 首到歌单「${name}」${extraVol}${failText}`;
        statusMessage = lastImportedSummary;
        await clearCheckpointSnapshot();
        await recordHistory({
          name,
          source: sourceLabel,
          matched: totalAdded,
          total: sourceTracks.length,
          at: new Date().toISOString().slice(0, 16).replace('T', ' '),
        });
        ctx.ui.haptic('success');
        ctx.ui.toast(lastImportedSummary, 3500);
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
        if (phase === 'parsing' && fetchTotal > 0) {
          return { text: `拉取 ${fetchDone}/${fetchTotal}`, tone: 'accent' };
        }
        if (phase === 'matching') {
          return { text: `${matchedChecked}/${sourceTracks.length || '…'}`, tone: 'accent' };
        }
        if (phase === 'importing' && writeTotal > 0) {
          return { text: `写入 ${writeDone}/${writeTotal}`, tone: 'accent' };
        }
        if (phase === 'ready' && matchedSongs.length > 0) {
          return { text: `待导入 ${matchedSongs.length} 首`, tone: 'success' };
        }
        if (savedCheckpoint && savedCheckpoint.cursor < savedCheckpoint.sourceTracks.length) {
          return { text: `可续传 ${savedCheckpoint.cursor}/${savedCheckpoint.sourceTracks.length}`, tone: 'warning' };
        }
        return null;
      },
      render() {
        const sections = [];

        if (
          phase !== 'parsing' &&
          phase !== 'matching' &&
          phase !== 'importing' &&
          savedCheckpoint &&
          savedCheckpoint.sourceTracks.length > 0 &&
          (savedCheckpoint.cursor < savedCheckpoint.sourceTracks.length ||
            (phase === 'idle' && savedCheckpoint.matchedSongs && savedCheckpoint.matchedSongs.length > 0))
        ) {
          const cpDone = savedCheckpoint.cursor || 0;
          const cpTotal = savedCheckpoint.sourceTracks.length;
          const cpHits = (savedCheckpoint.matchedSongs && savedCheckpoint.matchedSongs.length) || 0;
          const hasRemaining = cpDone < cpTotal;
          sections.push({
            title: '检测到上次中断进度',
            blocks: [
              {
                type: 'progress',
                label: savedCheckpoint.playlistName || savedCheckpoint.sourceLabel || '未完成导入任务',
                current: cpDone,
                total: cpTotal,
                detail: `已命中 ${cpHits} 首 · 更新于 ${savedCheckpoint.updatedAt || '刚刚'}`,
                tone: hasRemaining ? 'warning' : 'success',
              },
              {
                type: 'button-row',
                buttons: [
                  ...(hasRemaining
                    ? [
                        {
                          id: 'resume_checkpoint',
                          label: `继续匹配剩余 (${cpTotal - cpDone})`,
                          action: 'resume_checkpoint',
                          variant: 'primary',
                        },
                      ]
                    : []),
                  {
                    id: 'use_checkpoint_now',
                    label: `直接导入已匹配 (${cpHits})`,
                    action: 'use_checkpoint_now',
                    variant: hasRemaining ? 'secondary' : 'primary',
                    disabled: cpHits === 0,
                  },
                  {
                    id: 'clear_checkpoint',
                    label: '清除断点',
                    action: 'clear_checkpoint',
                    variant: 'danger',
                  },
                ],
              },
            ],
          });
        }

        sections.push({
          title: '粘贴外部歌单链接或纯文本',
          blocks: [
            {
              type: 'text-input',
              id: 'source_input',
              label: '支持网易云 / QQ 音乐千首大歌单、短链或纯文本',
              placeholder:
                '粘贴网易云 / QQ 音乐歌单分享链接（含 163cn.tv / c6.y.qq.com 短链）\n或直接粘贴每行一首：晴天 - 周杰伦',
              value: rawInput,
              submitLabel: phase === 'matching' || phase === 'parsing' ? '处理中…' : '解析并匹配',
              action: 'parse_and_match',
              multiline: true,
              rows: 4,
              clearable: true,
              hint: `单次最高支持 ${MAX_IMPORT_TRACKS} 首全量分页拉取，4 路并发匹配并每 ${CHECKPOINT_INTERVAL} 首自动保存断点，随时可暂停续传。`,
            },
          ],
        });

        if (phase === 'parsing' || phase === 'matching') {
          const isParsing = phase === 'parsing';
          const cur = isParsing ? fetchDone : matchedChecked;
          const tot = isParsing ? Math.max(fetchTotal, 1) : Math.max(sourceTracks.length, 1);
          sections.push({
            title: isParsing ? '全量分页拉取中' : '实时匹配进度',
            blocks: [
              {
                type: 'progress',
                label: sourceLabel || '正在读取歌单',
                current: cur,
                total: tot,
                detail: statusMessage,
                tone: 'accent',
              },
              {
                type: 'button-row',
                buttons: [
                  {
                    id: 'stop_match',
                    label: stopRequested ? '正在停止…' : '停止并保存断点',
                    action: 'stop_match',
                    variant: 'danger',
                    disabled: stopRequested,
                    allowWhileBusy: true,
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
          ];

          if (phase === 'importing') {
            resultBlocks.push({
              type: 'progress',
              label: `正在分批写入「${writeTargetLabel || playlistName}」`,
              current: writeDone,
              total: Math.max(writeTotal, 1),
              detail: `每批 ${WRITE_BATCH_SIZE} 首 · 失败自动重试，触及歌单上限自动分卷`,
              tone: 'accent',
            });
          } else {
            resultBlocks.push({
              type: 'kv-grid',
              columns: 3,
              items: [
                { label: '已匹配', value: `${matchedSongs.length} 首`, accent: true },
                { label: '未匹配', value: `${unmatchedTracks.length} 首`, muted: unmatchedTracks.length === 0 },
                { label: '待建单名', value: playlistName || '导入歌单' },
              ],
            });
          }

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
                    label:
                      phase === 'importing'
                        ? `写入中 ${writeDone}/${writeTotal}…`
                        : `新建歌单并导入 (${matchedSongs.length})`,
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
                title: '轻点下方歌单直接分批追加写入',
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
            const previewLines = unmatchedTracks.slice(0, 20).map((u, idx) => ({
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
          subtitle: '最高 2,000 首全量迁入 · 断点续传 · 超限自动分卷 · 零空歌单',
          sections,
        };
      },

      async onAction(action, payload) {
        if (action === 'parse_and_match') {
          const val = String((payload && payload.value) || rawInput || '').trim();
          void runParseAndMatch(val);
          return;
        }
        if (action === 'resume_checkpoint') {
          void resumeFromCheckpoint();
          return;
        }
        if (action === 'use_checkpoint_now') {
          useCheckpointDirectly();
          return;
        }
        if (action === 'clear_checkpoint') {
          await clearCheckpointSnapshot();
          ctx.ui.toast('已清除断点进度');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'stop_match') {
          stopRequested = true;
          ctx.ui.toast('正在停止并保存断点进度…');
          ctx.ui.refreshPanel();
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
          void importIntoNewPlaylist();
          return;
        }
        if (action === 'import_existing') {
          const listId = String((payload && payload.listId) || '').trim();
          const name = String((payload && payload.name) || '歌单').trim();
          void importIntoExistingPlaylist(listId, name);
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
  MAX_IMPORT_TRACKS,
  MATCH_CONCURRENCY,
  CHECKPOINT_INTERVAL,
  WRITE_BATCH_SIZE,
  normalizeText,
  parsePlainTextTracks,
  parseSourceInput,
  scoreCandidate,
  pickBestCandidate,
  extractNetEaseTrack,
  extractQqTrack,
  extractQqHtmlInitialTracks,
  isPlaylistCapacityError,
  buildSplitPlaylistName,
};

module.exports = pluginDefinition;
