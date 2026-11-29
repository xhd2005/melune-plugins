// melune-local-music v1.0.0 — Official MELUNE Local Audio Scanner & Metadata/Lyrics Enricher (melune-ext/v1)
// Uses read-only Android MediaStore via ctx.media (zero all-files access, never edits/deletes local files).
// Enriches local files with HD album art + normalized metadata + KuGou hash/mixSongId for KRC word-by-word lyrics,
// while ALWAYS keeping resolvedUrl = content://... so ExoPlayer plays the real local file at 0ms offline!

const STORAGE_ENRICH_MAP_KEY = 'enrich.map.v1';
const STORAGE_PREFS_KEY = 'prefs.v1';
const STORAGE_LAST_SCAN_KEY = 'lastScan.v1';
const ENRICH_CONCURRENCY = 3;
const TRACK_LIST_PAGE_SIZE = 50;

const AUDIO_EXT_RE = /\.(flac|mp3|m4a|ogg|wav|aac|ape|opus|wma|alac|aiff|dsf|dff)$/i;
const QUALITY_TAG_RE =
  /[\[\(【（]\s*(?:flac|hq|sq|hr|hi-?res|320k|128k|mp3|wav|m4a|lossless|无损|母带|高品)\s*[\]\)】）]/gi;
const LEADING_INDEX_RE = /^\d{1,2}\s*[.\-_、]\s*(?=\S)/;
const VERSION_PENALTY_RE =
  /\b(dj|remix|live|karaoke|instrumental|cover|mashup)\b|伴奏|纯音乐|翻唱|铃声|串烧|慢摇|电音|现场版/i;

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

