(() => {
  'use strict';

  const SECTIONS = window.PT_ORTHO_SECTIONS || [];
  const SEC_MAP = Object.fromEntries(SECTIONS.map(s => [s.id, s]));
  const ALL_CARDS = SECTIONS.flatMap(s => (s.cards || []).map(c => ({ ...c, secId: s.id })));

  const STORAGE_KEY = 'pt_ortho_practical_v1';
  const STORAGE_DIRTY_KEY = 'pt_ortho_practical_dirty_v1';
  const STORAGE_LAST_SYNC_KEY = 'pt_ortho_practical_last_sync_v1';
  const CLOUD_APP_NAME = 'pt_ortho_practical';
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;
  const TOMBSTONE_TTL_MS = 30 * DAY;

  // ==================== STATE ====================
  let state = defaultState();
  let sidebarFilter = 'all';
  let sidebarQuery = '';
  let currentCard = null;
  let answerRevealed = false;
  let sessionCount = 0;
  let summaryBlurMode = false;
  let masteredHideAnswers = false;
  let openVideoDrawers = {}; // secId -> boolean (collapsed by default!)
  let activeInlineEmbeds = {}; // `${secId}:${idx}` -> boolean (zero auto-loaded iframes!)

  // Highlighter ephemeral UI state
  let hlActive = false;
  let hlColor = 'yellow';
  let hlEraser = false;
  let hlDrag = null;

  // PDF viewer ephemeral state
  let pdfDoc = null;
  let pdfLoadSeq = 0;
  let pdfLoadedSecId = null;
  let pdfZoomMode = 'fit';
  let pdfManualScale = 1.15;
  let pdfBaseWidth = 960;
  let pdfObserver = null;
  let pdfRendering = new Set();
  let pdfRendered = new Set();
  let pdfScrollRaf = null;
  let pdfRestoringScroll = false;
  let pendingJumpSlide = null;

  // Fortified Cloud Sync state
  let syncStatus = 'off';
  let syncInFlight = false;
  let syncPendingOpts = null;
  let syncRetryTimer = null;
  let syncRetryAttempt = 0;
  let cloudSaveTimer = null;
  let lastCloudPullAt = 0;
  let lastCloudSyncAt = 0;
  let lastCloudError = '';
  let syncDirty = false;
  let isWritingLocalStorage = false;

  try {
    syncDirty = localStorage.getItem(STORAGE_DIRTY_KEY) === '1';
    lastCloudSyncAt = Number(localStorage.getItem(STORAGE_LAST_SYNC_KEY) || 0) || 0;
  } catch (_) {}

  function defaultState() {
    return {
      version: 1,
      updatedAt: 0,
      theme: 'light',
      activeSecId: SECTIONS[0] ? SECTIONS[0].id : null,
      activeTab: 'hub',
      prevNonAnkiTab: 'summary',
      ankiScope: 'section', // 'section' | 'all' | 'survey' | 'palpation' | 'test' | 'mobilization'
      ankiMode: 'due',      // 'due' | 'spinner' | 'mastered' | 'bank'
      sections: {},
      cards: {},
      pdfHighlights: {},
      deletedHighlights: {},
      summaryHighlights: {},
      summaryHighlightsMeta: {},
      timer: {
        mode: 'down',
        presetMin: 25,
        running: false,
        remainingMs: 25 * 60 * 1000,
        elapsedMs: 0,
        startedAt: 0,
        endsAt: 0,
        lockedSecId: null,
        done: false,
        warnOnSwitch: false,
        daily: {}
      }
    };
  }

  function ensureHighlightsState() {
    if (!state.pdfHighlights || typeof state.pdfHighlights !== 'object') state.pdfHighlights = {};
    if (!state.deletedHighlights || typeof state.deletedHighlights !== 'object') state.deletedHighlights = {};
    if (!state.summaryHighlights || typeof state.summaryHighlights !== 'object') state.summaryHighlights = {};
    if (!state.summaryHighlightsMeta || typeof state.summaryHighlightsMeta !== 'object') state.summaryHighlightsMeta = {};
  }

  function getSecState(id) {
    if (!state.sections[id]) {
      state.sections[id] = { mastery: 'none', masteryTs: 0, readPct: 0, maxPct: 0, lastPage: 1, scrollTop: 0, readTs: 0, studySec: 0 };
    }
    if (typeof state.sections[id].studySec !== 'number') state.sections[id].studySec = 0;
    return state.sections[id];
  }

  function getCardState(id) {
    return state.cards[id] || { reps: 0, ease: 2.3, intervalMs: 0, dueAt: 0, lastRating: null, reviews: 0, ts: 0 };
  }

  // ==================== FORTIFIED SMART-MERGE CLOUD SYNC ====================
  function setSyncDirty(val) {
    syncDirty = Boolean(val);
    try {
      if (syncDirty) localStorage.setItem(STORAGE_DIRTY_KEY, '1');
      else localStorage.removeItem(STORAGE_DIRTY_KEY);
    } catch (_) {}
  }

  function recordLastSyncAt(ts = Date.now()) {
    lastCloudSyncAt = ts;
    try { localStorage.setItem(STORAGE_LAST_SYNC_KEY, String(ts)); } catch (_) {}
  }

  function writeStateLocal() {
    isWritingLocalStorage = true;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (_) {}
    isWritingLocalStorage = false;
  }

  function normalizeState(raw) {
    const base = defaultState();
    const src = (raw && typeof raw === 'object') ? raw : {};
    const out = {
      ...base,
      ...src,
      sections: (src.sections && typeof src.sections === 'object') ? { ...src.sections } : {},
      cards: (src.cards && typeof src.cards === 'object') ? { ...src.cards } : {},
      pdfHighlights: (src.pdfHighlights && typeof src.pdfHighlights === 'object') ? { ...src.pdfHighlights } : {},
      deletedHighlights: (src.deletedHighlights && typeof src.deletedHighlights === 'object') ? { ...src.deletedHighlights } : {},
      summaryHighlights: (src.summaryHighlights && typeof src.summaryHighlights === 'object') ? { ...src.summaryHighlights } : {},
      summaryHighlightsMeta: (src.summaryHighlightsMeta && typeof src.summaryHighlightsMeta === 'object') ? { ...src.summaryHighlightsMeta } : {},
      timer: {
        ...base.timer,
        ...((src.timer && typeof src.timer === 'object') ? src.timer : {}),
        daily: (src.timer && src.timer.daily && typeof src.timer.daily === 'object') ? { ...src.timer.daily } : {}
      }
    };
    if (!['hub', 'overview', 'reader', 'summary', 'anki'].includes(out.activeTab)) out.activeTab = 'hub';
    if (!['section', 'all', 'survey', 'palpation', 'test', 'mobilization'].includes(out.ankiScope)) out.ankiScope = 'section';
    if (!['due', 'spinner', 'mastered', 'bank'].includes(out.ankiMode)) out.ankiMode = 'due';
    if (!out.activeSecId || !SEC_MAP[out.activeSecId]) out.activeSecId = SECTIONS[0] ? SECTIONS[0].id : null;
    if (out.timer.running && out.timer.mode === 'down' && out.timer.endsAt && Date.now() >= out.timer.endsAt) {
      out.timer.running = false;
      out.timer.done = false;
      out.timer.remainingMs = (out.timer.presetMin || 25) * 60 * 1000;
      out.timer.startedAt = 0;
      out.timer.endsAt = 0;
      out.timer.lastResumeAt = 0;
    }
    return out;
  }

  function hasMeaningfulProgress(st) {
    if (!st || typeof st !== 'object') return false;
    if (st.cards && Object.keys(st.cards).length > 0) return true;
    if (st.pdfHighlights && Object.values(st.pdfHighlights).some(p => p && Object.values(p).some(a => Array.isArray(a) && a.length > 0))) return true;
    if (st.summaryHighlights && Object.values(st.summaryHighlights).some(m => m && Object.keys(m).length > 0)) return true;
    if (st.sections && Object.values(st.sections).some(s => s && ((s.mastery && s.mastery !== 'none') || (s.readPct || 0) > 0 || (s.studySec || 0) > 0))) return true;
    if (st.timer && st.timer.daily && Object.values(st.timer.daily).some(sec => (sec || 0) > 0)) return true;
    return false;
  }

  function countHighlightsSummary(st) {
    let pdfCount = 0;
    let sumCount = 0;
    if (st && st.pdfHighlights) {
      for (const pages of Object.values(st.pdfHighlights)) {
        if (!pages || typeof pages !== 'object') continue;
        for (const arr of Object.values(pages)) {
          if (Array.isArray(arr)) pdfCount += arr.length;
        }
      }
    }
    if (st && st.summaryHighlights) {
      for (const m of Object.values(st.summaryHighlights)) {
        if (m && typeof m === 'object') sumCount += Object.keys(m).length;
      }
    }
    return { pdfCount, sumCount, total: pdfCount + sumCount };
  }

  function mergeStates(localRaw, remoteRaw, opts = {}) {
    const loc = normalizeState(localRaw);
    const rem = normalizeState(remoteRaw);
    const now = Date.now();
    const locTs = Number(loc.updatedAt || 0);
    const remTs = Number(rem.updatedAt || 0);
    const merged = normalizeState(loc);

    if (opts.adoptRemoteUi) {
      merged.theme = rem.theme;
      if (rem.activeSecId && SEC_MAP[rem.activeSecId]) merged.activeSecId = rem.activeSecId;
    }

    // 1. Cards
    const allCardIds = new Set([...Object.keys(loc.cards), ...Object.keys(rem.cards)]);
    const mergedCards = {};
    for (const id of allCardIds) {
      const lc = loc.cards[id];
      const rc = rem.cards[id];
      if (!lc) { mergedCards[id] = { ...rc }; continue; }
      if (!rc) { mergedCards[id] = { ...lc }; continue; }
      const lts = Number(lc.ts || 0);
      const rts = Number(rc.ts || 0);
      if (lts > 0 && rts > 0) mergedCards[id] = lts >= rts ? { ...lc } : { ...rc };
      else if ((rc.reviews || 0) !== (lc.reviews || 0)) mergedCards[id] = (rc.reviews || 0) > (lc.reviews || 0) ? { ...rc } : { ...lc };
      else mergedCards[id] = Number(rc.dueAt || 0) > Number(lc.dueAt || 0) ? { ...rc } : { ...lc };
    }
    merged.cards = mergedCards;

    // 2. Sections
    const allSecIds = new Set([...Object.keys(loc.sections), ...Object.keys(rem.sections)]);
    const mergedSecs = {};
    for (const id of allSecIds) {
      const ls = loc.sections[id];
      const rs = rem.sections[id];
      if (!ls) { mergedSecs[id] = { ...rs }; continue; }
      if (!rs) { mergedSecs[id] = { ...ls }; continue; }
      const lMts = Number(ls.masteryTs || 0);
      const rMts = Number(rs.masteryTs || 0);
      let mastery = ls.mastery || 'none';
      let masteryTs = lMts;
      if (rMts > lMts) { mastery = rs.mastery || 'none'; masteryTs = rMts; }
      else if (rMts === lMts && mastery === 'none' && rs.mastery && rs.mastery !== 'none') mastery = rs.mastery;

      const lRts = Number(ls.readTs || 0);
      const rRts = Number(rs.readTs || 0);
      const useRemoteRead = rRts > lRts || (rRts === lRts && (rs.readPct || 0) > (ls.readPct || 0));
      mergedSecs[id] = {
        mastery,
        masteryTs,
        readPct: useRemoteRead ? (rs.readPct || 0) : (ls.readPct || 0),
        maxPct: Math.max(Number(ls.maxPct || 0), Number(rs.maxPct || 0), Number(ls.readPct || 0), Number(rs.readPct || 0)),
        lastPage: useRemoteRead ? (rs.lastPage || 1) : (ls.lastPage || 1),
        scrollTop: useRemoteRead ? (rs.scrollTop || 0) : (ls.scrollTop || 0),
        readTs: Math.max(lRts, rRts),
        studySec: Math.max(Number(ls.studySec || 0), Number(rs.studySec || 0))
      };
    }
    merged.sections = mergedSecs;

    // 3. PDF Highlights + Tombstones
    const mergedDeleted = {};
    for (const srcDel of [loc.deletedHighlights, rem.deletedHighlights]) {
      for (const [id, ts] of Object.entries(srcDel || {})) {
        const numTs = Number(ts || 0);
        if (numTs > 0 && now - numTs <= TOMBSTONE_TTL_MS) {
          mergedDeleted[id] = Math.max(mergedDeleted[id] || 0, numTs);
        }
      }
    }
    merged.deletedHighlights = mergedDeleted;

    const allPdfSecIds = new Set([...Object.keys(loc.pdfHighlights), ...Object.keys(rem.pdfHighlights)]);
    const mergedPdfHl = {};
    for (const secId of allPdfSecIds) {
      const lPages = loc.pdfHighlights[secId] || {};
      const rPages = rem.pdfHighlights[secId] || {};
      const allPages = new Set([...Object.keys(lPages), ...Object.keys(rPages)]);
      const pageMap = {};
      for (const pNum of allPages) {
        const byId = new Map();
        const combined = [
          ...(Array.isArray(rPages[pNum]) ? rPages[pNum] : []),
          ...(Array.isArray(lPages[pNum]) ? lPages[pNum] : [])
        ];
        for (const h of combined) {
          if (!h || !h.id || mergedDeleted[h.id]) continue;
          if (!byId.has(h.id)) byId.set(h.id, { ...h });
        }
        const arr = Array.from(byId.values()).sort((a, b) => (a.ts || 0) - (b.ts || 0));
        if (arr.length) pageMap[pNum] = arr;
      }
      if (Object.keys(pageMap).length) mergedPdfHl[secId] = pageMap;
    }
    merged.pdfHighlights = mergedPdfHl;

    // 4. Summary Highlights + Meta
    const allSumSecIds = new Set([
      ...Object.keys(loc.summaryHighlights),
      ...Object.keys(rem.summaryHighlights),
      ...Object.keys(loc.summaryHighlightsMeta),
      ...Object.keys(rem.summaryHighlightsMeta)
    ]);
    const mergedSumHl = {};
    const mergedSumMeta = {};
    for (const secId of allSumSecIds) {
      const lh = loc.summaryHighlights[secId] || {};
      const rh = rem.summaryHighlights[secId] || {};
      const lm = loc.summaryHighlightsMeta[secId] || {};
      const rm = rem.summaryHighlightsMeta[secId] || {};
      const allKeys = new Set([...Object.keys(lh), ...Object.keys(rh), ...Object.keys(lm), ...Object.keys(rm)]);
      const outH = {};
      const outM = {};
      for (const k of allKeys) {
        const lts = Number(lm[k] || 0);
        const rts = Number(rm[k] || 0);
        let chosenColor = '';
        if (lts > 0 || rts > 0) {
          chosenColor = lts >= rts ? (lh[k] || '') : (rh[k] || '');
          outM[k] = Math.max(lts, rts);
        } else {
          chosenColor = lh[k] || rh[k] || '';
        }
        if (chosenColor) outH[k] = chosenColor;
      }
      if (Object.keys(outH).length) mergedSumHl[secId] = outH;
      if (Object.keys(outM).length) mergedSumMeta[secId] = outM;
    }
    merged.summaryHighlights = mergedSumHl;
    merged.summaryHighlightsMeta = mergedSumMeta;

    // 5. Timer daily logs
    const allDays = new Set([...Object.keys(loc.timer.daily || {}), ...Object.keys(rem.timer.daily || {})]);
    const mergedDaily = {};
    for (const d of allDays) {
      const sec = Math.max(Number(loc.timer.daily[d] || 0), Number(rem.timer.daily[d] || 0));
      if (sec > 0) mergedDaily[d] = sec;
    }
    merged.timer = { ...loc.timer, daily: mergedDaily };
    merged.updatedAt = Math.max(locTs, remTs);
    return merged;
  }

  function getProgressFingerprint(st) {
    try {
      return JSON.stringify({
        c: st.cards || {},
        s: st.sections || {},
        ph: st.pdfHighlights || {},
        dh: st.deletedHighlights || {},
        sh: st.summaryHighlights || {},
        td: (st.timer && st.timer.daily) || {}
      });
    } catch (_) {
      return String(st.updatedAt || 0);
    }
  }

  function formatRelativeSyncTime(ts) {
    if (!ts) return 'Never synced';
    const diff = Math.max(0, Date.now() - ts);
    if (diff < 15000) return 'Just now';
    if (diff < 60000) return `${Math.floor(diff / 1000)}s ago`;
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    if (diff < DAY) return `${Math.floor(diff / 3600000)}h ago`;
    return new Date(ts).toLocaleDateString();
  }

  function updateSyncUI() {
    const key = window.PTCloudSync && window.PTCloudSync.getSyncKey();
    const effectiveStatus = !key
      ? 'off'
      : (typeof navigator !== 'undefined' && navigator.onLine === false)
        ? 'offline'
        : syncStatus === 'off'
          ? (syncDirty ? 'pending' : 'synced')
          : syncStatus;

    const statusMeta = {
      off:     { short: 'Cloud Sync · Off',     pill: 'Disconnected (Local Only)' },
      synced:  { short: 'Cloud Sync · On',      pill: 'Synced ✓' },
      pending: { short: 'Cloud Sync · Pending', pill: 'Saving pending changes…' },
      syncing: { short: 'Cloud Sync · Syncing', pill: 'Syncing & merging…' },
      offline: { short: 'Cloud Sync · Offline', pill: 'Offline (queued locally)' },
      error:   { short: 'Cloud Sync · Retry',   pill: 'Sync error — retrying' }
    }[effectiveStatus] || { short: 'Cloud Sync · Off', pill: 'Off' };

    const sbBtn = document.getElementById('btnSidebarSync');
    const sbDot = document.getElementById('sidebarSyncDot');
    const sbLabel = document.getElementById('sidebarSyncLabel');
    if (sbDot) sbDot.className = `sync-dot ${effectiveStatus}`;
    if (sbLabel) sbLabel.textContent = statusMeta.short;
    if (sbBtn) {
      sbBtn.title = key
        ? `Practical Cloud Sync (${key}) — ${statusMeta.pill}${lastCloudSyncAt ? ' · Last: ' + formatRelativeSyncTime(lastCloudSyncAt) : ''}`
        : 'Uses the same Cloud Sync Code as PT Ortho Oral Hub';
    }

    const modal = document.getElementById('syncModal');
    if (modal && !modal.classList.contains('hidden')) {
      const mDot = document.getElementById('syncModalDot');
      const mTxt = document.getElementById('syncModalStateText');
      const mTime = document.getElementById('syncModalLastTime');
      const mStats = document.getElementById('syncModalStats');
      const mErr = document.getElementById('syncModalError');
      const btnNow = document.getElementById('btnSyncNow');
      const btnDisc = document.getElementById('btnSyncDisconnect');

      if (mDot) mDot.className = `sync-dot ${effectiveStatus}`;
      if (mTxt) mTxt.textContent = key ? `${statusMeta.pill} (${key})` : statusMeta.pill;
      if (mTime) mTime.textContent = key ? `Last synced: ${formatRelativeSyncTime(lastCloudSyncAt)}` : 'Not connected';
      if (mStats) {
        const cardCnt = Object.keys(state.cards || {}).length;
        const hlCnt = countHighlightsSummary(state).total;
        const totalMin = Math.floor(Object.values((state.timer && state.timer.daily) || {}).reduce((s, v) => s + (v || 0), 0) / 60);
        mStats.textContent = `Practical data: ${cardCnt} cards reviewed · ${hlCnt} highlights · ${totalMin}m logged${syncDirty && key ? ' · Unsynced changes queued' : ''}`;
      }
      if (mErr) {
        if (lastCloudError && key) {
          mErr.textContent = lastCloudError;
          mErr.classList.remove('hidden');
        } else {
          mErr.textContent = '';
          mErr.classList.add('hidden');
        }
      }
      if (btnNow) {
        btnNow.disabled = !key || syncInFlight;
        btnNow.textContent = syncInFlight ? 'Syncing…' : '↻ Sync Now';
      }
      if (btnDisc) btnDisc.classList.toggle('hidden', !key);
    }
  }

  function openSyncModal() {
    const modal = document.getElementById('syncModal');
    if (!modal) return;
    const inp = document.getElementById('syncCodeInput');
    const curKey = window.PTCloudSync ? window.PTCloudSync.getSyncKey() : '';
    if (inp) inp.value = curKey || '';
    modal.classList.remove('hidden');
    updateSyncUI();
    if (inp) setTimeout(() => inp.focus(), 30);
  }

  function closeSyncModal() {
    const modal = document.getElementById('syncModal');
    if (modal) modal.classList.add('hidden');
  }

  function loadLocal() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') state = normalizeState(parsed);
      }
    } catch (e) {
      console.warn('localStorage read error', e);
    }
  }

  function scheduleSyncRetry() {
    clearTimeout(syncRetryTimer);
    if (!window.PTCloudSync || !window.PTCloudSync.getSyncKey()) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const backoff = [3000, 8000, 20000, 45000, 60000];
    const delay = backoff[Math.min(syncRetryAttempt, backoff.length - 1)];
    syncRetryAttempt += 1;
    syncRetryTimer = setTimeout(() => {
      requestCloudSync({ reason: 'retry', pullFirst: true });
    }, delay);
  }

  async function requestCloudSync(opts = {}) {
    if (!window.PTCloudSync) return { ok: false, reason: 'no_client' };
    const key = window.PTCloudSync.getSyncKey();
    if (!key) {
      syncStatus = 'off';
      lastCloudError = '';
      updateSyncUI();
      return { ok: false, reason: 'no_key' };
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      syncStatus = 'offline';
      lastCloudError = 'You are offline — changes are safely stored locally and will sync automatically when online.';
      updateSyncUI();
      return { ok: false, reason: 'offline' };
    }
    if (syncInFlight) {
      syncPendingOpts = {
        reason: opts.reason || 'queued',
        pullFirst: Boolean((syncPendingOpts && syncPendingOpts.pullFirst) || opts.pullFirst),
        adoptRemoteUi: Boolean((syncPendingOpts && syncPendingOpts.adoptRemoteUi) || opts.adoptRemoteUi)
      };
      return { ok: true, queued: true };
    }

    syncInFlight = true;
    clearTimeout(syncRetryTimer);
    syncStatus = 'syncing';
    updateSyncUI();

    try {
      const now = Date.now();
      const shouldPull = Boolean(opts.pullFirst || opts.forcePull || lastCloudPullAt === 0 || (now - lastCloudPullAt) > 25000);
      let remoteData = null;
      let remoteFp = '';

      if (shouldPull) {
        const pullRes = await window.PTCloudSync.pull(CLOUD_APP_NAME, key);
        if (!pullRes.ok) {
          syncStatus = pullRes.reason === 'offline' ? 'offline' : 'error';
          lastCloudError = window.PTCloudSync.formatError(pullRes);
          updateSyncUI();
          scheduleSyncRetry();
          return pullRes;
        }
        lastCloudPullAt = Date.now();
        remoteData = (pullRes.row && pullRes.row.data && typeof pullRes.row.data === 'object') ? pullRes.row.data : null;

        if (remoteData) {
          const normRemote = normalizeState(remoteData);
          remoteFp = getProgressFingerprint(normRemote);
          const beforeFp = getProgressFingerprint(state);
          const localHasData = hasMeaningfulProgress(state);
          const adoptUi = Boolean(opts.adoptRemoteUi || !localHasData);
          const merged = mergeStates(state, normRemote, { adoptRemoteUi: adoptUi });
          const afterFp = getProgressFingerprint(merged);
          const remoteChangedLocal = afterFp !== beforeFp || (adoptUi && merged.theme !== state.theme);
          state = merged;
          if (remoteChangedLocal) {
            writeStateLocal();
            applyTheme();
            renderAll();
          }
        }
      }

      const localFp = getProgressFingerprint(state);
      const localHasData = hasMeaningfulProgress(state);
      const remoteHasData = Boolean(remoteData && hasMeaningfulProgress(remoteData));
      const mustPush = (syncDirty || (shouldPull && localHasData && (!remoteData || localFp !== remoteFp)))
        && !(remoteHasData && !localHasData);

      if (mustPush) {
        const pushTs = Math.max(Date.now(), Number(state.updatedAt || 0));
        state.updatedAt = pushTs;
        writeStateLocal();
        const pushRes = await window.PTCloudSync.push(CLOUD_APP_NAME, state, pushTs, key);
        if (!pushRes.ok) {
          setSyncDirty(true);
          syncStatus = pushRes.reason === 'offline' ? 'offline' : 'error';
          lastCloudError = window.PTCloudSync.formatError(pushRes);
          updateSyncUI();
          scheduleSyncRetry();
          return pushRes;
        }
        setSyncDirty(false);
      } else if (!localHasData && remoteHasData) {
        setSyncDirty(false);
      }

      syncRetryAttempt = 0;
      lastCloudError = '';
      syncStatus = 'synced';
      recordLastSyncAt(Date.now());
      updateSyncUI();
      return { ok: true };
    } finally {
      syncInFlight = false;
      updateSyncUI();
      if (syncPendingOpts) {
        const nextOpts = syncPendingOpts;
        syncPendingOpts = null;
        requestCloudSync(nextOpts);
      }
    }
  }

  function flushCloudSyncKeepalive() {
    if (!syncDirty || !window.PTCloudSync) return;
    const key = window.PTCloudSync.getSyncKey();
    if (!key || lastCloudPullAt === 0 || !hasMeaningfulProgress(state)) return;
    clearTimeout(cloudSaveTimer);
    window.PTCloudSync.push(CLOUD_APP_NAME, state, state.updatedAt || Date.now(), key, { keepalive: true, noRetry: true });
  }

  function scheduleSave() {
    state.updatedAt = Date.now();
    writeStateLocal();
    const hasCloud = Boolean(window.PTCloudSync && window.PTCloudSync.getSyncKey());
    if (hasCloud) {
      setSyncDirty(true);
      if (syncStatus !== 'syncing') syncStatus = (typeof navigator !== 'undefined' && navigator.onLine === false) ? 'offline' : 'pending';
      updateSyncUI();
      clearTimeout(cloudSaveTimer);
      cloudSaveTimer = setTimeout(() => {
        requestCloudSync({ reason: 'autosave', pullFirst: false });
      }, 900);
    }
  }

  function exportBackup() {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `pt-ortho-practical-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function importBackup(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        if (!parsed || typeof parsed !== 'object') throw new Error('Invalid JSON');
        state = normalizeState(parsed);
        state.updatedAt = Date.now();
        writeStateLocal();
        setSyncDirty(true);
        applyTheme();
        renderAll();
        requestCloudSync({ reason: 'import', pullFirst: false });
        alert('Practical progress restored successfully!');
      } catch (err) {
        alert('Could not import backup: ' + err.message);
      }
    };
    reader.readAsText(file);
  }

  // ==================== SPACED REPETITION ENGINE ====================
  function computeNextSchedule(cs, rating) {
    let { reps, ease, intervalMs } = cs;
    const prevDays = intervalMs / DAY;
    if (rating === 1) {
      reps = 0;
      ease = Math.max(1.5, ease - 0.2);
      intervalMs = 5 * 60 * 1000;
    } else if (rating === 2) {
      reps = Math.max(1, reps);
      ease = Math.max(1.6, ease - 0.1);
      intervalMs = 12 * HOUR;
    } else if (rating === 3) {
      if (reps === 0) intervalMs = 1 * DAY;
      else if (reps === 1) intervalMs = 2 * DAY;
      else intervalMs = Math.min(7, Math.round(Math.max(2, prevDays * ease))) * DAY;
      reps += 1;
    } else if (rating === 4) {
      ease = Math.min(2.8, ease + 0.12);
      if (reps === 0) intervalMs = 3 * DAY;
      else intervalMs = Math.min(10, Math.round(Math.max(3, prevDays * ease * 1.3))) * DAY;
      reps += 1;
    }
    return { reps, ease, intervalMs };
  }

  function formatInterval(ms) {
    if (ms < HOUR) return Math.round(ms / 60000) + 'm';
    if (ms < DAY) return Math.round(ms / HOUR) + 'h';
    return Math.round(ms / DAY) + 'd';
  }

  function isCardDue(cardId, now = Date.now()) {
    const cs = state.cards[cardId];
    return !cs || cs.dueAt <= now;
  }

  function isCardOverdue(cardId, now = Date.now()) {
    const cs = state.cards[cardId];
    return Boolean(cs && cs.dueAt <= now);
  }

  function isCardMastered(cardId) {
    const cs = state.cards[cardId];
    return Boolean(cs && (cs.lastRating === 3 || cs.lastRating === 4) && cs.intervalMs >= DAY);
  }

  function countSectionDue(secId) {
    const sec = SEC_MAP[secId];
    if (!sec) return 0;
    const now = Date.now();
    return (sec.cards || []).filter(c => isCardDue(c.id, now)).length;
  }

  function computeWeightedReadiness() {
    let totalW = 0, earnedW = 0;
    for (const c of ALL_CARDS) {
      const sec = SEC_MAP[c.secId];
      const w = Math.max(1, (sec.surveyHits || 5)) * Math.max(1, (c.surveyHits || 0) + (c.weight || 1));
      totalW += w;
      const cs = state.cards[c.id];
      if (cs) {
        if (isCardMastered(c.id)) earnedW += w;
        else if (cs.lastRating === 2) earnedW += w * 0.45;
        else if (cs.lastRating === 1) earnedW += w * 0.15;
      }
    }
    return totalW ? Math.round((earnedW / totalW) * 1000) / 10 : 0;
  }

  // ==================== NAVIGATION & THEME ====================
  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme || 'light');
  }

  function toggleTheme() {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    applyTheme();
    scheduleSave();
  }

  function switchTab(tab) {
    if (!['hub', 'overview', 'reader', 'summary', 'anki'].includes(tab)) tab = 'hub';
    if (tab !== 'anki') state.prevNonAnkiTab = tab;
    state.activeTab = tab;
    scheduleSave();

    document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    ['hub', 'overview', 'reader', 'summary', 'anki'].forEach(t => {
      const el = document.getElementById('view' + t.charAt(0).toUpperCase() + t.slice(1));
      if (el) el.classList.toggle('hidden', t !== tab);
    });

    updateTopbar();
    if (tab === 'hub') renderHub();
    else if (tab === 'overview') renderPrimer();
    else if (tab === 'reader') ensurePdfLoaded(false);
    else if (tab === 'summary') renderSummary();
    else if (tab === 'anki') renderAnki();
  }

  function selectSection(secId, targetTab = null) {
    if (!SEC_MAP[secId]) return;
    const t = ensureTimerState();
    if (t.running && t.warnOnSwitch && t.lockedSecId && t.lockedSecId !== secId) {
      const locked = SEC_MAP[t.lockedSecId];
      const ok = window.confirm(
        `Focus timer is running on ${locked ? locked.num + ' (' + locked.shortTitle + ')' : 'another section'}.\n\nSwitch sections anyway?`
      );
      if (!ok) return;
      flushTimerLog();
      t.lockedSecId = secId;
      scheduleSave();
    }
    state.activeSecId = secId;
    if (state.activeTab === 'anki' && state.ankiScope === 'section') {
      currentCard = null;
      answerRevealed = false;
    }
    const nextTab = targetTab || (state.activeTab === 'hub' ? 'summary' : state.activeTab);
    scheduleSave();
    renderSidebar();
    switchTab(nextTab);
    updateTimerUI();
  }

  function toggleQuickAnki() {
    if (state.activeTab === 'anki') {
      switchTab(state.prevNonAnkiTab || 'summary');
    } else {
      state.ankiScope = 'section';
      currentCard = null;
      answerRevealed = false;
      switchTab('anki');
    }
  }

  function cycleMastery(secId, ev) {
    if (ev) ev.stopPropagation();
    const ss = getSecState(secId);
    const order = ['none', 'red', 'yellow', 'green'];
    ss.mastery = order[(order.indexOf(ss.mastery) + 1) % order.length];
    ss.masteryTs = Date.now();
    scheduleSave();
    renderSidebar();
    updateTopbar();
    if (state.activeTab === 'hub') renderHub();
    if (state.activeTab === 'overview') renderPrimer();
    if (state.activeTab === 'summary') renderSummary();
    if (state.activeTab === 'reader') renderReaderMasteryPills();
  }

  function setMastery(secId, level) {
    const ss = getSecState(secId);
    ss.mastery = ss.mastery === level ? 'none' : level;
    ss.masteryTs = Date.now();
    scheduleSave();
    renderSidebar();
    if (state.activeTab === 'hub') renderHub();
    if (state.activeTab === 'overview') renderPrimer();
    if (state.activeTab === 'summary') renderSummary();
    if (state.activeTab === 'reader') renderReaderMasteryPills();
  }

  // ==================== SIDEBAR & TOPBAR ====================
  function renderSidebar() {
    const list = document.getElementById('sidebarList');
    const q = sidebarQuery.trim().toLowerCase();

    const filtered = SECTIONS.filter(sec => {
      if (sidebarFilter === 'upper' && sec.region !== 'upper') return false;
      if (sidebarFilter === 'lower' && sec.region !== 'lower') return false;
      if (sidebarFilter === 'spine' && sec.region !== 'spine') return false;
      if (sidebarFilter === 'top' && (sec.surveyHits || 0) < 25) return false;
      if (sidebarFilter === 'due' && countSectionDue(sec.id) === 0) return false;
      if (q) {
        const hay = [
          sec.num, sec.title, sec.shortTitle, sec.regionLabel, sec.oneLiner,
          ...(sec.palpations || []).map(p => p.name),
          ...(sec.specialTests || []).map(t => t.name),
          ...(sec.mobilizations || []).map(m => m.name)
        ].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.innerHTML = filtered.map(sec => {
      const ss = getSecState(sec.id);
      const due = countSectionDue(sec.id);
      const pct = Math.round(ss.readPct || 0);
      const active = sec.id === state.activeSecId && state.activeTab !== 'hub';
      return `
        <div class="lec-item ${active ? 'active' : ''}" data-sec="${sec.id}">
          <div class="lec-row-top">
            <span class="lec-num">${escapeHtml(sec.num)}</span>
            <span class="lec-name">${escapeHtml(sec.shortTitle)}</span>
            <button class="mastery-dot-btn" data-cycle="${sec.id}" title="Click to set Red / Yellow / Green">
              <span class="m-dot ${ss.mastery}"></span>
            </button>
          </div>
          <div class="lec-row-meta">
            <span>${escapeHtml(sec.regionLabel)} · 🔥 ${sec.surveyHits || 0}× survey</span>
            <span>${due > 0 ? `<strong style="color:var(--red)">${due} due</strong>` : `<span style="color:var(--green)">✓</span>`}</span>
          </div>
          <div class="micro-bar-wrap">
            <div class="micro-bar"><div class="micro-bar-fill" style="width:${pct}%"></div></div>
            <span class="micro-pct">${pct}%</span>
          </div>
        </div>
      `;
    }).join('') || `<div style="padding:18px;text-align:center;color:var(--text-muted);font-size:12.5px;">No sections match filter.</div>`;

    list.querySelectorAll('.lec-item').forEach(el => {
      el.addEventListener('click', () => selectSection(el.dataset.sec));
    });
    list.querySelectorAll('[data-cycle]').forEach(btn => {
      btn.addEventListener('click', (e) => cycleMastery(btn.dataset.cycle, e));
    });

    let g = 0, y = 0, r = 0;
    for (const s of SECTIONS) {
      const m = getSecState(s.id).mastery;
      if (m === 'green') g++;
      else if (m === 'yellow') y++;
      else if (m === 'red') r++;
    }
    document.getElementById('cntGreen').textContent = g;
    document.getElementById('cntYellow').textContent = y;
    document.getElementById('cntRed').textContent = r;
  }

  function updateTopbar() {
    const sec = SEC_MAP[state.activeSecId] || SECTIONS[0];
    const titleEl = document.getElementById('crumbTitle');
    const subEl = document.getElementById('crumbSub');
    if (state.activeTab === 'hub') {
      titleEl.textContent = 'PT Ortho Practical Hub — All 9 Sections';
      subEl.textContent = `2023 Practical Survey Weighted · ${ALL_CARDS.length} Anki Cards · Palpation, Tests & Mobilization`;
    } else if (sec) {
      titleEl.textContent = `${sec.num} — ${sec.shortTitle}`;
      subEl.textContent = `${sec.regionLabel} · ${sec.pages} slides (Practical starts Sl. ${sec.practicalStartSlide}) · 🔥 ${sec.surveyHits}× in 2023 survey`;
    }
    if (sec) {
      const ss = getSecState(sec.id);
      document.getElementById('tabReadPct').textContent = `${Math.round(ss.readPct || 0)}%`;
      document.getElementById('tabDueBadge').textContent = countSectionDue(sec.id);
    }
  }

  // ==================== TAB 0: PRACTICAL HUB DASHBOARD ====================
  function renderHub() {
    const root = document.getElementById('hubRoot');
    const readiness = computeWeightedReadiness();
    const masteredCards = ALL_CARDS.filter(c => isCardMastered(c.id)).length;
    const surveyCards = ALL_CARDS.filter(c => (c.surveyHits || 0) > 0);
    const palpCards = ALL_CARDS.filter(c => c.category === 'palpation');
    const testCards = ALL_CARDS.filter(c => c.category === 'test');
    const mobCards = ALL_CARDS.filter(c => c.category === 'mobilization');
    const avgRead = Math.round(SECTIONS.reduce((s, x) => s + (getSecState(x.id).readPct || 0), 0) / Math.max(1, SECTIONS.length));
    const activeSec = SEC_MAP[state.activeSecId] || SECTIONS[0];

    const sortedByHits = [...SECTIONS].sort((a, b) => (b.surveyHits || 0) - (a.surveyHits || 0));

    root.innerHTML = `
      <div class="hero-card prac-hero-card">
        <div>
          <div class="hero-eyebrow">🦴 PT ORTHO PRACTICAL EXAM HUB · 9 SECTIONS · 2023 SURVEY WEIGHTED</div>
          <div class="hero-title">Hands-On Practical Master Hub (Zero Fluff)</div>
          <div class="hero-desc">
            Every section focuses strictly on what examiners ask in the practical room: <strong>Palpation Landmarks</strong>, <strong>Special Tests (Aim + Position + Positive Sign)</strong>, and <strong>Joint Mobilization / MET / Neural Glides</strong> — weighted by <strong>106 real stations from the 2023 Practical Survey</strong> + optional <strong>Dr. Mohamed Alaa</strong> &amp; short clinical YouTube demos.
          </div>
        </div>
        <div class="hero-actions">
          <button id="btnHeroContinue" class="btn-primary">Study ${escapeHtml(activeSec.num)} (${escapeHtml(activeSec.shortTitle)}) →</button>
          <button class="btn-ghost-light" data-spin-scope="survey">🔥 2023 Survey Spinner (${surveyCards.length})</button>
          <button class="btn-ghost-light" data-spin-scope="all">🎲 All Practical Spinner (${ALL_CARDS.length})</button>
        </div>
      </div>

      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-label">Practical Readiness</div>
          <div class="stat-value" style="color:var(--accent)">${readiness.toFixed(1)}%</div>
          <div class="stat-sub">Weighted by 2023 survey hits</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Anki Mastered</div>
          <div class="stat-value" style="color:var(--green)">${masteredCards} <span style="font-size:14px;color:var(--text-muted);font-weight:600">/ ${ALL_CARDS.length}</span></div>
          <div class="stat-sub">${surveyCards.length} direct 2023 survey cards</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Station Spinners</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
            <button class="btn-inst-spin dina" data-spin-scope="palpation">📍 Palp (${palpCards.length})</button>
            <button class="btn-inst-spin dina" data-spin-scope="test">🧪 Tests (${testCards.length})</button>
            <button class="btn-inst-spin sahar" data-spin-scope="mobilization">👐 Mob (${mobCards.length})</button>
          </div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Average PDF Progress</div>
          <div class="stat-value">${avgRead}%</div>
          <div class="stat-sub">Across all 9 Section PDFs</div>
        </div>
      </div>

      <div class="section-bar">
        <h2><span class="tier-pill t1">🔥 Ranked by 2023 Practical Survey Frequency</span> All 9 Practical Sections</h2>
        <button class="btn-inst-spin sahar" data-spin-scope="survey">🎲 Spin Top 2023 Survey Questions (${surveyCards.length})</button>
      </div>

      <div class="priority-grid">
        ${sortedByHits.map(sec => {
          const ss = getSecState(sec.id);
          const pct = Math.round(ss.readPct || 0);
          const cards = sec.cards || [];
          const mCnt = cards.filter(c => isCardMastered(c.id)).length;
          const dCnt = cards.filter(c => isCardDue(c.id)).length;
          return `
            <div class="lec-card">
              <div class="lec-card-head">
                <div>
                  <div class="lec-card-title">${escapeHtml(sec.num)} — ${escapeHtml(sec.shortTitle)}</div>
                  <div class="lec-card-sub">
                    ${escapeHtml(sec.regionLabel)} · <strong style="color:#d97706;">🔥 ${sec.surveyHits}× in 2023 survey</strong> · Practical starts Sl. ${sec.practicalStartSlide}/${sec.pages}
                  </div>
                </div>
                <button class="mastery-dot-btn" data-ov-cycle="${sec.id}" title="Click to set Red / Yellow / Green">
                  <span class="m-dot ${ss.mastery}"></span>
                </button>
              </div>
              <div style="font-size:12px;color:var(--text-secondary);line-height:1.45;">${escapeHtml(sec.oneLiner)}</div>
              <div style="display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--text-muted);">
                <div class="micro-bar" style="height:5px;"><div class="micro-bar-fill" style="width:${pct}%"></div></div>
                <span style="font-weight:700;">${pct}% read</span>
                <span>·</span>
                <span>${mCnt}/${cards.length} cards</span>
                <span>·</span>
                <span>🎬 ${(sec.videos || []).length} vids</span>
              </div>
              <div class="lec-card-actions">
                <button class="btn-mini" data-open-sec="${sec.id}" data-open-tab="summary">✦ Summary</button>
                <button class="btn-mini" data-open-sec="${sec.id}" data-open-tab="reader">📄 PDF</button>
                <button class="btn-mini" data-open-vids="${sec.id}" title="Open optional YouTube & Class Drive demo videos">🎬 Vids</button>
                <button class="btn-mini accent" data-open-sec="${sec.id}" data-open-tab="anki">⚡ ${dCnt}</button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;

    document.getElementById('btnHeroContinue').addEventListener('click', () => selectSection(activeSec.id, 'summary'));
    root.querySelectorAll('[data-spin-scope]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.ankiScope = btn.dataset.spinScope;
        state.ankiMode = 'spinner';
        currentCard = null;
        answerRevealed = false;
        switchTab('anki');
      });
    });
    root.querySelectorAll('[data-open-vids]').forEach(btn => {
      btn.addEventListener('click', () => {
        openVideoDrawers[btn.dataset.openVids] = true;
        selectSection(btn.dataset.openVids, 'summary');
      });
    });
    root.querySelectorAll('[data-open-sec]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.openTab === 'anki') {
          state.ankiScope = 'section';
          state.ankiMode = 'due';
          currentCard = null;
          answerRevealed = false;
        }
        selectSection(btn.dataset.openSec, btn.dataset.openTab);
      });
    });
    root.querySelectorAll('[data-ov-cycle]').forEach(btn => {
      btn.addEventListener('click', (e) => cycleMastery(btn.dataset.ovCycle, e));
    });
  }

  // ==================== TAB 1: 2-MIN PRACTICAL PRIMER ====================
  function renderPrimer() {
    const sec = SEC_MAP[state.activeSecId] || SECTIONS[0];
    if (!sec) return;
    const root = document.getElementById('overviewRoot');
    const ss = getSecState(sec.id);
    const p = sec.primer || {};

    root.innerHTML = `
      <div class="summary-hero">
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;flex-wrap:wrap;">
            <span class="tier-pill t1">🔥 Asked ${sec.surveyHits}× in 2023 Practical Survey</span>
            <span style="font-size:12px;color:var(--text-muted);">${escapeHtml(sec.regionLabel)} · ${sec.pages} slides</span>
          </div>
          <h1 style="font-size:21px;font-weight:800;">${escapeHtml(sec.num)} — ${escapeHtml(sec.title)}</h1>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <div class="mastery-pills">
            ${['red', 'yellow', 'green'].map(lvl => `
              <button class="m-pill ${lvl} ${ss.mastery === lvl ? 'active' : ''}" data-ov-m="${lvl}">
                ${lvl === 'red' ? 'Red' : lvl === 'yellow' ? 'Yellow' : 'Green'}
              </button>
            `).join('')}
          </div>
          <button id="btnPrimerToSum" class="btn-primary">✦ Open Practical Summary →</button>
        </div>
      </div>

      <div class="scope-callout dina" style="margin-bottom:14px;">
        <div>⚡ <strong>Skip Intro Fluff:</strong> ${escapeHtml(p.skipFluffNote || `Jump straight to Slide ${sec.practicalStartSlide} for hands-on Palpation, Special Tests & Mobilization.`)}</div>
        <button id="btnPrimerJumpPdf" class="tb-btn active" style="padding:5px 10px;">📄 Open PDF at Sl. ${sec.practicalStartSlide}</button>
      </div>

      <div class="sum-card" style="margin-bottom:16px;">
        <div class="sum-card-head">
          <h3><span>🎯</span><span>Examiner Blueprint — What They Actually Test</span></h3>
          <span class="slide-ref-chip">${(sec.palpations || []).length} Palp · ${(sec.specialTests || []).length} Tests · ${(sec.mobilizations || []).length} Mob</span>
        </div>
        <div class="sum-card-body">
          <p style="font-size:13.5px;line-height:1.6;margin:0 0 12px 0;color:var(--text);">${escapeHtml(p.examFocus || sec.oneLiner)}</p>
          <ul>
            ${(p.topSurveyAsked || []).map(item => `<li>${escapeHtml(item)}</li>`).join('')}
          </ul>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <button id="btnPrimerToPdf" class="tb-btn" style="padding:9px 14px;">📄 Read Full PDF (${sec.pages} sl)</button>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="btnPrimerToVids" class="tb-btn" style="padding:9px 14px;">🎬 Demo Videos (${(sec.videos || []).length})</button>
          <button id="btnPrimerToAnki" class="tb-btn active" style="padding:9px 14px;">⚡ Drill ${(sec.cards || []).length} Practical Anki Cards</button>
          <button id="btnPrimerToSum2" class="btn-primary">✦ Direct Practical Summary →</button>
        </div>
      </div>
    `;

    root.querySelectorAll('[data-ov-m]').forEach(btn => {
      btn.addEventListener('click', () => setMastery(sec.id, btn.dataset.ovM));
    });
    document.getElementById('btnPrimerToSum').addEventListener('click', () => switchTab('summary'));
    document.getElementById('btnPrimerToSum2').addEventListener('click', () => switchTab('summary'));
    document.getElementById('btnPrimerToVids').addEventListener('click', () => {
      openVideoDrawers[sec.id] = true;
      switchTab('summary');
    });
    document.getElementById('btnPrimerToPdf').addEventListener('click', () => switchTab('reader'));
    document.getElementById('btnPrimerJumpPdf').addEventListener('click', () => {
      pendingJumpSlide = sec.practicalStartSlide || 1;
      switchTab('reader');
    });
    document.getElementById('btnPrimerToAnki').addEventListener('click', () => {
      state.ankiScope = 'section';
      state.ankiMode = 'due';
      currentCard = null;
      answerRevealed = false;
      switchTab('anki');
    });
  }

  // ==================== TAB 2: PDF READER + 4-COLOR HIGHLIGHTER ====================
  function renderReaderMasteryPills() {
    const sec = SEC_MAP[state.activeSecId];
    const el = document.getElementById('readerMasteryPills');
    if (!sec || !el) return;
    const ss = getSecState(sec.id);
    el.innerHTML = ['red', 'yellow', 'green'].map(lvl => `
      <button class="m-pill ${lvl} ${ss.mastery === lvl ? 'active' : ''}" data-rd-m="${lvl}">
        ${lvl === 'red' ? 'Red' : lvl === 'yellow' ? 'Yellow' : 'Green'}
      </button>
    `).join('');
    el.querySelectorAll('[data-rd-m]').forEach(b => b.addEventListener('click', () => setMastery(sec.id, b.dataset.rdM)));
  }

  function getTargetPdfScale() {
    const scrollArea = document.getElementById('pdfScrollArea');
    const avail = Math.max(320, (scrollArea ? scrollArea.clientWidth : 900) - 48);
    if (pdfZoomMode === 'fit') return Math.max(0.55, Math.min(1.85, avail / pdfBaseWidth));
    return pdfManualScale;
  }

  function encodeRelPath(relPath) {
    return String(relPath || '').split('/').map(seg => (seg === '..' || seg === '.') ? seg : encodeURIComponent(seg)).join('/');
  }

  async function ensurePdfLoaded(forceReload = false) {
    const sec = SEC_MAP[state.activeSecId] || SECTIONS[0];
    if (!sec) return;
    renderReaderMasteryPills();

    const btnJump = document.getElementById('btnJumpPractical');
    if (btnJump) btnJump.textContent = `⚡ Practical (Sl. ${sec.practicalStartSlide || 1})`;

    const banner = document.getElementById('pdfScopeBanner');
    if (banner) {
      banner.classList.remove('hidden');
      banner.innerHTML = `
        <span>🦴 <strong>${escapeHtml(sec.num)} — ${escapeHtml(sec.shortTitle)}:</strong> ${escapeHtml((sec.primer && sec.primer.skipFluffNote) || `Practical hands-on starts at Slide ${sec.practicalStartSlide}`)}</span>
      `;
    }

    if (!forceReload && pdfLoadedSecId === sec.id && pdfDoc) {
      refreshAllVisiblePdfHighlights();
      if (pendingJumpSlide != null) {
        const target = pendingJumpSlide;
        pendingJumpSlide = null;
        requestAnimationFrame(() => jumpToPdfSlot(target, true));
      } else {
        updatePdfScrollMetrics(false);
      }
      return;
    }

    const seq = ++pdfLoadSeq;
    if (pdfObserver) { pdfObserver.disconnect(); pdfObserver = null; }
    pdfRendering.clear();
    pdfRendered.clear();
    if (pdfDoc && pdfDoc.destroy) { try { pdfDoc.destroy(); } catch (_) {} }
    pdfLoadedSecId = sec.id;
    pdfDoc = null;
    const stack = document.getElementById('pdfPagesStack');
    stack.innerHTML = `<div class="pdf-status-msg">Loading <strong>${escapeHtml(sec.num)} — ${escapeHtml(sec.shortTitle)}</strong>…</div>`;
    document.getElementById('pdfTotalPages').textContent = sec.pages || '—';
    document.getElementById('pageJumpInput').value = 1;

    const pdfUrl = encodeRelPath(sec.file);
    try {
      if (window.pdfjsLib) {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = '../hub/vendor/pdf.worker.min.js';
      }
      const loadingTask = window.pdfjsLib.getDocument({ url: pdfUrl, disableAutoFetch: false });
      const doc = await loadingTask.promise;
      if (seq !== pdfLoadSeq) { try { doc.destroy(); } catch (_) {} return; }
      pdfDoc = doc;
      const p1 = await doc.getPage(1);
      if (seq !== pdfLoadSeq) return;
      const vp = p1.getViewport({ scale: 1 });
      pdfBaseWidth = vp.width || 960;
      buildPdfPageSlots(doc, sec, vp.height / vp.width);
    } catch (err) {
      if (seq !== pdfLoadSeq) return;
      stack.innerHTML = `
        <div class="pdf-status-msg">
          <h3 style="color:var(--text);margin-bottom:8px;">Could not load PDF inside reader</h3>
          <p style="margin-bottom:10px;font-size:12.5px;">Error: <code>${escapeHtml(err && err.message ? err.message : String(err))}</code></p>
          <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
            <button id="btnRetryPdf" class="btn-mini accent" style="padding:8px 14px;">Retry Loading</button>
            <a href="${pdfUrl}" target="_blank" rel="noopener noreferrer" class="btn-mini" style="display:inline-block;padding:8px 14px;text-decoration:none;">Open PDF in New Tab ↗</a>
          </div>
        </div>
      `;
      const retry = document.getElementById('btnRetryPdf');
      if (retry) retry.addEventListener('click', () => ensurePdfLoaded(true));
    }
  }

  function buildPdfPageSlots(doc, sec, aspectRatio) {
    const stack = document.getElementById('pdfPagesStack');
    const scrollArea = document.getElementById('pdfScrollArea');
    const scale = getTargetPdfScale();
    const slotW = Math.round(pdfBaseWidth * scale);
    const slotH = Math.round(slotW * aspectRatio);

    document.getElementById('pdfTotalPages').textContent = doc.numPages;
    document.getElementById('zoomLabel').textContent = Math.round(scale * 100) + '%';
    document.getElementById('btnFitWidth').classList.toggle('active', pdfZoomMode === 'fit');

    if (pdfObserver) pdfObserver.disconnect();
    pdfRendering.clear();
    pdfRendered.clear();

    const frag = document.createDocumentFragment();
    for (let p = 1; p <= doc.numPages; p++) {
      const slot = document.createElement('div');
      slot.className = 'pdf-page-slot';
      slot.dataset.page = p;
      slot.dataset.idx = p;
      slot.style.width = slotW + 'px';
      slot.style.height = slotH + 'px';
      const isPracticalStart = p === (sec.practicalStartSlide || 1);
      const badgeTxt = isPracticalStart ? `⚡ Practical Start · ${p}/${doc.numPages}` : `${p} / ${doc.numPages}`;
      slot.dataset.badge = badgeTxt;
      slot.innerHTML = `<span style="font-size:12px;color:#94a3b8;">Slide ${p}</span><span class="pdf-page-num">${badgeTxt}</span>`;
      frag.appendChild(slot);
    }

    const endCard = document.createElement('div');
    endCard.className = 'pdf-end-card';
    endCard.innerHTML = `
      <h3>End of ${escapeHtml(sec.num)} — ${escapeHtml(sec.shortTitle)}</h3>
      <p>Review the direct Practical Summary (Palpation, Special Tests, Mobilization) or drill ${(sec.cards || []).length} survey-weighted Anki cards.</p>
      <div class="pdf-end-actions">
        <button class="btn-primary" id="btnEndToSummary">✦ Open Practical Summary</button>
        <button class="tb-btn active" id="btnEndToAnki" style="padding:9px 15px;">⚡ Drill ${(sec.cards || []).length} Practical Cards</button>
      </div>
    `;
    frag.appendChild(endCard);

    stack.innerHTML = '';
    stack.appendChild(frag);
    syncPdfHlToolbarUI();

    document.getElementById('btnEndToSummary').addEventListener('click', () => switchTab('summary'));
    document.getElementById('btnEndToAnki').addEventListener('click', () => {
      state.ankiScope = 'section';
      state.ankiMode = 'due';
      currentCard = null;
      answerRevealed = false;
      switchTab('anki');
    });

    pdfObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const pNum = Number(entry.target.dataset.page);
          renderSinglePdfPage(doc, pNum, entry.target, scale);
        }
      }
    }, { root: scrollArea, rootMargin: '900px 0px' });

    stack.querySelectorAll('.pdf-page-slot').forEach(s => pdfObserver.observe(s));

    const ss = getSecState(sec.id);
    pdfRestoringScroll = true;
    requestAnimationFrame(() => {
      if (pendingJumpSlide != null) {
        const target = pendingJumpSlide;
        pendingJumpSlide = null;
        pdfRestoringScroll = false;
        jumpToPdfSlot(target, false);
        updatePdfScrollMetrics(false);
        return;
      }
      if (ss.scrollTop && ss.scrollTop > 0 && ss.scrollTop < scrollArea.scrollHeight) {
        scrollArea.scrollTop = ss.scrollTop;
      } else {
        scrollArea.scrollTop = 0;
      }
      pdfRestoringScroll = false;
      updatePdfScrollMetrics(false);
    });
  }

  async function renderSinglePdfPage(doc, pageNum, slotEl, scale) {
    if (pdfRendered.has(pageNum) || pdfRendering.has(pageNum)) return;
    pdfRendering.add(pageNum);
    try {
      const page = await doc.getPage(pageNum);
      if (pdfDoc !== doc) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const vp = page.getViewport({ scale });
      const wPx = Math.floor(vp.width);
      const hPx = Math.floor(vp.height);

      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      canvas.style.width = wPx + 'px';
      canvas.style.height = hPx + 'px';

      slotEl.style.width = wPx + 'px';
      slotEl.style.height = hPx + 'px';
      slotEl.style.setProperty('--scale-factor', String(scale));

      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      if (pdfDoc !== doc) return;

      const textLayerDiv = document.createElement('div');
      textLayerDiv.className = 'textLayer';
      textLayerDiv.style.width = wPx + 'px';
      textLayerDiv.style.height = hPx + 'px';

      const badge = document.createElement('span');
      badge.className = 'pdf-page-num';
      badge.textContent = slotEl.dataset.badge || `${pageNum} / ${doc.numPages}`;

      slotEl.innerHTML = '';
      slotEl.appendChild(canvas);
      slotEl.appendChild(textLayerDiv);
      slotEl.appendChild(badge);
      renderPdfPageHighlights(pdfLoadedSecId, pageNum, slotEl);

      try {
        const textContent = await page.getTextContent();
        if (pdfDoc !== doc) return;
        const tlTask = window.pdfjsLib.renderTextLayer({
          textContentSource: textContent,
          container: textLayerDiv,
          viewport: vp,
          textDivs: []
        });
        if (tlTask && tlTask.promise) await tlTask.promise;
      } catch (_) {}

      pdfRendered.add(pageNum);
    } catch (e) {
      console.warn('Render error slide', pageNum, e);
    } finally {
      pdfRendering.delete(pageNum);
    }
  }

  function updatePdfScrollMetrics(persist = true) {
    if (!pdfDoc || !pdfLoadedSecId) return;
    const scrollArea = document.getElementById('pdfScrollArea');
    const stack = document.getElementById('pdfPagesStack');
    const slots = stack.querySelectorAll('.pdf-page-slot');
    if (!slots.length) return;

    const maxScroll = Math.max(1, scrollArea.scrollHeight - scrollArea.clientHeight);
    const pct = slots.length === 1 ? 100 : Math.max(0, Math.min(100, Math.round((scrollArea.scrollTop / maxScroll) * 100)));
    const midY = scrollArea.scrollTop + scrollArea.clientHeight * 0.3;
    let curIdx = 1;
    for (let i = 0; i < slots.length; i++) {
      if (slots[i].offsetTop <= midY) curIdx = i + 1;
      else break;
    }

    document.getElementById('readerProgressFill').style.width = pct + '%';
    document.getElementById('pdfPctLabel').textContent = `${pct}% read`;
    document.getElementById('tabReadPct').textContent = pct + '%';
    const inp = document.getElementById('pageJumpInput');
    if (document.activeElement !== inp) inp.value = curIdx;

    if (persist && !pdfRestoringScroll) {
      const ss = getSecState(pdfLoadedSecId);
      ss.readPct = pct;
      ss.maxPct = Math.max(ss.maxPct || 0, pct);
      ss.lastPage = curIdx;
      ss.scrollTop = Math.round(scrollArea.scrollTop);
      ss.readTs = Date.now();
      scheduleSave();
      const sideRow = document.querySelector(`.lec-item[data-sec="${pdfLoadedSecId}"]`);
      if (sideRow) {
        const bar = sideRow.querySelector('.micro-bar-fill');
        const txt = sideRow.querySelector('.micro-pct');
        if (bar) bar.style.width = ss.readPct + '%';
        if (txt) txt.textContent = ss.readPct + '%';
      }
    }
  }

  function jumpToPdfSlot(slotIdx, smooth = true) {
    if (!pdfDoc) return;
    const clamped = Math.max(1, Math.min(pdfDoc.numPages, Number(slotIdx) || 1));
    const slot = document.querySelector(`.pdf-page-slot[data-idx="${clamped}"]`);
    const scrollArea = document.getElementById('pdfScrollArea');
    if (slot) scrollArea.scrollTo({ top: Math.max(0, slot.offsetTop - 16), behavior: smooth ? 'smooth' : 'auto' });
  }

  function rebuildPdfZoom() {
    if (!pdfDoc || !pdfLoadedSecId) return;
    const sec = SEC_MAP[pdfLoadedSecId];
    pdfDoc.getPage(1).then(p => {
      const vp = p.getViewport({ scale: 1 });
      buildPdfPageSlots(pdfDoc, sec, vp.height / vp.width);
    });
  }

  // ==================== PDF HIGHLIGHTER ENGINE ====================
  function getPdfPageHighlights(secId, pageNum) {
    ensureHighlightsState();
    const secMap = state.pdfHighlights[secId];
    if (!secMap || !Array.isArray(secMap[pageNum])) return [];
    return secMap[pageNum];
  }

  function addPdfPageHighlights(secId, pageNum, items) {
    if (!secId || !items.length) return;
    ensureHighlightsState();
    if (!state.pdfHighlights[secId]) state.pdfHighlights[secId] = {};
    if (!Array.isArray(state.pdfHighlights[secId][pageNum])) state.pdfHighlights[secId][pageNum] = [];
    state.pdfHighlights[secId][pageNum].push(...items);
  }

  function countSectionPdfHighlights(secId) {
    ensureHighlightsState();
    const secMap = state.pdfHighlights[secId];
    if (!secMap) return 0;
    return Object.values(secMap).reduce((s, arr) => s + (Array.isArray(arr) ? arr.length : 0), 0);
  }

  function renderPdfPageHighlights(secId, pageNum, slotEl) {
    if (!slotEl) return;
    let layer = slotEl.querySelector('.pdf-hl-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'pdf-hl-layer';
      const badge = slotEl.querySelector('.pdf-page-num');
      if (badge) slotEl.insertBefore(layer, badge);
      else slotEl.appendChild(layer);
    }
    const items = secId ? getPdfPageHighlights(secId, pageNum) : [];
    layer.innerHTML = '';
    if (!items.length) return;
    const frag = document.createDocumentFragment();
    for (const hl of items) {
      const box = document.createElement('div');
      const color = ['yellow', 'green', 'pink', 'blue'].includes(hl.color) ? hl.color : 'yellow';
      box.className = `pdf-hl-box hl-${color}`;
      box.dataset.hlId = hl.id;
      box.dataset.page = String(pageNum);
      box.style.left = hl.x + '%';
      box.style.top = hl.y + '%';
      box.style.width = hl.w + '%';
      box.style.height = hl.h + '%';
      frag.appendChild(box);
    }
    layer.appendChild(frag);
  }

  function refreshAllVisiblePdfHighlights() {
    if (!pdfLoadedSecId) return;
    document.querySelectorAll('#pdfPagesStack .pdf-page-slot').forEach(slot => {
      const pNum = Number(slot.dataset.page);
      if (pNum && slot.querySelector('.pdf-hl-layer')) renderPdfPageHighlights(pdfLoadedSecId, pNum, slot);
    });
    syncPdfHlToolbarUI();
  }

  function syncPdfHlToolbarUI() {
    const btnToggle = document.getElementById('btnPdfHighlight');
    const tools = document.getElementById('pdfHlTools');
    const btnEraser = document.getElementById('btnPdfHlEraser');
    const btnUndo = document.getElementById('btnPdfHlUndo');
    const stack = document.getElementById('pdfPagesStack');

    if (btnToggle) {
      btnToggle.classList.toggle('active', hlActive);
      btnToggle.textContent = hlActive ? '🖍️ Highlight: ON' : '🖍️ Highlight';
    }
    if (tools) tools.classList.toggle('hidden', !hlActive);
    document.querySelectorAll('#pdfHlTools [data-hl-color]').forEach(sw => {
      sw.classList.toggle('active', !hlEraser && sw.dataset.hlColor === hlColor);
    });
    if (btnEraser) btnEraser.classList.toggle('active', hlActive && hlEraser);
    if (btnUndo) {
      const hasAny = Boolean(pdfLoadedSecId && countSectionPdfHighlights(pdfLoadedSecId) > 0);
      btnUndo.disabled = !hasAny;
      btnUndo.style.opacity = hasAny ? '1' : '0.45';
    }
    if (stack) {
      stack.classList.toggle('hl-draw-mode', hlActive && !hlEraser);
      stack.classList.toggle('hl-erase-mode', hlActive && hlEraser);
    }
  }

  function highlightPdfSelection() {
    if (!pdfLoadedSecId) return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
    const stack = document.getElementById('pdfPagesStack');
    if (!stack) return false;
    const range = sel.getRangeAt(0);
    if (!stack.contains(range.commonAncestorContainer)) return false;

    const rects = Array.from(range.getClientRects()).filter(r => r.width >= 3 && r.height >= 3);
    if (!rects.length) return false;

    const slots = Array.from(stack.querySelectorAll('.pdf-page-slot'));
    const byPage = new Map();
    const ts = Date.now();
    const round2 = v => Math.round(v * 100) / 100;

    for (const r of rects) {
      const midX = (r.left + r.right) / 2;
      const midY = (r.top + r.bottom) / 2;
      const slot = slots.find(s => {
        const sr = s.getBoundingClientRect();
        return midX >= sr.left && midX <= sr.right && midY >= sr.top && midY <= sr.bottom;
      });
      if (!slot) continue;
      const sr = slot.getBoundingClientRect();
      if (sr.width <= 0 || sr.height <= 0) continue;
      const x = Math.max(0, Math.min(100, ((r.left - sr.left) / sr.width) * 100));
      const y = Math.max(0, Math.min(100, ((r.top - sr.top) / sr.height) * 100));
      const w = Math.max(0, Math.min(100 - x, (r.width / sr.width) * 100));
      const h = Math.max(0, Math.min(100 - y, (r.height / sr.height) * 100));
      if (w < 0.5 || h < 0.4) continue;
      const pNum = Number(slot.dataset.page);
      if (!byPage.has(pNum)) byPage.set(pNum, { slot, items: [] });
      byPage.get(pNum).items.push({
        id: `ph_${ts}_${Math.random().toString(36).slice(2, 6)}`,
        x: round2(x), y: round2(y), w: round2(w), h: round2(h),
        color: hlColor, ts
      });
    }
    if (!byPage.size) return false;
    for (const [pNum, entry] of byPage.entries()) {
      addPdfPageHighlights(pdfLoadedSecId, pNum, entry.items);
      renderPdfPageHighlights(pdfLoadedSecId, pNum, entry.slot);
    }
    sel.removeAllRanges();
    scheduleSave();
    syncPdfHlToolbarUI();
    return true;
  }

  function undoLastPdfHighlight() {
    if (!pdfLoadedSecId) return;
    ensureHighlightsState();
    const secMap = state.pdfHighlights[pdfLoadedSecId];
    if (!secMap) return;
    let maxTs = -1;
    let fallbackPage = null;
    for (const [pKey, arr] of Object.entries(secMap)) {
      if (!Array.isArray(arr) || !arr.length) continue;
      fallbackPage = pKey;
      for (const h of arr) if ((h.ts || 0) > maxTs) maxTs = h.ts || 0;
    }
    if (fallbackPage === null) return;
    const nowDel = Date.now();
    const touched = new Set();
    if (maxTs > 0) {
      for (const [pKey, arr] of Object.entries(secMap)) {
        if (!Array.isArray(arr)) continue;
        const removed = arr.filter(h => (h.ts || 0) === maxTs);
        const next = arr.filter(h => (h.ts || 0) !== maxTs);
        if (next.length !== arr.length) {
          for (const r of removed) if (r && r.id) state.deletedHighlights[r.id] = nowDel;
          touched.add(Number(pKey));
          if (next.length) secMap[pKey] = next;
          else delete secMap[pKey];
        }
      }
    } else {
      const popped = secMap[fallbackPage].pop();
      if (popped && popped.id) state.deletedHighlights[popped.id] = nowDel;
      if (!secMap[fallbackPage].length) delete secMap[fallbackPage];
      touched.add(Number(fallbackPage));
    }
    for (const pNum of touched) {
      const slot = document.querySelector(`#pdfPagesStack .pdf-page-slot[data-page="${pNum}"]`);
      if (slot) renderPdfPageHighlights(pdfLoadedSecId, pNum, slot);
    }
    scheduleSave();
    syncPdfHlToolbarUI();
  }

  function bindPdfHighlighterPointerEvents() {
    const stack = document.getElementById('pdfPagesStack');
    if (!stack) return;
    const clamp = v => Math.max(0, Math.min(100, v));
    const round2 = v => Math.round(v * 100) / 100;

    stack.addEventListener('pointerdown', (e) => {
      if (!hlActive || !pdfLoadedSecId) return;
      if (hlEraser) {
        const box = e.target.closest('.pdf-hl-box');
        if (!box || box.classList.contains('pdf-hl-preview')) return;
        e.preventDefault();
        const pNum = Number(box.dataset.page);
        const hlId = box.dataset.hlId;
        ensureHighlightsState();
        const secMap = state.pdfHighlights[pdfLoadedSecId];
        if (secMap && Array.isArray(secMap[pNum])) {
          secMap[pNum] = secMap[pNum].filter(h => h.id !== hlId);
          if (hlId) state.deletedHighlights[hlId] = Date.now();
          if (!secMap[pNum].length) delete secMap[pNum];
          renderPdfPageHighlights(pdfLoadedSecId, pNum, box.closest('.pdf-page-slot'));
          scheduleSave();
          syncPdfHlToolbarUI();
        }
        return;
      }
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const layer = e.target.closest('.pdf-hl-layer');
      const slot = layer && layer.closest('.pdf-page-slot');
      if (!layer || !slot) return;
      e.preventDefault();
      try { layer.setPointerCapture(e.pointerId); } catch (_) {}
      const rect = slot.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const startX = clamp(((e.clientX - rect.left) / rect.width) * 100);
      const startY = clamp(((e.clientY - rect.top) / rect.height) * 100);
      const preview = document.createElement('div');
      preview.className = `pdf-hl-box hl-${hlColor} pdf-hl-preview`;
      preview.style.left = startX + '%';
      preview.style.top = startY + '%';
      preview.style.width = '0%';
      preview.style.height = '0%';
      layer.appendChild(preview);
      hlDrag = { pointerId: e.pointerId, layer, slot, pageNum: Number(slot.dataset.page), startX, startY, curX: startX, curY: startY, preview };
    });

    stack.addEventListener('pointermove', (e) => {
      if (!hlDrag || e.pointerId !== hlDrag.pointerId) return;
      const rect = hlDrag.slot.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      hlDrag.curX = clamp(((e.clientX - rect.left) / rect.width) * 100);
      hlDrag.curY = clamp(((e.clientY - rect.top) / rect.height) * 100);
      hlDrag.preview.style.left = Math.min(hlDrag.startX, hlDrag.curX) + '%';
      hlDrag.preview.style.top = Math.min(hlDrag.startY, hlDrag.curY) + '%';
      hlDrag.preview.style.width = Math.abs(hlDrag.curX - hlDrag.startX) + '%';
      hlDrag.preview.style.height = Math.abs(hlDrag.curY - hlDrag.startY) + '%';
    });

    const finishDrag = (e, commit) => {
      if (!hlDrag || e.pointerId !== hlDrag.pointerId) return;
      const drag = hlDrag;
      hlDrag = null;
      try { drag.layer.releasePointerCapture(e.pointerId); } catch (_) {}
      if (drag.preview && drag.preview.parentNode) drag.preview.parentNode.removeChild(drag.preview);
      if (!commit || !pdfLoadedSecId) return;
      const x = Math.min(drag.startX, drag.curX);
      const y = Math.min(drag.startY, drag.curY);
      const w = Math.abs(drag.curX - drag.startX);
      const h = Math.abs(drag.curY - drag.startY);
      if (w < 0.8 || h < 0.5) return;
      const ts = Date.now();
      addPdfPageHighlights(pdfLoadedSecId, drag.pageNum, [{
        id: `ph_${ts}_${Math.random().toString(36).slice(2, 6)}`,
        x: round2(x), y: round2(y), w: round2(w), h: round2(h),
        color: hlColor, ts
      }]);
      renderPdfPageHighlights(pdfLoadedSecId, drag.pageNum, drag.slot);
      scheduleSave();
      syncPdfHlToolbarUI();
    };
    stack.addEventListener('pointerup', e => finishDrag(e, true));
    stack.addEventListener('pointercancel', e => finishDrag(e, false));
  }

  // ==================== TAB 3: DIRECT PRACTICAL SUMMARY + OPTIONAL VIDEOS ====================
  function syncSummaryHlUI() {
    const wrap = document.getElementById('summaryContentWrap');
    const btn = document.getElementById('btnSumHighlight');
    const swatches = document.getElementById('sumHlSwatches');
    if (wrap) wrap.classList.toggle('sum-hl-mode', hlActive);
    if (btn) {
      btn.classList.toggle('active', hlActive);
      btn.textContent = hlActive ? '🖍️ Highlight: ON' : '🖍️ Highlight';
    }
    if (swatches) {
      swatches.classList.toggle('hidden', !hlActive);
      swatches.querySelectorAll('[data-sum-hl-color]').forEach(sw => {
        sw.classList.toggle('active', sw.dataset.sumHlColor === hlColor);
      });
    }
  }

  function renderSummary() {
    const sec = SEC_MAP[state.activeSecId] || SECTIONS[0];
    if (!sec) return;
    const root = document.getElementById('summaryRoot');
    ensureHighlightsState();
    const sumHlMap = state.summaryHighlights[sec.id] || {};
    const hlCls = (key) => {
      const c = sumHlMap[key];
      return ['yellow', 'green', 'pink', 'blue'].includes(c) ? `sum-hl-${c}` : '';
    };

    const ss = getSecState(sec.id);
    const drawerOpen = Boolean(openVideoDrawers[sec.id]);
    const vids = sec.videos || [];

    const videosHtml = `
      <div class="vid-drawer">
        <button id="btnToggleVidDrawer" class="vid-drawer-toggle">
          <span>🎬 Optional Demo Videos (${vids.length} YouTube${sec.driveVideoUrl ? ' + Class Drive Clips' : ''} · Dr. Mohamed Alaa &amp; Short Tests)</span>
          <span style="font-size:12px;color:var(--accent);font-weight:800;">${drawerOpen ? 'Hide ▲' : 'Open Videos ▼'}</span>
        </button>
        <div id="vidDrawerBody" class="vid-drawer-body ${drawerOpen ? '' : 'hidden'}">
          ${sec.driveVideoUrl ? `
            <div class="vid-drive-row">
              <span>📁 <strong>Official Class Practical Clips (${escapeHtml(sec.shortTitle)}):</strong> Your Google Drive demo videos for this exact joint.</span>
              <a href="${escapeHtml(sec.driveVideoUrl)}" target="_blank" rel="noopener noreferrer" class="tb-btn active" style="text-decoration:none;padding:5px 10px;">Open Class Drive Folder ↗</a>
            </div>
          ` : ''}
          <div class="vid-list">
            ${vids.map((v, idx) => {
              const embKey = `${sec.id}:${idx}`;
              const isOpen = Boolean(activeInlineEmbeds[embKey]);
              return `
                <div class="vid-card">
                  <div class="vid-card-head">
                    <div>
                      <div class="vid-title">${escapeHtml(v.title)}</div>
                      <div class="vid-channel">${escapeHtml(v.channel)}</div>
                    </div>
                    <span class="slide-ref-chip">${escapeHtml(v.tag || 'Demo')}</span>
                  </div>
                  ${v.tests ? `<div class="vid-tests">Covers: ${escapeHtml(v.tests)}</div>` : ''}
                  <div class="vid-actions">
                    ${v.ytId ? `<button class="tb-btn ${isOpen ? 'active' : ''}" data-vid-toggle="${idx}" style="padding:4px 9px;font-size:11.5px;">${isOpen ? '✕ Close Player' : '▶ Watch Here'}</button>` : ''}
                    <a href="${escapeHtml(v.url)}" target="_blank" rel="noopener noreferrer" class="tb-btn" style="text-decoration:none;padding:4px 9px;font-size:11.5px;">Open on YouTube ↗</a>
                  </div>
                  ${isOpen && v.ytId ? `
                    <div class="vid-embed-wrap">
                      <iframe src="https://www.youtube.com/embed/${encodeURIComponent(v.ytId)}?rel=0" title="${escapeHtml(v.title)}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen loading="lazy"></iframe>
                    </div>
                  ` : ''}
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </div>
    `;

    const trapsHtml = (sec.examinerTraps && sec.examinerTraps.length) ? `
      <div class="traps-banner">
        <h3>⚠️ 2023 Practical Survey Examiner Traps</h3>
        <ul>
          ${sec.examinerTraps.map((t, i) => {
            const key = `trap:${i}`;
            return `<li data-shl-key="${key}" class="${hlCls(key)}">${escapeHtml(t)}</li>`;
          }).join('')}
        </ul>
      </div>
    ` : '';

    const palpHtml = (sec.palpations && sec.palpations.length) ? `
      <div class="prac-section-block">
        <div class="prac-section-title">
          <h2>📍 Bony &amp; Soft-Tissue Palpation Landmarks (${sec.palpations.length})</h2>
        </div>
        <div class="prac-grid">
          ${sec.palpations.map((p, i) => {
            const key = `palp:${i}`;
            return `
              <div class="prac-item-card palp ${hlCls(key)}" data-shl-key="${key}">
                <div class="prac-item-head">
                  <div class="prac-item-name">${escapeHtml(p.name)}</div>
                  <div class="prac-badges">
                    ${p.surveyHits > 0 ? `<span class="survey-hit-badge">🔥 ${p.surveyHits}× Survey</span>` : ''}
                    ${p.slides ? `<span class="slide-ref-chip">${escapeHtml(p.slides)}</span>` : ''}
                  </div>
                </div>
                <div class="prac-kv-list">
                  <div class="prac-kv"><span class="prac-kv-label how">Locate</span><span class="prac-blur-val">${escapeHtml(p.howToFind)}</span></div>
                  ${p.clinicalPearl ? `<div class="prac-kv"><span class="prac-kv-label aim">Exam Pearl</span><span class="prac-blur-val">${escapeHtml(p.clinicalPearl)}</span></div>` : ''}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    ` : '';

    const testsHtml = (sec.specialTests && sec.specialTests.length) ? `
      <div class="prac-section-block">
        <div class="prac-section-title">
          <h2>🧪 Special Tests — Direct &amp; Informative (${sec.specialTests.length})</h2>
        </div>
        <div class="prac-grid">
          ${sec.specialTests.map((t, i) => {
            const key = `test:${i}`;
            return `
              <div class="prac-item-card test ${hlCls(key)}" data-shl-key="${key}">
                <div class="prac-item-head">
                  <div class="prac-item-name">${escapeHtml(t.name)}</div>
                  <div class="prac-badges">
                    ${t.surveyHits > 0 ? `<span class="survey-hit-badge">🔥 ${t.surveyHits}× Survey</span>` : ''}
                    ${t.slides ? `<span class="slide-ref-chip">${escapeHtml(t.slides)}</span>` : ''}
                  </div>
                </div>
                <div class="prac-kv-list">
                  <div class="prac-kv"><span class="prac-kv-label aim">Aim</span><span class="prac-blur-val">${escapeHtml(t.aim)}</span></div>
                  <div class="prac-kv"><span class="prac-kv-label how">Apply</span><span>${escapeHtml(t.howToDo)}</span></div>
                  <div class="prac-kv"><span class="prac-kv-label pos">+Ve Sign</span><span class="prac-blur-val">${escapeHtml(t.positive)}</span></div>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    ` : '';

    const mobsHtml = (sec.mobilizations && sec.mobilizations.length) ? `
      <div class="prac-section-block">
        <div class="prac-section-title">
          <h2>👐 Mobilization, Traction, Neural Glides &amp; MET (${sec.mobilizations.length})</h2>
        </div>
        <div class="prac-grid">
          ${sec.mobilizations.map((m, i) => {
            const key = `mob:${i}`;
            return `
              <div class="prac-item-card mob ${hlCls(key)}" data-shl-key="${key}">
                <div class="prac-item-head">
                  <div class="prac-item-name">${escapeHtml(m.name)}</div>
                  <div class="prac-badges">
                    ${m.surveyHits > 0 ? `<span class="survey-hit-badge">🔥 ${m.surveyHits}× Survey</span>` : ''}
                    ${m.slides ? `<span class="slide-ref-chip">${escapeHtml(m.slides)}</span>` : ''}
                  </div>
                </div>
                <div class="prac-kv-list">
                  <div class="prac-kv"><span class="prac-kv-label goal">Goal / ROM</span><span class="prac-blur-val">${escapeHtml(m.goal)}</span></div>
                  <div class="prac-kv"><span class="prac-kv-label how">Position</span><span>${escapeHtml(m.position)}</span></div>
                  <div class="prac-kv"><span class="prac-kv-label aim">Technique</span><span class="prac-blur-val">${escapeHtml(m.technique)}</span></div>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    ` : '';

    root.innerHTML = `
      <div id="summaryContentWrap" class="${summaryBlurMode ? 'blur-active' : ''} ${hlActive ? 'sum-hl-mode' : ''}">
        <div class="summary-hero">
          <div>
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;flex-wrap:wrap;">
              <span class="tier-pill t1">🔥 ${sec.surveyHits}× in 2023 Practical Survey</span>
              <span style="font-size:12px;color:var(--text-muted);">${escapeHtml(sec.regionLabel)} · Hands-On Only (Anatomy Fluff Skipped)</span>
            </div>
            <h1 style="font-size:20px;font-weight:800;letter-spacing:-0.3px;">${escapeHtml(sec.num)} — ${escapeHtml(sec.shortTitle)} Practical</h1>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <div class="sum-hl-bar">
              <button id="btnSumHighlight" class="tb-btn ${hlActive ? 'active' : ''}" title="Highlight mode — click any card or trap (Shortcut: H)">
                ${hlActive ? '🖍️ Highlight: ON' : '🖍️ Highlight'}
              </button>
              <div id="sumHlSwatches" class="hl-swatches ${hlActive ? '' : 'hidden'}">
                ${['yellow', 'green', 'pink', 'blue'].map(c => `<button class="hl-swatch ${c} ${hlColor === c ? 'active' : ''}" data-sum-hl-color="${c}" title="${c[0].toUpperCase() + c.slice(1)} highlighter" aria-label="${c}"></button>`).join('')}
              </div>
            </div>
            <button id="btnToggleBlur" class="tb-btn ${summaryBlurMode ? 'active' : ''}" title="Blur aims, positive signs, ROM goals & locations for instant self-testing">
              ${summaryBlurMode ? '👁️ Blur: ON (Tap)' : '👁️ Recall Blur'}
            </button>
            <div class="mastery-pills">
              ${['red', 'yellow', 'green'].map(lvl => `
                <button class="m-pill ${lvl} ${ss.mastery === lvl ? 'active' : ''}" data-sum-m="${lvl}">
                  ${lvl === 'red' ? 'Red' : lvl === 'yellow' ? 'Yellow' : 'Green'}
                </button>
              `).join('')}
            </div>
            <button id="btnSumToAnki" class="anki-toggle-btn">⚡ Drill ${(sec.cards || []).length} Cards</button>
          </div>
        </div>

        ${videosHtml}
        ${trapsHtml}
        ${testsHtml}
        ${mobsHtml}
        ${palpHtml}

        <div style="display:flex;justify-content:space-between;align-items:center;padding-top:8px;flex-wrap:wrap;gap:10px;">
          <button id="btnSumBackPdf" class="tb-btn" style="padding:9px 14px;">← Open PDF at Practical (Sl. ${sec.practicalStartSlide})</button>
          <button id="btnSumBottomAnki" class="btn-primary">Start Active Recall (${(sec.cards || []).length} Practical Anki Cards) →</button>
        </div>
      </div>
    `;

    document.getElementById('btnToggleVidDrawer').addEventListener('click', () => {
      openVideoDrawers[sec.id] = !openVideoDrawers[sec.id];
      renderSummary();
    });
    root.querySelectorAll('[data-vid-toggle]').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = `${sec.id}:${btn.dataset.vidToggle}`;
        activeInlineEmbeds[key] = !activeInlineEmbeds[key];
        renderSummary();
      });
    });

    document.getElementById('btnSumHighlight').addEventListener('click', () => {
      hlActive = !hlActive;
      hlEraser = false;
      syncSummaryHlUI();
      syncPdfHlToolbarUI();
    });
    root.querySelectorAll('[data-sum-hl-color]').forEach(sw => {
      sw.addEventListener('click', () => {
        hlColor = sw.dataset.sumHlColor;
        hlActive = true;
        hlEraser = false;
        syncSummaryHlUI();
        syncPdfHlToolbarUI();
      });
    });
    root.querySelectorAll('[data-shl-key]').forEach(el => {
      el.addEventListener('click', () => {
        if (!hlActive) return;
        const key = el.dataset.shlKey;
        ensureHighlightsState();
        if (!state.summaryHighlights[sec.id]) state.summaryHighlights[sec.id] = {};
        if (!state.summaryHighlightsMeta[sec.id]) state.summaryHighlightsMeta[sec.id] = {};
        const cur = state.summaryHighlights[sec.id][key];
        el.classList.remove('sum-hl-yellow', 'sum-hl-green', 'sum-hl-pink', 'sum-hl-blue');
        if (cur === hlColor) delete state.summaryHighlights[sec.id][key];
        else {
          state.summaryHighlights[sec.id][key] = hlColor;
          el.classList.add(`sum-hl-${hlColor}`);
        }
        state.summaryHighlightsMeta[sec.id][key] = Date.now();
        scheduleSave();
      });
    });

    document.getElementById('btnToggleBlur').addEventListener('click', () => {
      summaryBlurMode = !summaryBlurMode;
      renderSummary();
    });
    root.querySelectorAll('.prac-blur-val').forEach(el => {
      el.addEventListener('click', () => {
        if (summaryBlurMode && !hlActive) el.classList.toggle('revealed');
      });
    });
    root.querySelectorAll('[data-sum-m]').forEach(btn => {
      btn.addEventListener('click', () => setMastery(sec.id, btn.dataset.sumM));
    });
    const goAnki = () => {
      state.ankiScope = 'section';
      state.ankiMode = 'due';
      currentCard = null;
      answerRevealed = false;
      switchTab('anki');
    };
    document.getElementById('btnSumToAnki').addEventListener('click', goAnki);
    document.getElementById('btnSumBottomAnki').addEventListener('click', goAnki);
    document.getElementById('btnSumBackPdf').addEventListener('click', () => {
      pendingJumpSlide = sec.practicalStartSlide || 1;
      switchTab('reader');
    });
  }

  // ==================== TAB 4: 2023 SURVEY-WEIGHTED ANKI & SPINNER (NO MCQ) ====================
  function sortCardsByFreq(cards) {
    return cards.slice().sort((a, b) =>
      ((b.surveyHits || 0) - (a.surveyHits || 0)) || ((b.weight || 1) - (a.weight || 1))
    );
  }

  function pickByRealExamFreq(candidates, excludeCardId) {
    if (!candidates.length) return null;
    if (candidates.length === 1) return candidates[0];
    const weights = candidates.map(c => {
      if (excludeCardId && c.id === excludeCardId) return 0;
      const hits = Number(c.surveyHits) || 0;
      // Direct real-exam frequency: survey hits use exact appearance count;
      // 0-hit syllabus cards get a small tail weight (0.25) so survey cards match real exam odds.
      return hits > 0 ? hits : 0.25;
    });
    const total = weights.reduce((a, b) => a + b, 0);
    if (total <= 0) return candidates[0];
    let r = Math.random() * total;
    for (let i = 0; i < candidates.length; i++) {
      r -= weights[i];
      if (r <= 0) return candidates[i];
    }
    return candidates[candidates.length - 1];
  }

  function renderHitBadge(card, verbose = false) {
    const h = Number(card.surveyHits) || 0;
    if (h > 0) {
      return `<span class="survey-hit-badge" title="Appeared ${h} time${h === 1 ? '' : 's'} in the 106-station practical survey">${verbose ? `🔥 Appeared ${h}× in practical` : `🔥 ${h}× practical`}</span>`;
    }
    return `<span class="survey-hit-zero" title="Not directly reported in the 106-station practical survey (syllabus item)">0× in survey</span>`;
  }

  function getActiveCardPool() {
    if (state.ankiScope === 'section') {
      const sec = SEC_MAP[state.activeSecId] || SECTIONS[0];
      return sortCardsByFreq(sec ? (sec.cards || []).map(c => ({ ...c, secId: sec.id })) : []);
    }
    if (state.ankiScope === 'survey') return sortCardsByFreq(ALL_CARDS.filter(c => (c.surveyHits || 0) > 0));
    if (state.ankiScope === 'palpation') return sortCardsByFreq(ALL_CARDS.filter(c => c.category === 'palpation'));
    if (state.ankiScope === 'test') return sortCardsByFreq(ALL_CARDS.filter(c => c.category === 'test'));
    if (state.ankiScope === 'mobilization') return sortCardsByFreq(ALL_CARDS.filter(c => c.category === 'mobilization'));
    return sortCardsByFreq(ALL_CARDS);
  }

  function pickNextCard(forceSpin = false) {
    const pool = getActiveCardPool();
    if (!pool.length) { currentCard = null; return; }
    const now = Date.now();
    const isSingleSection = state.ankiScope === 'section';

    if (state.ankiMode === 'spinner' || forceSpin) {
      currentCard = pickByRealExamFreq(pool, currentCard && currentCard.id);
      answerRevealed = false;
      return;
    }

    const overdue = pool.filter(c => state.cards[c.id] && state.cards[c.id].dueAt <= now)
      .sort((a, b) => isSingleSection
        ? (((b.surveyHits || 0) - (a.surveyHits || 0)) || (state.cards[a.id].dueAt - state.cards[b.id].dueAt))
        : (state.cards[a.id].dueAt - state.cards[b.id].dueAt));
    if (overdue.length) { currentCard = overdue[0]; answerRevealed = false; return; }

    const unseen = pool.filter(c => !state.cards[c.id]);
    if (unseen.length) {
      // In-section: strictly most frequent first; All-hits/cross-section: real exam frequency odds
      currentCard = isSingleSection
        ? sortCardsByFreq(unseen)[0]
        : pickByRealExamFreq(unseen, currentCard && currentCard.id);
      answerRevealed = false;
      return;
    }

    currentCard = null;
    answerRevealed = false;
  }

  function rateCurrentCard(rating) {
    if (!currentCard) return;
    const now = Date.now();
    const cs = getCardState(currentCard.id);
    const next = computeNextSchedule(cs, rating);
    state.cards[currentCard.id] = {
      reps: next.reps,
      ease: next.ease,
      intervalMs: next.intervalMs,
      dueAt: now + next.intervalMs,
      lastRating: rating,
      reviews: (cs.reviews || 0) + 1,
      ts: now
    };
    sessionCount += 1;

    const sec = SEC_MAP[currentCard.secId];
    if (sec) {
      const ss = getSecState(sec.id);
      const secCards = sec.cards || [];
      const allMastered = secCards.length > 0 && secCards.every(c => isCardMastered(c.id));
      if (allMastered && ss.mastery !== 'green') { ss.mastery = 'green'; ss.masteryTs = now; }
      else if (ss.mastery === 'none') { ss.mastery = rating <= 2 ? 'red' : 'yellow'; ss.masteryTs = now; }
    }

    scheduleSave();
    pickNextCard(state.ankiMode === 'spinner');
    renderSidebar();
    updateTopbar();
    renderAnki();
  }

  function unmasterCard(cardId) {
    const cs = state.cards[cardId];
    if (!cs) return;
    const now = Date.now();
    cs.lastRating = 1;
    cs.intervalMs = 0;
    cs.dueAt = now;
    cs.ts = now;
    const card = ALL_CARDS.find(c => c.id === cardId);
    if (card && SEC_MAP[card.secId]) {
      const ss = getSecState(card.secId);
      if (ss.mastery === 'green') { ss.mastery = 'yellow'; ss.masteryTs = now; }
    }
    scheduleSave();
    renderSidebar();
    updateTopbar();
    renderAnki();
  }

  function catLabel(cat) {
    if (cat === 'palpation') return '📍 Palpation';
    if (cat === 'test') return '🧪 Special Test';
    return '👐 Mobilization / MET';
  }

  function renderAnki() {
    const root = document.getElementById('ankiRoot');
    const sec = SEC_MAP[state.activeSecId] || SECTIONS[0];
    const secPool = sortCardsByFreq(sec ? (sec.cards || []).map(c => ({ ...c, secId: sec.id })) : []);
    const surveyPool = sortCardsByFreq(ALL_CARDS.filter(c => (c.surveyHits || 0) > 0));
    const palpPool = sortCardsByFreq(ALL_CARDS.filter(c => c.category === 'palpation'));
    const testPool = sortCardsByFreq(ALL_CARDS.filter(c => c.category === 'test'));
    const mobPool = sortCardsByFreq(ALL_CARDS.filter(c => c.category === 'mobilization'));
    const pool = getActiveCardPool();
    const now = Date.now();
    const dueCount = pool.filter(c => isCardDue(c.id, now)).length;
    const masteredPool = pool.filter(c => isCardMastered(c.id));
    const masteredCount = masteredPool.length;

    const scopeSubtitle = {
      section: sec ? `${escapeHtml(sec.num)} — ${escapeHtml(sec.shortTitle)}` : 'Section',
      all: `All ${SECTIONS.length} Practical Sections`,
      survey: `🔥 2023 Practical Survey Hotspots (${surveyPool.length} cards)`,
      palpation: `📍 Palpation Landmarks Across All 9 Sections`,
      test: `🧪 Special Tests Across All 9 Sections`,
      mobilization: `👐 Mobilization, Traction & MET Across All 9 Sections`
    }[state.ankiScope] || 'All Practical Sections';

    if (state.ankiMode !== 'bank' && state.ankiMode !== 'mastered' && (!currentCard || !pool.some(c => c.id === currentCard.id))) {
      pickNextCard(state.ankiMode === 'spinner');
    }

    let bodyHtml = '';
    if (state.ankiMode === 'mastered') {
      if (!masteredPool.length) {
        bodyHtml = `
          <div class="flashcard" style="align-items:center;justify-content:center;text-align:center;">
            <div>
              <div style="font-size:32px;margin-bottom:8px;">🎯</div>
              <h2 style="font-size:19px;font-weight:800;margin-bottom:6px;">No Mastered Practical Questions Yet</h2>
              <p style="color:var(--text-muted);margin-bottom:18px;max-width:440px;">
                Rate any card <strong>3 · Good</strong> or <strong>4 · Easy</strong> in Spaced Rep or Weighted Spinner and it will appear here.
              </p>
              <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
                <button id="btnMasteredGoSpin" class="btn-primary">🎲 Start 2023 Survey Spinner</button>
                <button id="btnMasteredGoDue" class="tb-btn" style="padding:9px 14px;">⚡ Start Spaced Rep (${dueCount} due)</button>
              </div>
            </div>
          </div>
        `;
      } else {
        const pctM = Math.round((masteredCount / Math.max(1, pool.length)) * 100);
        bodyHtml = `
          <div class="mastered-toolbar">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <span class="mastered-badge">✓ ${masteredCount} of ${pool.length} Mastered (${pctM}%)</span>
              <span style="font-size:12px;color:var(--text-muted);">${scopeSubtitle}</span>
            </div>
            <button id="btnToggleMasteredAns" class="tb-btn ${masteredHideAnswers ? 'active' : ''}">
              ${masteredHideAnswers ? '👁️ Show All Answers' : '🙈 Hide Answers (Self-Test)'}
            </button>
          </div>
          <div class="card-bank-list">
            ${masteredPool.map((c, idx) => {
              const cSec = SEC_MAP[c.secId];
              const cs = state.cards[c.id];
              const ratingLabel = cs && cs.lastRating === 4 ? 'Easy' : 'Good';
              const nextStr = cs && cs.dueAt > now ? `Next in ${formatInterval(cs.dueAt - now)}` : 'Due soon';
              return `
                <div class="bank-item mastered-item">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;">
                    <div class="fc-tags">
                      <span class="fc-tag">#${idx + 1} · ${escapeHtml(cSec.num)} · ${escapeHtml(cSec.shortTitle)}</span>
                      <span class="cat-pill ${c.category}">${catLabel(c.category)}</span>
                      ${renderHitBadge(c, false)}
                      <span class="mastered-pill-sm">✓ ${ratingLabel} · ${cs ? cs.reviews : 1}×</span>
                    </div>
                    <div style="display:flex;align-items:center;gap:8px;">
                      <span style="font-size:11px;color:var(--text-muted);font-weight:600;">${nextStr}</span>
                      <button class="tb-btn btn-requeue" data-unmaster="${c.id}">↺ Re-queue</button>
                    </div>
                  </div>
                  <div class="bank-q">${escapeHtml(c.q)}</div>
                  <div class="bank-a ${masteredHideAnswers ? 'is-blurred-ans' : ''}" data-toggle-ans="${c.id}">${c.a}</div>
                </div>
              `;
            }).join('')}
          </div>
        `;
      }
    } else if (state.ankiMode === 'bank') {
      bodyHtml = `
        <div class="card-bank-list">
          ${pool.map((c, idx) => {
            const cSec = SEC_MAP[c.secId];
            const cs = state.cards[c.id];
            const isM = isCardMastered(c.id);
            const status = !cs ? 'Unseen' : cs.dueAt <= now ? 'Due Now' : `Next in ${formatInterval(cs.dueAt - now)}`;
            return `
              <div class="bank-item ${isM ? 'mastered-item' : ''}">
                <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:5px;flex-wrap:wrap;">
                  <div class="fc-tags">
                    <span class="fc-tag">#${idx + 1} · ${escapeHtml(cSec.num)} · ${escapeHtml(cSec.shortTitle)}</span>
                    <span class="cat-pill ${c.category}">${catLabel(c.category)}</span>
                    ${c.slides ? `<span class="slide-ref-chip">${escapeHtml(c.slides)}</span>` : ''}
                    ${renderHitBadge(c, false)}
                    ${isM ? `<span class="mastered-pill-sm">✓ Mastered</span>` : ''}
                  </div>
                  <span style="font-size:11px;color:var(--text-muted);font-weight:600;">${status}</span>
                </div>
                <div class="bank-q">${escapeHtml(c.q)}</div>
                <div class="bank-a">${c.a}</div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    } else if (!currentCard) {
      const nextDueMs = Math.min(...pool.map(c => (state.cards[c.id]?.dueAt || Infinity) - now));
      bodyHtml = `
        <div class="flashcard" style="align-items:center;justify-content:center;text-align:center;">
          <div>
            <div style="font-size:32px;margin-bottom:8px;">✓</div>
            <h2 style="font-size:19px;font-weight:800;margin-bottom:6px;">All caught up on this practical deck!</h2>
            <p style="color:var(--text-muted);margin-bottom:18px;">
              ${masteredCount}/${pool.length} cards mastered (${scopeSubtitle}).
              ${isFinite(nextDueMs) && nextDueMs > 0 ? `Next spaced review in <strong>${formatInterval(nextDueMs)}</strong>.` : ''}
            </p>
            <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
              <button id="btnSwitchSpinner" class="btn-primary">🎲 Practice with Survey Spinner</button>
              ${masteredCount > 0 ? `<button id="btnSwitchMastered" class="tb-btn" style="padding:9px 14px;">✓ View Mastered (${masteredCount})</button>` : ''}
              ${state.ankiScope === 'section' ? `<button id="btnSwitchAllScope" class="tb-btn" style="padding:9px 14px;">Switch to All 9 Sections</button>` : ''}
            </div>
          </div>
        </div>
      `;
    } else {
      const cSec = SEC_MAP[currentCard.secId];
      const cs = getCardState(currentCard.id);
      bodyHtml = `
        <div id="flashcardBox" class="flashcard">
          <div>
            <div class="fc-meta">
              <div class="fc-tags">
                <span class="fc-tag">${escapeHtml(cSec.num)} · ${escapeHtml(cSec.shortTitle)}</span>
                <span class="cat-pill ${currentCard.category}">${catLabel(currentCard.category)}</span>
                ${currentCard.slides ? `<span class="slide-ref-chip">${escapeHtml(currentCard.slides)}</span>` : ''}
                ${renderHitBadge(currentCard, true)}
              </div>
              <div style="display:flex;align-items:center;gap:8px;">
                ${state.ankiMode === 'spinner' ? `<button id="btnSpinAgain" class="tb-btn active">🎲 Spin Next</button>` : ''}
                <span style="font-size:11.5px;color:var(--text-muted);font-weight:600;">
                  ${cs.reviews ? `Reviewed ${cs.reviews}×` : 'New Card'}
                </span>
              </div>
            </div>
            <div class="fc-question">${escapeHtml(currentCard.q)}</div>
            ${answerRevealed ? `<div class="fc-answer">${currentCard.a}</div>` : ''}
          </div>
          <div class="fc-actions">
            ${!answerRevealed ? `
              <button id="btnReveal" class="btn-reveal">Reveal Answer (Space)</button>
            ` : `
              <div class="rating-row">
                <button class="rate-btn again" data-rate="1"><span class="r-name">1 · Again</span><span class="r-int">${formatInterval(computeNextSchedule(cs, 1).intervalMs)}</span></button>
                <button class="rate-btn hard" data-rate="2"><span class="r-name">2 · Hard</span><span class="r-int">${formatInterval(computeNextSchedule(cs, 2).intervalMs)}</span></button>
                <button class="rate-btn good" data-rate="3"><span class="r-name">3 · Good</span><span class="r-int">${formatInterval(computeNextSchedule(cs, 3).intervalMs)}</span></button>
                <button class="rate-btn easy" data-rate="4"><span class="r-name">4 · Easy</span><span class="r-int">${formatInterval(computeNextSchedule(cs, 4).intervalMs)}</span></button>
              </div>
            `}
          </div>
        </div>
        <div class="kbd-hint">Shortcuts: <kbd>Space</kbd> Reveal &nbsp;·&nbsp; <kbd>1</kbd>–<kbd>4</kbd> Rate &nbsp;·&nbsp; <kbd>A</kbd> Toggle Anki</div>
      `;
    }

    const rollModeHint = state.ankiMode === 'due' && state.ankiScope === 'section'
      ? `<div style="font-size:11.5px;color:var(--text-muted);margin-bottom:10px;font-weight:600;">📋 In-section order: most frequent practical exam cards roll out first.</div>`
      : (state.ankiMode === 'spinner' || (state.ankiMode === 'due' && state.ankiScope !== 'section'))
        ? `<div style="font-size:11.5px;color:var(--text-muted);margin-bottom:10px;font-weight:600;">🎲 Roll chances matched directly to real 106-station practical exam frequency.</div>`
        : '';

    root.innerHTML = `
      <div class="anki-controls">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <div class="seg-group" title="Choose practical deck scope">
            <button class="seg-btn ${state.ankiScope === 'section' ? 'active' : ''}" data-scope="section">This Sec (${sec ? sec.num : ''} · ${secPool.length})</button>
            <button class="seg-btn ${state.ankiScope === 'survey' ? 'active' : ''}" data-scope="survey">🔥 2023 Survey (${surveyPool.length})</button>
            <button class="seg-btn ${state.ankiScope === 'all' ? 'active' : ''}" data-scope="all">All 9 Secs (${ALL_CARDS.length})</button>
            <button class="seg-btn ${state.ankiScope === 'palpation' ? 'active' : ''}" data-scope="palpation">📍 Palp (${palpPool.length})</button>
            <button class="seg-btn ${state.ankiScope === 'test' ? 'active' : ''}" data-scope="test">🧪 Tests (${testPool.length})</button>
            <button class="seg-btn ${state.ankiScope === 'mobilization' ? 'active' : ''}" data-scope="mobilization">👐 Mob (${mobPool.length})</button>
          </div>
          <div class="seg-group" title="Choose study mode">
            <button class="seg-btn ${state.ankiMode === 'due' ? 'active' : ''}" data-mode="due">Spaced Rep (${dueCount} due)</button>
            <button class="seg-btn ${state.ankiMode === 'spinner' ? 'active' : ''}" data-mode="spinner">🎲 Survey Spinner</button>
            <button class="seg-btn ${state.ankiMode === 'mastered' ? 'active' : ''}" data-mode="mastered">✓ Mastered (${masteredCount})</button>
            <button class="seg-btn ${state.ankiMode === 'bank' ? 'active' : ''}" data-mode="bank">All Cards</button>
          </div>
        </div>
        <div style="font-size:12px;color:var(--text-muted);font-weight:600;">
          <button id="btnMasteredStatJump" style="font-size:12px;font-weight:600;color:var(--text-muted);padding:0;">
            Mastered: <strong style="color:var(--green)">${masteredCount}/${pool.length}</strong>
          </button> · Session: <strong>${sessionCount}</strong>
        </div>
      </div>
      ${rollModeHint}
      ${bodyHtml}
    `;

    root.querySelectorAll('[data-scope]').forEach(b => b.addEventListener('click', () => {
      state.ankiScope = b.dataset.scope;
      currentCard = null;
      answerRevealed = false;
      scheduleSave();
      renderAnki();
    }));
    root.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => {
      state.ankiMode = b.dataset.mode;
      currentCard = null;
      answerRevealed = false;
      scheduleSave();
      renderAnki();
    }));

    const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
    bind('btnMasteredStatJump', () => { state.ankiMode = 'mastered'; scheduleSave(); renderAnki(); });
    bind('btnMasteredGoSpin', () => { state.ankiMode = 'spinner'; pickNextCard(true); scheduleSave(); renderAnki(); });
    bind('btnMasteredGoDue', () => { state.ankiMode = 'due'; currentCard = null; scheduleSave(); renderAnki(); });
    bind('btnToggleMasteredAns', () => { masteredHideAnswers = !masteredHideAnswers; renderAnki(); });
    bind('btnReveal', () => { answerRevealed = true; renderAnki(); });
    bind('btnSpinAgain', () => {
      const box = document.getElementById('flashcardBox');
      if (box) box.classList.add('spinning');
      setTimeout(() => { pickNextCard(true); renderAnki(); }, 120);
    });
    bind('btnSwitchSpinner', () => { state.ankiMode = 'spinner'; pickNextCard(true); scheduleSave(); renderAnki(); });
    bind('btnSwitchMastered', () => { state.ankiMode = 'mastered'; scheduleSave(); renderAnki(); });
    bind('btnSwitchAllScope', () => { state.ankiScope = 'all'; currentCard = null; scheduleSave(); renderAnki(); });

    root.querySelectorAll('[data-unmaster]').forEach(b => b.addEventListener('click', () => unmasterCard(b.dataset.unmaster)));
    root.querySelectorAll('[data-toggle-ans]').forEach(el => el.addEventListener('click', () => { if (masteredHideAnswers) el.classList.toggle('is-peeked'); }));
    root.querySelectorAll('[data-rate]').forEach(b => b.addEventListener('click', () => rateCurrentCard(Number(b.dataset.rate))));
  }

  // ==================== MASTER RENDER & EVENTS ====================
  function renderAll() {
    renderSidebar();
    updateTopbar();
    if (state.activeTab === 'hub') renderHub();
    else if (state.activeTab === 'overview') renderPrimer();
    else if (state.activeTab === 'reader') { ensurePdfLoaded(false); refreshAllVisiblePdfHighlights(); }
    else if (state.activeTab === 'summary') renderSummary();
    else if (state.activeTab === 'anki') renderAnki();
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function bindEvents() {
    let pdfResizeTimer = null;
    const schedulePdfRefit = () => {
      if (state.activeTab !== 'reader' || pdfZoomMode !== 'fit' || !pdfDoc) return;
      clearTimeout(pdfResizeTimer);
      pdfResizeTimer = setTimeout(() => rebuildPdfZoom(), 180);
    };
    window.addEventListener('resize', schedulePdfRefit);
    document.getElementById('btnBrandHub').addEventListener('click', () => switchTab('hub'));
    document.getElementById('btnToggleSidebar').addEventListener('click', () => { document.getElementById('sidebar').classList.toggle('collapsed'); schedulePdfRefit(); });
    document.getElementById('btnCollapseSidebar').addEventListener('click', () => { document.getElementById('sidebar').classList.add('collapsed'); schedulePdfRefit(); });

    document.getElementById('sidebarSearch').addEventListener('input', e => { sidebarQuery = e.target.value; renderSidebar(); });
    document.querySelectorAll('.sidebar-filters .chip-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        sidebarFilter = btn.dataset.filter;
        document.querySelectorAll('.sidebar-filters .chip-btn').forEach(b => b.classList.toggle('active', b === btn));
        renderSidebar();
      });
    });

    document.querySelectorAll('.tab-btn').forEach(btn => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
    document.getElementById('btnSidebarSync').addEventListener('click', openSyncModal);
    document.getElementById('btnTheme').addEventListener('click', toggleTheme);
    document.getElementById('btnExport').addEventListener('click', exportBackup);
    document.getElementById('btnImport').addEventListener('click', () => document.getElementById('importInput').click());
    document.getElementById('importInput').addEventListener('change', e => { importBackup(e.target.files[0]); e.target.value = ''; });

    const scrollArea = document.getElementById('pdfScrollArea');
    scrollArea.addEventListener('scroll', () => {
      if (pdfScrollRaf) return;
      pdfScrollRaf = requestAnimationFrame(() => { pdfScrollRaf = null; updatePdfScrollMetrics(true); });
    }, { passive: true });

    document.getElementById('btnPrevPage').addEventListener('click', () => jumpToPdfSlot((Number(document.getElementById('pageJumpInput').value) || 1) - 1));
    document.getElementById('btnNextPage').addEventListener('click', () => jumpToPdfSlot((Number(document.getElementById('pageJumpInput').value) || 1) + 1));
    document.getElementById('pageJumpInput').addEventListener('change', e => jumpToPdfSlot(e.target.value));
    document.getElementById('btnJumpPractical').addEventListener('click', () => {
      const sec = SEC_MAP[state.activeSecId];
      if (sec) jumpToPdfSlot(sec.practicalStartSlide || 1, true);
    });
    document.getElementById('btnFitWidth').addEventListener('click', () => { pdfZoomMode = 'fit'; rebuildPdfZoom(); });
    document.getElementById('btnZoomIn').addEventListener('click', () => { pdfManualScale = Math.min(2.4, (pdfZoomMode === 'fit' ? getTargetPdfScale() : pdfManualScale) + 0.15); pdfZoomMode = 'manual'; rebuildPdfZoom(); });
    document.getElementById('btnZoomOut').addEventListener('click', () => { pdfManualScale = Math.max(0.5, (pdfZoomMode === 'fit' ? getTargetPdfScale() : pdfManualScale) - 0.15); pdfZoomMode = 'manual'; rebuildPdfZoom(); });
    document.getElementById('btnReaderToSummary').addEventListener('click', () => switchTab('summary'));

    // PDF Highlighter
    bindPdfHighlighterPointerEvents();
    const btnPdfHl = document.getElementById('btnPdfHighlight');
    btnPdfHl.addEventListener('mousedown', e => e.preventDefault());
    btnPdfHl.addEventListener('click', () => {
      if (highlightPdfSelection()) return;
      hlActive = !hlActive;
      hlEraser = false;
      syncPdfHlToolbarUI();
      syncSummaryHlUI();
    });
    document.querySelectorAll('#pdfHlTools [data-hl-color]').forEach(sw => {
      sw.addEventListener('mousedown', e => e.preventDefault());
      sw.addEventListener('click', () => {
        hlColor = sw.dataset.hlColor;
        hlActive = true;
        hlEraser = false;
        if (!highlightPdfSelection()) { syncPdfHlToolbarUI(); syncSummaryHlUI(); }
      });
    });
    document.getElementById('btnPdfHlEraser').addEventListener('click', () => { hlActive = true; hlEraser = !hlEraser; syncPdfHlToolbarUI(); });
    document.getElementById('btnPdfHlUndo').addEventListener('click', undoLastPdfHighlight);
    syncPdfHlToolbarUI();

    // Focus Timer
    const pillBtn = document.getElementById('btnTimerPill');
    const pop = document.getElementById('timerPopover');
    pillBtn.addEventListener('click', e => { e.stopPropagation(); pop.classList.toggle('hidden'); updateTimerUI(); });
    pop.addEventListener('click', e => e.stopPropagation());
    document.addEventListener('click', () => pop.classList.add('hidden'));
    pop.querySelectorAll('.tp-preset').forEach(btn => btn.addEventListener('click', () => setTimerPreset(btn.dataset.preset)));
    document.getElementById('btnTimerStartPause').addEventListener('click', toggleTimerStartPause);
    document.getElementById('btnTimerAdd5').addEventListener('click', addTimer5Min);
    document.getElementById('btnTimerReset').addEventListener('click', resetTimer);
    document.getElementById('chkTimerLock').addEventListener('change', e => { ensureTimerState().warnOnSwitch = e.target.checked; scheduleSave(); });

    // Cloud Sync Modal
    const syncModal = document.getElementById('syncModal');
    const syncCodeInp = document.getElementById('syncCodeInput');
    document.getElementById('btnCloseSyncModal').addEventListener('click', closeSyncModal);
    syncModal.addEventListener('click', e => { if (e.target === syncModal) closeSyncModal(); });
    const handleSyncConnect = () => {
      if (!window.PTCloudSync) return;
      const clean = window.PTCloudSync.normalizeKey(syncCodeInp.value);
      if (clean.length < 4) {
        lastCloudError = 'Sync Code must be at least 4 characters.';
        const mErr = document.getElementById('syncModalError');
        if (mErr) { mErr.textContent = lastCloudError; mErr.classList.remove('hidden'); }
        return;
      }
      const prevKey = window.PTCloudSync.getSyncKey();
      window.PTCloudSync.setSyncKey(clean);
      syncCodeInp.value = clean;
      lastCloudError = '';
      if (clean !== prevKey) lastCloudPullAt = 0;
      syncRetryAttempt = 0;
      requestCloudSync({ reason: 'connect', pullFirst: true, adoptRemoteUi: !hasMeaningfulProgress(state) });
    };
    document.getElementById('btnSyncConnect').addEventListener('click', handleSyncConnect);
    syncCodeInp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); handleSyncConnect(); } });
    document.getElementById('btnSyncNow').addEventListener('click', () => {
      syncRetryAttempt = 0;
      requestCloudSync({ reason: 'manual', pullFirst: true, forcePull: true });
    });
    document.getElementById('btnSyncDisconnect').addEventListener('click', () => {
      if (!window.PTCloudSync) return;
      window.PTCloudSync.setSyncKey('');
      clearTimeout(cloudSaveTimer);
      clearTimeout(syncRetryTimer);
      setSyncDirty(false);
      syncStatus = 'off';
      lastCloudError = '';
      lastCloudPullAt = 0;
      syncCodeInp.value = '';
      updateSyncUI();
    });

    // Lifecycle Sync Guards
    window.addEventListener('online', () => {
      syncRetryAttempt = 0;
      if (window.PTCloudSync && window.PTCloudSync.getSyncKey()) requestCloudSync({ reason: 'online', pullFirst: true });
      else updateSyncUI();
    });
    window.addEventListener('offline', () => {
      if (window.PTCloudSync && window.PTCloudSync.getSyncKey()) { syncStatus = 'offline'; updateSyncUI(); }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushCloudSyncKeepalive();
      else if (document.visibilityState === 'visible' && window.PTCloudSync && window.PTCloudSync.getSyncKey() && (syncDirty || Date.now() - lastCloudPullAt > 15000)) {
        requestCloudSync({ reason: 'resume', pullFirst: true });
      }
    });
    window.addEventListener('pagehide', () => flushCloudSyncKeepalive());
    window.addEventListener('storage', (e) => {
      if (e.key === STORAGE_KEY && e.newValue && !isWritingLocalStorage) {
        try {
          const other = JSON.parse(e.newValue);
          if (other && typeof other === 'object') {
            const beforeFp = getProgressFingerprint(state);
            state = mergeStates(state, other, { adoptRemoteUi: false });
            if (getProgressFingerprint(state) !== beforeFp) { applyTheme(); renderAll(); }
          }
        } catch (_) {}
      } else if (e.key === 'pt_study_sync_key_v1') {
        lastCloudPullAt = 0;
        updateSyncUI();
        if (window.PTCloudSync && window.PTCloudSync.getSyncKey()) requestCloudSync({ reason: 'key_sync', pullFirst: true });
      }
    });

    // Keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() === 'a') { e.preventDefault(); toggleQuickAnki(); return; }
      if (e.key.toLowerCase() === 't') { e.preventDefault(); pop.classList.toggle('hidden'); updateTimerUI(); return; }
      if (e.key.toLowerCase() === 'h' && (state.activeTab === 'reader' || state.activeTab === 'summary')) {
        e.preventDefault();
        if (state.activeTab === 'reader' && highlightPdfSelection()) return;
        hlActive = !hlActive;
        hlEraser = false;
        syncPdfHlToolbarUI();
        syncSummaryHlUI();
        return;
      }
      if (e.key === 'Escape') {
        if (!syncModal.classList.contains('hidden')) { closeSyncModal(); return; }
        if (!pop.classList.contains('hidden')) { pop.classList.add('hidden'); return; }
        if (hlActive) { hlActive = false; hlEraser = false; syncPdfHlToolbarUI(); syncSummaryHlUI(); return; }
      }
      if (state.activeTab === 'anki' && state.ankiMode !== 'bank' && state.ankiMode !== 'mastered' && currentCard) {
        if (e.code === 'Space') { e.preventDefault(); if (!answerRevealed) { answerRevealed = true; renderAnki(); } }
        else if (answerRevealed && ['1', '2', '3', '4'].includes(e.key)) { e.preventDefault(); rateCurrentCard(Number(e.key)); }
      } else if (state.activeTab === 'reader') {
        const cur = Number(document.getElementById('pageJumpInput').value) || 1;
        if (e.key === '[') { e.preventDefault(); jumpToPdfSlot(cur - 1); }
        if (e.key === ']') { e.preventDefault(); jumpToPdfSlot(cur + 1); }
      }
    });
  }

  // ==================== FOCUS TIMER ENGINE (IN-PLACE SAFE) ====================
  let timerInterval = null;
  let timerLastSaveSec = 0;
  let lastChimeAt = 0;

  function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function ensureTimerState() {
    const def = defaultState().timer;
    if (!state.timer || typeof state.timer !== 'object') {
      state.timer = def;
    } else {
      for (const k of Object.keys(def)) {
        if (state.timer[k] === undefined) state.timer[k] = def[k];
      }
      if (!state.timer.daily || typeof state.timer.daily !== 'object') state.timer.daily = {};
    }
    if (!Number.isFinite(state.timer.remainingMs) || state.timer.remainingMs < 0) {
      state.timer.remainingMs = (state.timer.presetMin || 25) * 60 * 1000;
    }
    if (!Number.isFinite(state.timer.elapsedMs) || state.timer.elapsedMs < 0) state.timer.elapsedMs = 0;
    return state.timer;
  }

  function formatMMSS(ms, isCountdown = false) {
    const safeMs = Math.max(0, Number(ms) || 0);
    const totalSec = isCountdown ? Math.ceil(safeMs / 1000) : Math.floor(safeMs / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function formatMins(sec) {
    const m = Math.floor((sec || 0) / 60);
    return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  function playDoneChime() {
    const now = Date.now();
    if (now - lastChimeAt < 5000) return;
    lastChimeAt = now;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      [523.25, 659.25, 783.99].forEach((f, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = f;
        gain.gain.setValueAtTime(0.001, ctx.currentTime + idx * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.14, ctx.currentTime + idx * 0.14 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + idx * 0.14 + 0.5);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + idx * 0.14);
        osc.stop(ctx.currentTime + idx * 0.14 + 0.55);
      });
      setTimeout(() => { try { ctx.close(); } catch (_) {} }, 1000);
    } catch (_) {}
  }

  function flushTimerLog(now = Date.now()) {
    const t = ensureTimerState();
    if (!t.running || !t.startedAt) return;
    const deltaSec = Math.max(0, Math.floor((now - t.startedAt) / 1000));
    if (deltaSec <= 0) return;
    const cappedSec = Math.min(deltaSec, 3 * 3600);
    const dk = todayKey();
    t.daily[dk] = (t.daily[dk] || 0) + cappedSec;
    if (t.lockedSecId && SEC_MAP[t.lockedSecId]) {
      const ss = getSecState(t.lockedSecId);
      ss.studySec = (ss.studySec || 0) + cappedSec;
    }
    t.startedAt = now;
  }

  function tickTimer() {
    const t = ensureTimerState();
    if (t.running) {
      const now = Date.now();
      if (t.mode === 'down') {
        if (!t.endsAt || t.endsAt <= 0) t.endsAt = now + Math.max(1000, t.remainingMs || (t.presetMin || 25) * 60 * 1000);
        if (now >= t.endsAt) {
          flushTimerLog(t.endsAt);
          t.running = false; t.done = true; t.remainingMs = 0; t.startedAt = 0; t.endsAt = 0; t.lastResumeAt = 0;
          scheduleSave();
          playDoneChime();
          const pop = document.getElementById('timerPopover');
          if (pop) pop.classList.remove('hidden');
        } else {
          t.remainingMs = Math.max(0, t.endsAt - now);
          const secNow = Math.floor(now / 1000);
          if (secNow - timerLastSaveSec >= 15) {
            flushTimerLog(now);
            timerLastSaveSec = secNow;
            state.updatedAt = now;
            writeStateLocal();
          }
        }
      } else {
        if (!t.lastResumeAt) t.lastResumeAt = now;
        const secNow = Math.floor(now / 1000);
        if (secNow - timerLastSaveSec >= 15) {
          flushTimerLog(now);
          t.elapsedMs = Math.max(0, t.elapsedMs + (now - t.lastResumeAt));
          t.lastResumeAt = now;
          timerLastSaveSec = secNow;
          state.updatedAt = now;
          writeStateLocal();
        }
      }
    }
    updateTimerUI();
  }

  function setTimerPreset(preset) {
    const t = ensureTimerState();
    if (t.running) flushTimerLog();
    t.running = false; t.done = false; t.startedAt = 0; t.endsAt = 0; t.lastResumeAt = 0; t.lockedSecId = null;
    if (preset === 'up') { t.mode = 'up'; t.elapsedMs = 0; }
    else { const mins = Number(preset) || 25; t.mode = 'down'; t.presetMin = mins; t.remainingMs = mins * 60 * 1000; }
    scheduleSave();
    updateTimerUI();
  }

  function toggleTimerStartPause() {
    const t = ensureTimerState();
    const now = Date.now();
    if (t.running) {
      flushTimerLog(now);
      if (t.mode === 'down') t.remainingMs = Math.max(0, t.endsAt - now);
      else t.elapsedMs = Math.max(0, t.elapsedMs + (now - (t.lastResumeAt || now)));
      t.running = false; t.startedAt = 0; t.endsAt = 0; t.lastResumeAt = 0;
    } else {
      if (t.mode === 'down' && (t.done || t.remainingMs <= 0)) t.remainingMs = (t.presetMin || 25) * 60 * 1000;
      t.done = false; t.running = true; t.startedAt = now; t.lastResumeAt = now;
      t.lockedSecId = state.activeSecId || t.lockedSecId;
      if (t.mode === 'down') t.endsAt = now + t.remainingMs;
      timerLastSaveSec = Math.floor(now / 1000);
    }
    scheduleSave();
    updateTimerUI();
  }

  function addTimer5Min() {
    const t = ensureTimerState();
    if (t.mode === 'up') return;
    const add = 5 * 60 * 1000;
    const wasDone = t.done;
    t.done = false;
    if (t.running) { t.endsAt += add; t.remainingMs = Math.max(0, t.endsAt - Date.now()); }
    else if (wasDone || t.remainingMs <= 0) {
      const now = Date.now();
      t.remainingMs = add; t.running = true; t.startedAt = now; t.lastResumeAt = now; t.endsAt = now + add;
      t.lockedSecId = state.activeSecId || t.lockedSecId;
      timerLastSaveSec = Math.floor(now / 1000);
    } else { t.remainingMs += add; }
    scheduleSave();
    updateTimerUI();
  }

  function resetTimer() {
    const t = ensureTimerState();
    if (t.running) flushTimerLog();
    t.running = false; t.done = false; t.startedAt = 0; t.endsAt = 0; t.lastResumeAt = 0; t.lockedSecId = null;
    if (t.mode === 'down') t.remainingMs = (t.presetMin || 25) * 60 * 1000;
    else t.elapsedMs = 0;
    scheduleSave();
    updateTimerUI();
  }

  function updateTimerUI() {
    const t = ensureTimerState();
    const now = Date.now();
    const isDown = t.mode === 'down';
    const showMs = isDown
      ? (t.running ? Math.max(0, t.endsAt - now) : t.remainingMs)
      : (t.running ? t.elapsedMs + Math.max(0, now - (t.lastResumeAt || now)) : t.elapsedMs);
    const txt = formatMMSS(showMs, isDown);
    const pill = document.getElementById('btnTimerPill');
    const disp = document.getElementById('timerDisplay');
    const big = document.getElementById('tpBigTime');
    const btnMain = document.getElementById('btnTimerStartPause');
    const btnAdd5 = document.getElementById('btnTimerAdd5');
    const lecTag = document.getElementById('tpLecTag');
    const chk = document.getElementById('chkTimerLock');

    if (disp && disp.textContent !== txt) disp.textContent = txt;
    const bigTxt = t.done ? '00:00' : txt;
    if (big && big.textContent !== bigTxt) big.textContent = bigTxt;
    if (pill) { pill.classList.toggle('running', Boolean(t.running)); pill.classList.toggle('done', Boolean(t.done)); }
    if (btnMain) btnMain.textContent = t.running ? 'Pause' : t.done ? 'Restart' : 'Start';
    if (btnAdd5) btnAdd5.classList.toggle('hidden', !isDown);
    if (chk) chk.checked = Boolean(t.warnOnSwitch);
    if (lecTag) {
      const s = t.lockedSecId ? SEC_MAP[t.lockedSecId] : SEC_MAP[state.activeSecId];
      lecTag.textContent = t.done ? 'Done' : (s ? s.num : 'Ready');
    }
    document.querySelectorAll('.tp-preset').forEach(b => {
      const isUp = b.dataset.preset === 'up';
      b.classList.toggle('active', (!isDown && isUp) || (isDown && !isUp && Number(b.dataset.preset) === t.presetMin));
    });
    const liveDeltaSec = (t.running && t.startedAt) ? Math.min(3 * 3600, Math.max(0, Math.floor((now - t.startedAt) / 1000))) : 0;
    const todaySec = (t.daily[todayKey()] || 0) + liveDeltaSec;
    const activeSs = state.activeSecId ? getSecState(state.activeSecId) : null;
    const secSec = (activeSs ? activeSs.studySec || 0 : 0) + ((t.running && t.lockedSecId === state.activeSecId) ? liveDeltaSec : 0);
    const elToday = document.getElementById('tpTodayMin');
    const elSec = document.getElementById('tpLecMin');
    if (elToday) elToday.textContent = formatMins(todaySec);
    if (elSec) elSec.textContent = formatMins(secSec);
  }

  function startTimerLoop() {
    if (timerInterval) clearInterval(timerInterval);
    const t = ensureTimerState();
    const now = Date.now();
    timerLastSaveSec = Math.floor(now / 1000);
    if (t.running && t.mode === 'down' && t.endsAt && now - t.endsAt > 60000) {
      t.running = false; t.done = false; t.remainingMs = (t.presetMin || 25) * 60 * 1000;
      t.startedAt = 0; t.endsAt = 0; t.lastResumeAt = 0;
      writeStateLocal();
    }
    updateTimerUI();
    timerInterval = setInterval(tickTimer, 250);
  }

  window.PTPracticalMerge = { mergeStates, normalizeState, hasMeaningfulProgress };

  // ==================== BOOT ====================
  loadLocal();
  applyTheme();
  bindEvents();
  switchTab(state.activeTab || 'hub');
  renderSidebar();
  updateSyncUI();
  startTimerLoop();
  requestCloudSync({ reason: 'boot', pullFirst: true });
})();