function cleanLocalFileName(fileName) {
  const raw = String(fileName || '').trim();
  if (!raw) return { title: '', artist: '' };
  const noExt = raw.replace(AUDIO_EXT_RE, '').trim();
  const noTag = noExt.replace(QUALITY_TAG_RE, '').trim();
  const cleaned = noTag.replace(LEADING_INDEX_RE, '').trim();
  if (!cleaned) return { title: noExt, artist: '' };

  const spaced = /^(.+?)\s+[-–—―]\s+(.+)$/.exec(cleaned);
  if (spaced) {
    return { artist: spaced[1].trim(), title: spaced[2].trim() };
  }
  const tight = /^([^-]{2,}?)-([^-]+)$/.exec(cleaned);
  if (tight) {
    return { artist: tight[1].trim(), title: tight[2].trim() };
  }
  return { title: cleaned, artist: '' };
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem < 10 ? '0' : ''}${rem}`;
}

function scoreCatalogMatch(localTrack, candidate) {
  if (!candidate || !candidate.hash) return -999;
  const srcTitleRaw = String(localTrack.title || '');
  const srcTitle = normalizeText(srcTitleRaw);
  const candTitleRaw = String(candidate.title || '');
  const candTitle = normalizeText(candTitleRaw);
  if (!srcTitle || !candTitle) return 0;

  let score = 0;
  if (candTitle === srcTitle) {
    score += 54;
  } else if (candTitle.includes(srcTitle) || srcTitle.includes(candTitle)) {
    const ratio = Math.min(candTitle.length, srcTitle.length) / Math.max(candTitle.length, srcTitle.length, 1);
    score += Math.round(24 + ratio * 22);
  } else {
    const words = srcTitle.split(' ').filter(Boolean);
    const hits = words.filter((w) => candTitle.includes(w)).length;
    if (words.length > 0 && hits > 0) {
      score += Math.round((hits / words.length) * 26);
    }
  }

  const cleanArtist =
    localTrack.artist && localTrack.artist !== '未知歌手' && !/^<unknown>$/i.test(localTrack.artist)
      ? localTrack.artist
      : '';
  const srcArtists = splitArtistTokens(cleanArtist);
  const candArtists = splitArtistTokens(candidate.artist);
  if (srcArtists.length > 0 && candArtists.length > 0) {
    let hit = false;
    for (const sa of srcArtists) {
      if (candArtists.some((ca) => ca === sa || ca.includes(sa) || sa.includes(ca))) {
        hit = true;
        break;
      }
    }
    score += hit ? 34 : -12;
  } else if (srcArtists.length === 0) {
    score += 12;
  }

  const srcDur = Number(localTrack.duration || 0);
  const candDur = Number(candidate.duration || 0);
  if (srcDur > 20 && candDur > 20) {
    const diff = Math.abs(srcDur - candDur);
    if (diff <= 4) score += 18;
    else if (diff <= 12) score += 8;
    else if (diff > 45) score -= 20;
  }

  if (VERSION_PENALTY_RE.test(candTitleRaw) && !VERSION_PENALTY_RE.test(srcTitleRaw)) {
    score -= 32;
  }
  if (candidate.coverUrl) {
    score += 4;
  }
  return score;
}

function pickBestCatalogMatch(localTrack, candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  let best = null;
  let bestScore = -999;
  for (const cand of candidates) {
    const sc = scoreCatalogMatch(localTrack, cand);
    if (sc > bestScore) {
      bestScore = sc;
      best = cand;
    }
  }
  return bestScore >= 40 ? best : null;
}

function buildLocalPlayableSong(track, enrichment) {
  const fmt = String(track.format || 'AUDIO').toUpperCase();
  const isLossless = /^(FLAC|WAV|APE|ALAC|DSD)$/.test(fmt);
  const cleaned = cleanLocalFileName(track.fileName);
  const fallbackTitle = track.title || cleaned.title || '本地音频';
  const fallbackArtist =
    track.artist && track.artist !== '未知歌手' ? track.artist : cleaned.artist || '未知歌手';

  return {
    id: String(track.id || `local_${track.contentUri}`),
    hash: (enrichment && enrichment.hash) || '',
    mixSongId: (enrichment && enrichment.mixSongId) || undefined,
    albumId: (enrichment && enrichment.albumId) || undefined,
    title: (enrichment && enrichment.title) || fallbackTitle,
    artist: (enrichment && enrichment.artist) || fallbackArtist,
    album: (enrichment && enrichment.album) || track.album || track.folder || '本机音频',
    duration: Number(track.duration || (enrichment && enrichment.duration) || 0),
    coverUrl: (enrichment && enrichment.coverUrl) || '',
    // CRITICAL: ALWAYS preserve local content:// or file:// URI so ExoPlayer plays local disk file 0ms offline!
    resolvedUrl: String(track.contentUri || ''),
    resolvedQuality: isLossless ? 'flac' : '320',
    sourceTag: isLossless ? `本地无损 ${fmt}` : `本地 ${fmt}`,
  };
}

const pluginDefinition = defineMelunePlugin({
  async setup(ctx) {
    let prefs = await ctx.storage.get(STORAGE_PREFS_KEY, { filterShort: true });
    if (!prefs || typeof prefs !== 'object') prefs = { filterShort: true };
    if (typeof prefs.filterShort !== 'boolean') prefs.filterShort = true;

    let enrichMap = await ctx.storage.get(STORAGE_ENRICH_MAP_KEY, {});
    if (!enrichMap || typeof enrichMap !== 'object' || Array.isArray(enrichMap)) enrichMap = {};

    const cachedScan = await ctx.storage.get(STORAGE_LAST_SCAN_KEY, null);
    let tracks = cachedScan && Array.isArray(cachedScan.tracks) ? cachedScan.tracks : [];
    let folders = cachedScan && Array.isArray(cachedScan.folders) ? cachedScan.folders : [];
    let lastScannedAt = (cachedScan && cachedScan.scannedAt) || '';

    let hasPermission = await ctx.media.checkPermission().catch(() => false);
    let selectedFolder = 'ALL';
    let searchKeyword = '';
    let visibleLimit = TRACK_LIST_PAGE_SIZE;
    let scanning = false;
    let enriching = false;
    let stopEnrichRequested = false;
    let enrichDone = 0;
    let enrichTotal = 0;
    let enrichMatched = 0;
    let enrichSeq = 0;
    let statusMessage = '';

    function getFilteredTracks() {
      const kw = normalizeText(searchKeyword);
      return tracks.filter((t) => {
        if (selectedFolder !== 'ALL' && t.folder !== selectedFolder) return false;
        if (!kw) return true;
        const en = enrichMap[t.id];
        const hay = normalizeText(
          `${(en && en.title) || t.title} ${(en && en.artist) || t.artist} ${(en && en.album) || t.album} ${t.fileName} ${t.folder}`,
        );
        return hay.includes(kw);
      });
    }

    function countEnriched(list) {
      let c = 0;
      for (const t of list) {
        if (enrichMap[t.id] && enrichMap[t.id].hash) c += 1;
      }
      return c;
    }

    async function performScan(autoRequestPermission) {
      if (scanning) return;
      scanning = true;
      statusMessage = '正在通过系统只读 MediaStore 扫描本机音频…';
      ctx.ui.refreshPanel();
      try {
        hasPermission = await ctx.media.checkPermission();
        if (!hasPermission && autoRequestPermission) {
          hasPermission = await ctx.media.requestPermission();
        }
        if (!hasPermission) {
          statusMessage = '尚未获得系统只读音频权限，请点击「授权并扫描」或在系统设置中开启音频读取权限';
          ctx.ui.toast('需要授予只读音频权限才能扫描本机音乐', 3000);
          return;
        }
        const minDurationSec = prefs.filterShort ? 15 : 0;
        const res = await ctx.media.scanLocalAudio({ minDurationSec, limit: 2000 });
        hasPermission = Boolean(res && res.granted);
        tracks = Array.isArray(res && res.tracks) ? res.tracks : [];
        folders = Array.isArray(res && res.folders) ? res.folders : [];
        visibleLimit = TRACK_LIST_PAGE_SIZE;
        if (selectedFolder !== 'ALL' && !folders.some((f) => f.name === selectedFolder)) {
          selectedFolder = 'ALL';
        }
        lastScannedAt = new Date().toISOString().slice(0, 16).replace('T', ' ');
        await ctx.storage.set(STORAGE_LAST_SCAN_KEY, {
          tracks: tracks.slice(0, 2000),
          folders,
          scannedAt: lastScannedAt,
        });
        statusMessage = tracks.length
          ? `扫描完成：共发现 ${tracks.length} 首本机音频（${folders.length} 个目录）`
          : '未在设备曲库中找到符合条件的音频文件（可在下方关闭「过滤短音频」后重试）';
        ctx.log('info', statusMessage);
        ctx.ui.haptic(tracks.length > 0 ? 'success' : 'light');
        ctx.ui.toast(tracks.length ? `已扫描到 ${tracks.length} 首本机音乐` : '未发现本地音频');
      } catch (err) {
        statusMessage = (err && err.message) || '扫描本机音频失败';
        ctx.log('error', statusMessage);
        ctx.ui.toast(statusMessage, 3000);
      } finally {
        scanning = false;
        ctx.ui.refreshPanel();
      }
    }

    async function enrichFilteredTracks(forceAll) {
      const targetList = getFilteredTracks().filter((t) => forceAll || !enrichMap[t.id]);
      if (!targetList.length) {
        ctx.ui.toast('当前列表曲目均已补全词图');
        return;
      }
      const mySeq = ++enrichSeq;
      enriching = true;
      stopEnrichRequested = false;
      enrichDone = 0;
      enrichTotal = targetList.length;
      enrichMatched = 0;
      statusMessage = `正在 3 路联网识曲补全词图（0 / ${enrichTotal}）…`;
      ctx.ui.refreshPanel();

      let cursor = 0;
      let lastPersistCount = 0;
      let lastUiFlushAt = Date.now();

      const recognizeOne = async (track) => {
        const cleaned = cleanLocalFileName(track.fileName);
        const queryTitle = track.title || cleaned.title;
        const queryArtist =
          track.artist && track.artist !== '未知歌手' ? track.artist : cleaned.artist;
        if (!queryTitle) return null;

        const effectiveLocal = {
          ...track,
          title: queryTitle,
          artist: queryArtist,
        };
        const q = queryArtist ? `${queryTitle} ${queryArtist}` : queryTitle;
        try {
          const res = await ctx.kugou.searchSongs(q, 1, 8);
          let best = pickBestCatalogMatch(effectiveLocal, (res && res.songs) || []);
          if (!best && queryArtist) {
            const retry = await ctx.kugou.searchSongs(queryTitle, 1, 8);
            best = pickBestCatalogMatch(effectiveLocal, (retry && retry.songs) || []);
          }
          if (!best) return null;
          return {
            hash: String(best.hash || ''),
            mixSongId: best.mixSongId || undefined,
            albumId: best.albumId || undefined,
            title: String(best.title || queryTitle),
            artist: String(best.artist || queryArtist || '未知歌手'),
            album: String(best.album || track.album || ''),
            coverUrl: String(best.coverUrl || ''),
            duration: Number(best.duration || track.duration || 0),
          };
        } catch {
          return null;
        }
      };

      const worker = async () => {
        while (!stopEnrichRequested && mySeq === enrichSeq) {
          const idx = cursor++;
          if (idx >= targetList.length) break;
          const track = targetList[idx];
          const hit = await recognizeOne(track);
          if (mySeq !== enrichSeq) return;
          if (hit && hit.hash) {
            enrichMap[track.id] = hit;
            enrichMatched += 1;
          }
          enrichDone += 1;

          if (enrichDone - lastPersistCount >= 15 || enrichDone === targetList.length) {
            lastPersistCount = enrichDone;
            await ctx.storage.set(STORAGE_ENRICH_MAP_KEY, enrichMap);
          }

          const now = Date.now();
          if (now - lastUiFlushAt >= 260 || enrichDone === targetList.length) {
            lastUiFlushAt = now;
            statusMessage = `正在 3 路联网识曲补全词图（${enrichDone} / ${enrichTotal}，成功 ${enrichMatched} 首）…`;
            ctx.ui.refreshPanel();
          }
        }
      };

      try {
        const count = Math.min(ENRICH_CONCURRENCY, Math.max(1, targetList.length));
        await Promise.all(Array.from({ length: count }, () => worker()));
        if (mySeq !== enrichSeq) return;
        await ctx.storage.set(STORAGE_ENRICH_MAP_KEY, enrichMap);
        statusMessage = stopEnrichRequested
          ? `已停止识曲：已补全 ${enrichMatched} 首高清封面与逐字歌词`
          : `识曲完成：成功补全 ${enrichMatched} / ${enrichTotal} 首高清封面与 KRC 歌词`;
        ctx.log('info', statusMessage);
        ctx.ui.haptic(enrichMatched > 0 ? 'success' : 'light');
        ctx.ui.toast(statusMessage, 3000);
      } finally {
        if (mySeq === enrichSeq) {
          enriching = false;
          ctx.ui.refreshPanel();
        }
      }
    }

    ctx.registerPanel({
      getBadge() {
        if (enriching) {
          return { text: `识曲 ${enrichDone}/${enrichTotal}`, tone: 'accent' };
        }
        if (tracks.length > 0) {
          return { text: `${tracks.length} 首`, tone: 'accent' };
        }
        return null;
      },
      render() {
        const filtered = getFilteredTracks();
        const totalEnriched = countEnriched(tracks);
        const filteredUnenriched = filtered.filter((t) => !enrichMap[t.id]).length;
        const currentTrack = ctx.player.getCurrentTrack();
        const currentId = currentTrack && currentTrack.id;

        const sections = [
          {
            title: '本机音频概览',
            blocks: [
              {
                type: 'hero-stat',
                label: hasPermission ? '系统只读 MediaStore 本地曲库' : '等待授予只读音频读取权限',
                value: String(tracks.length),
                unit: '首本地曲目',
                sub:
                  statusMessage ||
                  (lastScannedAt
                    ? `上次扫描：${lastScannedAt} · 已补全词图 ${totalEnriched} 首`
                    : '仅只读扫描本机音频目录，播放时 100% 离线直放本地原文件'),
                badge: totalEnriched > 0 ? `已识曲 ${totalEnriched}` : hasPermission ? '已授权' : '未授权',
              },
              {
                type: 'button-row',
                buttons: [
                  {
                    id: 'scan_local',
                    label: scanning
                      ? '扫描中…'
                      : hasPermission
                        ? tracks.length
                          ? '重新扫描本机'
                          : '立即扫描本机'
                        : '授权并扫描本机',
                    action: 'scan_local',
                    variant: 'primary',
                    loading: scanning,
                    disabled: scanning || enriching,
                  },
                  {
                    id: 'enrich_missing',
                    label: enriching
                      ? `识曲中 ${enrichDone}/${enrichTotal}…`
                      : filteredUnenriched > 0
                        ? `联网补全词图 (${filteredUnenriched})`
                        : '全部已补全词图',
                    action: 'enrich_missing',
                    variant: 'secondary',
                    loading: enriching,
                    disabled: scanning || enriching || !filtered.length || filteredUnenriched === 0,
                  },
                ],
              },
            ],
          },
        ];

        if (enriching) {
          sections.push({
            title: '联网识曲补全中',
            blocks: [
              {
                type: 'progress',
                label: '正在匹配高清专辑封面与 KRC 逐字歌词',
                current: enrichDone,
                total: Math.max(enrichTotal, 1),
                detail: `已补全 ${enrichMatched} 首 · 播放时仍 100% 直放本机原文件`,
                tone: 'accent',
              },
              {
                type: 'button-row',
                buttons: [
                  {
                    id: 'stop_enrich',
                    label: stopEnrichRequested ? '正在停止…' : '停止并保留已补全',
                    action: 'stop_enrich',
                    variant: 'danger',
                    disabled: stopEnrichRequested,
                    allowWhileBusy: true,
                  },
                ],
              },
            ],
          });
        }

        if (tracks.length > 0) {
          const filterBlocks = [];
          if (folders.length > 0) {
            filterBlocks.push({
              type: 'badge-list',
              title: '按目录筛选',
              items: [
                {
                  label: `全部 (${tracks.length})`,
                  active: selectedFolder === 'ALL',
                  action: 'select_folder',
                  payload: { folder: 'ALL' },
                },
                ...folders.slice(0, 12).map((f) => ({
                  label: `${f.name} (${f.count})`,
                  active: selectedFolder === f.name,
                  action: 'select_folder',
                  payload: { folder: f.name },
                })),
              ],
            });
          }

          filterBlocks.push(
            {
              type: 'text-input',
              id: 'local_search',
              label: '快速筛选本地曲目',
              placeholder: '输入歌名、歌手、专辑或文件名筛选…',
              value: searchKeyword,
              submitLabel: '筛选',
              action: 'set_search',
              clearable: true,
            },
            {
              type: 'button-row',
              buttons: [
                {
                  id: 'play_all_filtered',
                  label: `播放当前筛选全部 (${filtered.length})`,
                  action: 'play_all_filtered',
                  variant: 'primary',
                  disabled: filtered.length === 0,
                },
              ],
            },
          );

          const visibleTracks = filtered.slice(0, visibleLimit);
          filterBlocks.push({
            type: 'track-list',
            title:
              filtered.length > visibleTracks.length
                ? `显示前 ${visibleTracks.length} / ${filtered.length} 首（轻点单曲 0ms 离线直播）`
                : `共 ${filtered.length} 首（轻点单曲 0ms 离线直播）`,
            emptyText: '当前筛选条件下暂无本地曲目',
            items: visibleTracks.map((t) => {
              const en = enrichMap[t.id];
              const song = buildLocalPlayableSong(t, en);
              return {
                id: t.id,
                title: song.title,
                artist: song.artist,
                album: song.album,
                coverUrl: song.coverUrl || undefined,
                badge: en && en.hash ? `${t.format || 'LOCAL'} · 词图` : t.format || 'LOCAL',
                durationText: formatDuration(song.duration),
                active: Boolean(currentId && currentId === song.id),
                action: 'play_track',
                payload: { id: t.id },
              };
            }),
          });

          if (filtered.length > visibleTracks.length) {
            filterBlocks.push({
              type: 'button-row',
              buttons: [
                {
                  id: 'load_more',
                  label: `加载更多（剩余 ${filtered.length - visibleTracks.length} 首）`,
                  action: 'load_more',
                  variant: 'secondary',
                },
              ],
            });
          }

          sections.push({
            title: '本地曲库',
            blocks: filterBlocks,
          });
        }

        sections.push({
          title: '扫描偏好与数据管理',
          blocks: [
            {
              type: 'toggle',
              id: 'filter_short',
              label: '过滤 15 秒以下短音频',
              sub: '自动排除系统提示音、通话录音与微信短语音，保持曲库整洁',
              value: Boolean(prefs.filterShort),
              action: 'toggle_filter_short',
            },
            {
              type: 'collapsible',
              id: 'advanced_local',
              title: '高级选项',
              summary: totalEnriched > 0 ? `缓存 ${totalEnriched} 首` : '展开',
              defaultOpen: false,
              blocks: [
                {
                  type: 'notice',
                  text: '本插件仅使用 Android 只读 MediaStore 权限，不会修改、重命名或删除你的任何本地音频文件；词图匹配结果保存在插件隔离沙盒内。',
                },
                {
                  type: 'button-row',
                  buttons: [
                    {
                      id: 're_enrich_all',
                      label: '重新识曲全部',
                      action: 're_enrich_all',
                      variant: 'secondary',
                      disabled: enriching || !tracks.length,
                    },
                    {
                      id: 'clear_enrich',
                      label: '清除词图缓存',
                      action: 'clear_enrich',
                      variant: 'danger',
                      disabled: enriching || totalEnriched === 0,
                    },
                  ],
                },
              ],
            },
          ],
        });

        return {
          subtitle: '只读 MediaStore 本地扫描 · 0ms 离线直放 · 联网补全高清封面与逐字歌词',
          sections,
        };
      },

      async onAction(action, payload) {
        if (action === 'scan_local') {
          await performScan(true);
          return;
        }
        if (action === 'enrich_missing') {
          void enrichFilteredTracks(false);
          return;
        }
        if (action === 're_enrich_all') {
          void enrichFilteredTracks(true);
          return;
        }
        if (action === 'stop_enrich') {
          stopEnrichRequested = true;
          ctx.ui.toast('正在停止并保存已补全结果…');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'select_folder') {
          selectedFolder = String((payload && payload.folder) || 'ALL');
          visibleLimit = TRACK_LIST_PAGE_SIZE;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'set_search') {
          searchKeyword = String((payload && payload.value) || '').trim();
          visibleLimit = TRACK_LIST_PAGE_SIZE;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'load_more') {
          visibleLimit += TRACK_LIST_PAGE_SIZE;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'play_track') {
          const id = String((payload && payload.id) || '');
          const filtered = getFilteredTracks();
          const startIdx = filtered.findIndex((t) => t.id === id);
          if (startIdx < 0) return;
          const queue = filtered.map((t) => buildLocalPlayableSong(t, enrichMap[t.id]));
          await ctx.player.playTracks(queue, startIdx);
          ctx.ui.haptic('success');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'play_all_filtered') {
          const filtered = getFilteredTracks();
          if (!filtered.length) return;
          const queue = filtered.map((t) => buildLocalPlayableSong(t, enrichMap[t.id]));
          await ctx.player.playTracks(queue, 0);
          ctx.ui.haptic('success');
          ctx.ui.toast(`已开始离线播放 ${queue.length} 首本机音乐`);
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'toggle_filter_short') {
          prefs = { ...prefs, filterShort: Boolean(payload && payload.value) };
          await ctx.storage.set(STORAGE_PREFS_KEY, prefs);
          ctx.ui.toast(prefs.filterShort ? '已开启：过滤 15 秒以下短音频' : '已关闭短音频过滤，重新扫描生效');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'clear_enrich') {
          enrichMap = {};
          await ctx.storage.remove(STORAGE_ENRICH_MAP_KEY);
          statusMessage = '已清除本地词图补全缓存';
          ctx.ui.toast(statusMessage);
          ctx.ui.refreshPanel();
        }
      },
    });
  },
  teardown() {
    // Cleanup handled via enrichSeq invalidation
  },
});

pluginDefinition._helpers = {
  cleanLocalFileName,
  formatDuration,
  scoreCatalogMatch,
  pickBestCatalogMatch,
  buildLocalPlayableSong,
};

module.exports = pluginDefinition;
