(() => {
  'use strict';

  const LECTURES = window.PT_ORTHO_LECTURES || [];
  const LEC_MAP = Object.fromEntries(LECTURES.map(l => [l.id, l]));
  const ALL_CARDS = LECTURES.flatMap(l => l.cards.map(c => ({ ...c, lecId: l.id })));
  const MCQS = window.PT_ORTHO_MCQS || {};

  const STORAGE_KEY = 'pt_ortho_hub_v1';
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;

  const ORAL_DATE = new Date('2027-01-03T09:00:00+02:00');
  const WRITTEN_DATE = new Date('2027-01-10T12:00:00+02:00');

  // ==================== STATE ====================
  let state = defaultState();
  let serverOnline = false;
  let saveTimer = null;

  // Ephemeral UI state
  let sidebarFilter = 'all';
  let sidebarQuery = '';
  let currentCard = null;
  let answerRevealed = false;
  let sessionCount = 0;
  let summaryBlurMode = false;
  let mcqRevealedMap = {}; // modeKey -> boolean (Show Answers without faking score!)
  let masteredHideAnswers = false; // Toggle answer visibility in Mastered sub-page

  // Highlighter ephemeral UI state (shared color across PDF Reader & Summary)
  let hlActive = false;
  let hlColor = 'yellow';
  let hlEraser = false;
  let hlDrag = null;

  // PDF viewer ephemeral state
  let pdfDoc = null;          // PDF.js doc (fallback) OR { mode: 'server', numPages, width, height, relPath }
  let pdfLoadSeq = 0;
  let pdfLoadedLecId = null;
  let pdfRenderedSliceKey = '';
  let pdfActiveSlideNums = []; // e.g. [10,11,...,27,44,...,50,57] or [1..N]
  let pdfZoomMode = 'fit';
  let pdfManualScale = 1.15;
  let pdfBaseWidth = 960;
  let pdfObserver = null;
  let pdfRendering = new Set();
  let pdfRendered = new Set();
  let pdfScrollRaf = null;
  let pdfRestoringScroll = false;

  function defaultState() {
    return {
      version: 5,
      updatedAt: 0,
      theme: 'light',
      examMode: 'oral',            // 'oral' (16 Official Oral Lecs) | 'final' (All 25 Written Final Lecs)
      readerOralSlidesOnly: true,  // In Oral mode, filter PDFs to assigned oral slides (Dina & Sahar)
      activeLecId: LECTURES.find(l => l.oral2027 && l.oral2027.included)?.id || (LECTURES[0] ? LECTURES[0].id : null),
      activeTab: 'hub',
      prevNonAnkiTab: 'overview',
      ankiScope: 'lecture',
      ankiMode: 'due',
      lectures: {},
      cards: {},
      pdfHighlights: {},
      summaryHighlights: {},
      timer: {
        mode: 'down',
        presetMin: 25,
        running: false,
        remainingMs: 25 * 60 * 1000,
        elapsedMs: 0,
        startedAt: 0,
        endsAt: 0,
        lockedLecId: null,
        done: false,
        warnOnSwitch: false,
        daily: {}
      }
    };
  }

  function ensureHighlightsState() {
    if (!state.pdfHighlights || typeof state.pdfHighlights !== 'object') state.pdfHighlights = {};
    if (!state.summaryHighlights || typeof state.summaryHighlights !== 'object') state.summaryHighlights = {};
  }

  function getLecState(id) {
    if (!state.lectures[id]) {
      state.lectures[id] = { mastery: 'none', readPct: 0, maxPct: 0, lastPage: 1, scrollTop: 0, studySec: 0 };
    }
    if (typeof state.lectures[id].studySec !== 'number') state.lectures[id].studySec = 0;
    return state.lectures[id];
  }

  function getCardState(id) {
    return state.cards[id] || { reps: 0, ease: 2.3, intervalMs: 0, dueAt: 0, lastRating: null, reviews: 0 };
  }

  // ==================== OFFICIAL ORAL VS WRITTEN HELPERS ====================
  function isOralIncluded(lec) {
    return Boolean(lec && lec.oral2027 && lec.oral2027.included);
  }

  function getScopeLectures() {
    return state.examMode === 'oral' ? LECTURES.filter(isOralIncluded) : LECTURES;
  }

  function getEligibleCardsForLecture(lec) {
    if (!lec) return [];
    if (state.examMode === 'oral') {
      if (!isOralIncluded(lec)) return [];
      return (lec.cards || []).filter(c => c.oral === true).map(c => ({ ...c, lecId: lec.id }));
    }
    return (lec.cards || []).map(c => ({ ...c, lecId: lec.id }));
  }

  function getEligibleCardsGlobal() {
    return getScopeLectures().flatMap(getEligibleCardsForLecture);
  }

  function getEligibleMcqsForLecture(lec) {
    if (!lec) return [];
    const allQs = MCQS[lec.id] || [];
    if (state.examMode === 'oral') {
      if (!isOralIncluded(lec)) return [];
      return allQs.filter(q => q.oral === true);
    }
    return allQs;
  }

  function getVisibleTakeaways(lec) {
    const all = (lec && lec.summary && lec.summary.coreTakeaways) || [];
    if (state.examMode === 'oral') {
      if (!isOralIncluded(lec)) return [];
      return all.filter(sec => sec.scope === 'oral');
    }
    return all;
  }

  function getVisibleTraps(lec) {
    if (!lec) return [];
    if (state.examMode === 'oral') {
      if (!isOralIncluded(lec)) return [];
      return lec.oralTraps || [];
    }
    const merged = [...(lec.oralTraps || []), ...(lec.writtenTraps || [])];
    return merged.length ? merged : (lec.examTraps || []);
  }

  function getOralSlideListForLecture(lec) {
    if (
      state.examMode === 'oral' &&
      state.readerOralSlidesOnly &&
      lec &&
      lec.oral2027 &&
      lec.oral2027.included &&
      Array.isArray(lec.oral2027.slides) &&
      lec.oral2027.slides.length
    ) {
      return lec.oral2027.slides;
    }
    return null; // null = show all slides 1..numPages
  }

  function renderScopeCalloutHtml(lec) {
    const o = lec.oral2027;
    if (!o) return '';
    if (state.examMode === 'final') {
      return `
        <div class="scope-callout written">
          <div>📚 <strong>Full Written Final Mode:</strong> Showing complete lecture scope (${lec.pages} slides — all medical, diagnosis, and PT/treatment sections included).</div>
          <span class="oral-scope-tag ${o.included ? 'dina' : 'written'}">${o.included ? 'Also in Oral' : 'Written Only'}</span>
        </div>
      `;
    }
    if (o.type === 'slides') {
      return `
        <div class="scope-callout dina">
          <div>🎯 <strong>Dr. Dina Oral Scope Only:</strong> ${escapeHtml(o.label)} <span style="color:var(--text-muted);font-weight:600;">(${o.slides.length} of ${lec.pages} slides · out-of-scope content hidden)</span></div>
          <span class="oral-scope-tag dina">Oral Only</span>
        </div>
      `;
    }
    if (o.type === 'med_to_dx') {
      return `
        <div class="scope-callout sahar">
          <div>🎯 <strong>Dr. Sahar Oral Scope Only:</strong> Medical &amp; General info up to <strong>Diagnosis ONLY</strong> (${o.slides.length} of ${lec.pages} slides · ALL Treatment hidden).</div>
          <span class="oral-scope-tag sahar">No Treatment</span>
        </div>
      `;
    }
    return `
      <div class="scope-callout written">
        <div>📚 <strong>Written Final Only:</strong> This lecture is NOT in the Oral exam. Switch to <strong>Full Written (25)</strong> mode to study it.</div>
        <span class="oral-scope-tag written">Not in Oral</span>
      </div>
    `;
  }

  // ==================== AUTO-SAVE (LOCAL + DISK) ====================
  function setSaveStatus() {
    // Keep sync completely silent on screen (zero moving/flashing pills in topbar)
    const sbSync = document.getElementById('btnSidebarSync');
    if (!sbSync) return;
    const key = window.PTCloudSync && window.PTCloudSync.getSyncKey();
    sbSync.textContent = key ? `☁️ Cloud Sync · On` : `☁️ Cloud Sync Code`;
    sbSync.title = key
      ? `Cloud Sync active (code: ${key}). Click to change or disable.`
      : 'Set a personal Cloud Sync Code to sync across phone & laptop';
  }

  function loadLocal() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          state = { ...defaultState(), ...parsed };
          if (!['hub', 'overview', 'reader', 'summary', 'anki', 'mcq'].includes(state.activeTab)) {
            state.activeTab = 'hub';
          }
          if (!['oral', 'final'].includes(state.examMode)) state.examMode = 'oral';
          if (state.examMode === 'oral' && state.activeLecId && !isOralIncluded(LEC_MAP[state.activeLecId])) {
            state.activeLecId = LECTURES.find(isOralIncluded)?.id || LECTURES[0]?.id || null;
          }
        }
      }
    } catch (e) {
      console.warn('localStorage read error', e);
    }
  }

  async function syncWithCloud(forcePull = false) {
    if (!window.PTCloudSync) return;
    const key = window.PTCloudSync.getSyncKey();
    if (!key) return;
    setSaveStatus('☁️ Syncing…', true);
    const res = await window.PTCloudSync.pull('pt_ortho_hub', key);
    if (!res.ok) {
      setSaveStatus(serverOnline ? 'Saved to disk ✓' : '☁️ Sync err', false);
      return;
    }
    if (res.row && res.row.data && typeof res.row.data === 'object') {
      const cloudTs = Number(res.row.updated_at || res.row.data.updatedAt || 0);
      const localTs = Number(state.updatedAt || 0);
      if (forcePull || cloudTs > localTs) {
        state = { ...defaultState(), ...res.row.data };
        if (state.timer && state.timer.running && state.timer.mode === 'down' && state.timer.endsAt && Date.now() >= state.timer.endsAt) {
          state.timer.running = false;
          state.timer.done = false;
          state.timer.remainingMs = (state.timer.presetMin || 25) * 60 * 1000;
          state.timer.startedAt = 0;
          state.timer.endsAt = 0;
          state.timer.lastResumeAt = 0;
        }
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (_) {}
        applyTheme();
        renderAll();
        if (serverOnline) pushToDisk();
        setSaveStatus('☁️ Synced ✓', false);
        return;
      }
    }
    if (state.updatedAt > 0) {
      const pushRes = await window.PTCloudSync.push('pt_ortho_hub', state, state.updatedAt, key);
      setSaveStatus(pushRes.ok ? '☁️ Synced ✓' : '☁️ Sync err', false);
    } else {
      setSaveStatus('☁️ Synced ✓', false);
    }
  }

  function promptCloudSyncKey() {
    if (!window.PTCloudSync) return;
    const cur = window.PTCloudSync.getSyncKey();
    const msg = cur
      ? `Current Cloud Sync Code: "${cur}"\n\nEnter the SAME code on your phone & laptop to auto-sync across devices.\nLeave empty to disable Cloud Sync:`
      : 'Enter a personal Cloud Sync Code (min 4 chars, e.g. "my-study-code").\nUse the SAME code on your phone & laptop to auto-save across every device:';
    const raw = window.prompt(msg, cur || '');
    if (raw === null) return;
    const clean = window.PTCloudSync.setSyncKey(raw);
    if (!clean) {
      setSaveStatus(serverOnline ? 'Saved to disk ✓' : 'Saved locally ✓', false);
      return;
    }
    if (clean.length < 4) {
      alert('Sync Code must be at least 4 characters.');
      window.PTCloudSync.setSyncKey(cur);
      return;
    }
    syncWithCloud(false);
  }

  async function syncWithDiskOnBoot() {
    const isLocalHost = ['localhost', '127.0.0.1'].includes(window.location.hostname);
    if (!isLocalHost) {
      serverOnline = false;
      setSaveStatus(window.PTCloudSync && window.PTCloudSync.getSyncKey() ? '☁️ Syncing…' : 'Saved · ☁️ Off', false);
      syncWithCloud(false);
      return;
    }
    try {
      const res = await fetch('/api/progress', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      serverOnline = true;
      if (json.ok && json.data && typeof json.data === 'object') {
        const diskTs = json.data.updatedAt || 0;
        const localTs = state.updatedAt || 0;
        if (diskTs > localTs) {
          state = { ...defaultState(), ...json.data };
          try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (_) {}
          applyTheme();
          renderAll();
        } else if (localTs > diskTs) {
          await pushToDisk();
        }
      } else if (state.updatedAt > 0) {
        await pushToDisk();
      }
      setSaveStatus('Saved to disk ✓', false);
    } catch (_) {
      serverOnline = false;
      setSaveStatus('Saved locally ✓', false);
    }
    syncWithCloud(false);
  }

  async function pushToDisk() {
    if (!serverOnline) return;
    try {
      const res = await fetch('/api/progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state)
      });
      if (res.ok && !(window.PTCloudSync && window.PTCloudSync.getSyncKey())) {
        setSaveStatus('Saved to disk ✓', false);
      }
    } catch (_) {
      if (!(window.PTCloudSync && window.PTCloudSync.getSyncKey())) {
        setSaveStatus('Saved locally ✓', false);
      }
    }
  }

  let cloudSaveTimer = null;
  function scheduleSave() {
    state.updatedAt = Date.now();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (_) {}
    const hasCloud = Boolean(window.PTCloudSync && window.PTCloudSync.getSyncKey());
    if (serverOnline) {
      setSaveStatus(hasCloud ? '☁️ Saving…' : 'Saving…', true);
      clearTimeout(saveTimer);
      saveTimer = setTimeout(pushToDisk, 350);
    } else if (hasCloud) {
      setSaveStatus('☁️ Saving…', true);
    } else {
      setSaveStatus('Saved · ☁️ Off', false);
    }
    if (hasCloud) {
      clearTimeout(cloudSaveTimer);
      cloudSaveTimer = setTimeout(async () => {
        const res = await window.PTCloudSync.push('pt_ortho_hub', state, state.updatedAt);
        setSaveStatus(res.ok ? '☁️ Synced ✓' : '☁️ Sync err', false);
      }, 650);
    }
  }

  function exportBackup() {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `pt-ortho-hub-backup-${new Date().toISOString().slice(0, 10)}.json`;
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
        state = { ...defaultState(), ...parsed };
        scheduleSave();
        applyTheme();
        renderAll();
        alert('Progress restored successfully!');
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

  function countLectureDue(lecId) {
    const lec = LEC_MAP[lecId];
    if (!lec) return 0;
    const now = Date.now();
    return getEligibleCardsForLecture(lec).filter(c => isCardDue(c.id, now)).length;
  }

  function countGlobalOverdue() {
    const now = Date.now();
    return getEligibleCardsGlobal().filter(c => isCardOverdue(c.id, now)).length;
  }

  function computeWeightedReadiness() {
    const pool = getEligibleCardsGlobal();
    let totalW = 0, earnedW = 0;
    for (const c of pool) {
      const lec = LEC_MAP[c.lecId];
      const lecWeight = Math.max(1, lec.oralHits || 1);
      const w = lecWeight * (c.weight || 1);
      totalW += w;
      const cs = state.cards[c.id];
      if (!cs) continue;
      if (cs.lastRating === 4) earnedW += w;
      else if (cs.lastRating === 3) earnedW += w * 0.85;
      else if (cs.lastRating === 2) earnedW += w * 0.4;
    }
    return totalW ? (earnedW / totalW) * 100 : 0;
  }

  // ==================== CLINICAL PILLAR & SMART HIGHLIGHTING ====================
  function classifyPillar(heading) {
    const h = (heading || '').toLowerCase();
    if (/precaution|complication|contraindic|red flag|risk|avoid|warning|deformit/.test(h)) {
      return { cls: 'p-warn', icon: '🚫', label: 'Precautions & Risks', isTx: false };
    }
    if (/pt |rehab|manage|treatment|protocol|exercise|mobiliz|brace|splint|conserv|surg/.test(h)) {
      return { cls: 'p-rehab', icon: '🏋️', label: 'PT & Rehab', isTx: true };
    }
    if (/test|diagnos|clinical|present|exam|feature|sign|symptom|imaging|x-ray|assess|diff/.test(h)) {
      return { cls: 'p-tests', icon: '🩺', label: 'Presentation & Tests', isTx: false };
    }
    if (/anatom|biomech|kinemat|ligament|border|angle|mechanism|orient|joint|structure|normal/.test(h)) {
      return { cls: 'p-anatomy', icon: '🦴', label: 'Anatomy & Mechanics', isTx: false };
    }
    return { cls: 'p-pathology', icon: '🔬', label: 'Pathology & Types', isTx: false };
  }

  function formatClinicalText(raw) {
    let text = escapeHtml(raw);

    const colonIdx = text.indexOf(':');
    let leadHtml = '';
    let rest = text;
    if (colonIdx > 1 && colonIdx <= 58 && !text.slice(0, colonIdx).includes('http')) {
      leadHtml = `<span class="hl-lead">${text.slice(0, colonIdx + 1)}</span>`;
      rest = text.slice(colonIdx + 1);
    }

    rest = rest.replace(
      /\b(avoid(?:ed|ing)?|contraindicated|contraindications?|never|do not|red flags?|Volkmann(?:'s|’s)?(?: ischemic)? contracture|avascular necrosis|AVN|myositis ossificans|post-?traumatic ossification|compartment syndrome|cauda equina|myelopathy|dislocation precautions?)\b/gi,
      '<span class="hl-warn">$1</span>'
    );

    rest = rest.replace(
      /\b(Phalen(?:'s|’s)?|Reverse Phalen(?:'s|’s)?|Tinel(?:'s|’s)?|Durkan(?:'s|’s)?|Flick sign|Finkelstein(?:'s|’s)?|Cozen(?:'s|’s)?|Mill(?:'s|’s)?|Maudsley(?:'s|’s)?|Adson(?:'s|’s)?|Roos(?:'s|’s)?|Wright(?:'s|’s)?|Elvey|ULTT|Cyriax|Bankart|Hill-Sachs|Reverse Hill-Sachs|Neer(?:'s|’s)?|Hawkins-?Kennedy|Empty Can|Drop Arm|Apley(?:'s|’s)?|Apprehension|Relocation|FABER|Patrick(?:'s|’s)?|Gillet(?:'s|’s)?|Trendelenburg|Lachman(?:'s|’s)?|Anterior Drawer|Posterior Drawer|Pivot Shift|Lever Sign|McMurray(?:'s|’s)?|Spurling(?:'s|’s)?|Sharp-?Purser|Alar ligament|Slump|SLR|Straight Leg Raise|Arc Sign|Royal London Hospital|Thompson(?:'s|’s)?|Gelling phenomenon|Quadriceps activation failure|Neurogenic acceleration|Screw-?home mechanism|Kellgren-?Lawrence|Risser sign|Cobb angle|Schroth|Pauwels|Allman|Colles(?:'s|’s)?|Smith(?:'s|’s)?|Chauffeur|Pott(?:'s|’s)?|Pilon|Ilizarov|WBAT|TDWB|NWB|Nutation|Counternutation|HLA-B27|Bamboo spine|Swan-?neck|Boutonni[eè]re)\b/gi,
      '<span class="hl-test">$1</span>'
    );

    rest = rest.replace(
      /(?<!\w)([<>≤≥±~]?\d+(?:[–\-–.]\d+)?(?:\s?(?:°|%|mm|cm|kg|sec|s\b|min|hrs?|days?|weeks?|wks?|months?|mos?|years?|yrs?|:\d+))|[CLT]\d(?:[–\-][CLTS]\d)?|S\d)\b/g,
      (match, p1, offset, str) => {
        const before = str.slice(Math.max(0, offset - 25), offset);
        if (/<[^>]*$/.test(before)) return match;
        return `<span class="hl-num">${match}</span>`;
      }
    );

    return leadHtml + rest;
  }

  // ==================== NAVIGATION & MODE ====================
  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.theme === 'dark' ? 'dark' : 'light');
    const btn = document.getElementById('btnTheme');
    if (btn) btn.textContent = state.theme === 'dark' ? '☀️' : '🌙';
  }

  function toggleTheme() {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    applyTheme();
    scheduleSave();
  }

  function setExamMode(mode) {
    if (state.examMode === mode) return;
    state.examMode = mode;
    currentCard = null;
    answerRevealed = false;
    pdfRenderedSliceKey = ''; // force PDF slot refresh if in reader
    if (mode === 'oral') {
      if (sidebarFilter === 'oral' || sidebarFilter === 'written') {
        sidebarFilter = 'all';
        document.querySelectorAll('.sidebar-filters .chip-btn').forEach(b => b.classList.toggle('active', b.dataset.filter === 'all'));
      }
      if (state.activeLecId && !isOralIncluded(LEC_MAP[state.activeLecId])) {
        state.activeLecId = LECTURES.find(isOralIncluded)?.id || LECTURES[0]?.id || null;
      }
    }
    scheduleSave();
    renderAll();
  }

  function selectLecture(lecId, targetTab = null) {
    if (!LEC_MAP[lecId]) return;
    const t = ensureTimerState();
    if (
      t.running &&
      t.warnOnSwitch &&
      t.lockedLecId &&
      t.lockedLecId !== lecId
    ) {
      const lockedLec = LEC_MAP[t.lockedLecId];
      const ok = window.confirm(
        `Your Commit Timer is still running on ${lockedLec ? lockedLec.num + ' — ' + lockedLec.shortTitle : 'another lecture'}.\n\nSwitch anyway? (Your timer will keep running and logging to the locked lecture.)`
      );
      if (!ok) return;
    }
    state.activeLecId = lecId;
    if (targetTab) {
      if (targetTab !== 'anki') state.prevNonAnkiTab = targetTab;
      state.activeTab = targetTab;
    } else if (state.activeTab === 'hub') {
      state.activeTab = 'summary';
      state.prevNonAnkiTab = 'summary';
    }
    if (state.activeTab === 'anki' && state.ankiScope === 'lecture') {
      currentCard = null;
      answerRevealed = false;
    }
    scheduleSave();
    renderAll();
    updateTimerUI();
    if (window.innerWidth <= 960) {
      document.getElementById('sidebar').classList.add('collapsed');
    }
  }

  function switchTab(tab) {
    if (tab !== 'anki') state.prevNonAnkiTab = tab;
    state.activeTab = tab;
    scheduleSave();
    renderAll();
  }

  function toggleQuickAnki() {
    if (state.activeTab === 'anki') {
      switchTab(state.prevNonAnkiTab || 'summary');
    } else {
      state.ankiScope = 'lecture';
      currentCard = null;
      answerRevealed = false;
      switchTab('anki');
    }
  }

  function cycleMastery(lecId, ev) {
    if (ev) ev.stopPropagation();
    const ls = getLecState(lecId);
    const order = ['none', 'red', 'yellow', 'green'];
    ls.mastery = order[(order.indexOf(ls.mastery) + 1) % order.length];
    scheduleSave();
    renderSidebar();
    updateTopbar();
    if (state.activeTab === 'hub') renderHub();
    if (state.activeTab === 'overview') renderLectureOverview();
    if (state.activeTab === 'summary') renderSummary();
    if (state.activeTab === 'reader') renderReaderMasteryPills();
  }

  function setMastery(lecId, level) {
    const ls = getLecState(lecId);
    ls.mastery = ls.mastery === level ? 'none' : level;
    scheduleSave();
    renderSidebar();
    if (state.activeTab === 'hub') renderHub();
    if (state.activeTab === 'overview') renderLectureOverview();
    if (state.activeTab === 'summary') renderSummary();
    if (state.activeTab === 'reader') renderReaderMasteryPills();
  }

  // ==================== RENDER: SIDEBAR ====================
  function renderSidebar() {
    const list = document.getElementById('sidebarList');
    const q = sidebarQuery.trim().toLowerCase();
    const isOralMode = state.examMode === 'oral';

    // Show Oral/Written filter chips only in Full Written mode
    const chipOral = document.getElementById('chipFilterOral');
    const chipWritten = document.getElementById('chipFilterWritten');
    if (chipOral) chipOral.classList.toggle('hidden', isOralMode);
    if (chipWritten) chipWritten.classList.toggle('hidden', isOralMode);

    const dinaOralLecs = LECTURES.filter(l => isOralIncluded(l) && l.instructor.includes('Dina'));
    const saharOralLecs = LECTURES.filter(l => isOralIncluded(l) && l.instructor.includes('Sahar'));
    const dinaOralSlides = dinaOralLecs.reduce((s, l) => s + (l.oral2027?.slides?.length || 0), 0);
    const allDinaCount = LECTURES.filter(l => l.instructor.includes('Dina')).length;
    const allSaharCount = LECTURES.filter(l => l.instructor.includes('Sahar')).length;

    const groups = isOralMode
      ? [
          {
            title: '🎯 Dr. Dina · Oral',
            sub: `${dinaOralLecs.length} lecs · ${dinaOralSlides} sl`,
            match: l => isOralIncluded(l) && l.instructor.includes('Dina')
          },
          {
            title: '🎯 Dr. Sahar · Oral',
            sub: `${saharOralLecs.length} lecs · Med→Dx`,
            match: l => isOralIncluded(l) && l.instructor.includes('Sahar')
          }
        ]
      : [
          {
            title: '📚 Dr. Dina · Full Written',
            sub: `${allDinaCount} lecs`,
            match: l => l.instructor.includes('Dina')
          },
          {
            title: '📚 Dr. Sahar · Full Written',
            sub: `${allSaharCount} lecs`,
            match: l => l.instructor.includes('Sahar')
          }
        ];

    let html = '';
    for (const grp of groups) {
      const items = LECTURES.filter(l => {
        if (!grp.match(l)) return false;
        if (sidebarFilter === 'oral' && !isOralIncluded(l)) return false;
        if (sidebarFilter === 'written' && isOralIncluded(l)) return false;
        if (sidebarFilter === 'dina' && !l.instructor.includes('Dina')) return false;
        if (sidebarFilter === 'sahar' && !l.instructor.includes('Sahar')) return false;
        if (sidebarFilter === 'due' && countLectureDue(l.id) === 0) return false;
        if (q && !(l.shortTitle + ' ' + l.num + ' ' + l.instructor).toLowerCase().includes(q)) return false;
        return true;
      });
      if (!items.length) continue;

      html += `<div class="tier-group-label"><span>${grp.title}</span><span>${grp.sub}</span></div>`;
      for (const l of items) {
        const ls = getLecState(l.id);
        const isActive = l.id === state.activeLecId && state.activeTab !== 'hub';
        const due = countLectureDue(l.id);
        const pct = Math.max(0, Math.min(100, Math.round(ls.readPct || 0)));

        let scopeBadge = '';
        if (isOralMode && l.oral2027) {
          if (l.oral2027.type === 'slides') {
            scopeBadge = `<span class="oral-scope-tag dina">${l.oral2027.slides.length} sl</span>`;
          } else if (l.oral2027.type === 'med_to_dx') {
            scopeBadge = `<span class="oral-scope-tag sahar">Med→Dx</span>`;
          }
        } else if (!isOralMode) {
          scopeBadge = isOralIncluded(l)
            ? `<span class="oral-scope-tag dina">Oral+Wr</span>`
            : `<span class="oral-scope-tag written">Written</span>`;
        }

        const masteryTitle = ls.mastery === 'none' ? 'Click to set mastery (Red/Yellow/Green)' : `Mastery: ${ls.mastery.toUpperCase()} (click to cycle)`;

        html += `
          <div class="lec-item ${isActive ? 'active' : ''}" data-lec="${l.id}">
            <div class="lec-item-top">
              <div class="lec-item-title-wrap">
                <div class="lec-item-num">
                  <span>${escapeHtml(l.num)} · ${l.instructor.replace('Dr. ', '')}</span>
                  ${scopeBadge}
                </div>
                <div class="lec-item-title" title="${escapeHtml(l.shortTitle)}">${escapeHtml(l.shortTitle)}</div>
              </div>
              <button class="mastery-dot-btn" data-cycle="${l.id}" title="${masteryTitle}">
                <span class="m-dot ${ls.mastery}"></span>
              </button>
            </div>
            <div class="lec-item-meta">
              <div class="micro-bar"><div class="micro-bar-fill" style="width:${pct}%"></div></div>
              <span class="micro-pct">${pct}%</span>
              ${due > 0 && ls.mastery !== 'green' ? `<span class="due-mini" title="${due} cards due/unseen">${due}</span>` : ''}
            </div>
          </div>
        `;
      }
    }

    if (!html) {
      html = `<div style="padding:24px 12px;text-align:center;color:var(--text-muted);font-size:12.5px;">No lectures match this filter.</div>`;
    }
    list.innerHTML = html;

    list.querySelectorAll('.lec-item').forEach(el => {
      el.addEventListener('click', () => selectLecture(el.dataset.lec));
    });
    list.querySelectorAll('.mastery-dot-btn').forEach(btn => {
      btn.addEventListener('click', (e) => cycleMastery(btn.dataset.cycle, e));
    });

    let g = 0, y = 0, r = 0;
    const scopeLecs = getScopeLectures();
    for (const l of scopeLecs) {
      const m = getLecState(l.id).mastery;
      if (m === 'green') g++;
      else if (m === 'yellow') y++;
      else if (m === 'red') r++;
    }
    document.getElementById('cntGreen').textContent = g;
    document.getElementById('cntYellow').textContent = y;
    document.getElementById('cntRed').textContent = r;
  }

  // ==================== RENDER: TOPBAR ====================
  function updateTopbar() {
    const scopeLecs = getScopeLectures();
    const lec = LEC_MAP[state.activeLecId] || scopeLecs[0] || LECTURES[0];
    const ls = getLecState(lec.id);
    const isOralMode = state.examMode === 'oral';
    const oralCount = LECTURES.filter(isOralIncluded).length;
    const totalCards = getEligibleCardsGlobal().length;

    document.getElementById('btnModeOral').classList.toggle('active', isOralMode);
    document.getElementById('btnModeFinal').classList.toggle('active', !isOralMode);
    document.getElementById('btnModeOral').textContent = `🎯 Oral (${oralCount})`;
    document.getElementById('btnModeFinal').textContent = `📚 Written (${LECTURES.length})`;

    document.getElementById('crumbTitle').textContent =
      state.activeTab === 'hub'
        ? (isOralMode ? 'Oral Exam Hub' : 'Full Written Hub')
        : `${lec.num}: ${lec.shortTitle}`;
    document.getElementById('crumbSub').textContent =
      state.activeTab === 'hub'
        ? (isOralMode ? `${oralCount} Oral Lecs · ${totalCards} Oral Cards` : `${LECTURES.length} Lecs · ${totalCards} Cards`)
        : (isOralMode
            ? `${lec.instructor} · ${lec.oral2027 ? lec.oral2027.label : 'Written Only'}`
            : `${lec.instructor} · Full Deck (${lec.pages} slides)`);

    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === state.activeTab);
    });

    document.getElementById('tabReadPct').textContent = Math.round(ls.readPct || 0) + '%';

    const lecDue = countLectureDue(lec.id);
    const overdueGlobal = countGlobalOverdue();
    document.getElementById('tabDueBadge').textContent = state.activeTab === 'hub' ? overdueGlobal : lecDue;

    // MCQ badge: show mode-scoped saved score (e.g. 6/8) or eligible count
    const mcqBadge = document.getElementById('tabMcqBadge');
    if (mcqBadge) {
      const qs = getEligibleMcqsForLecture(lec);
      const modeKey = `${state.examMode}:${lec.id}`;
      const ans = (state.mcqAnswers && state.mcqAnswers[modeKey]) || {};
      const answeredCount = Object.keys(ans).length;
      if (answeredCount > 0 && qs.length > 0) {
        const right = qs.reduce((s, q, i) => s + (ans[i] === q.answer ? 1 : 0), 0);
        mcqBadge.textContent = `${right}/${qs.length}`;
      } else {
        mcqBadge.textContent = String(qs.length);
      }
    }

    document.getElementById('viewHub').classList.toggle('hidden', state.activeTab !== 'hub');
    document.getElementById('viewOverview').classList.toggle('hidden', state.activeTab !== 'overview');
    document.getElementById('viewReader').classList.toggle('hidden', state.activeTab !== 'reader');
    document.getElementById('viewSummary').classList.toggle('hidden', state.activeTab !== 'summary');
    document.getElementById('viewAnki').classList.toggle('hidden', state.activeTab !== 'anki');
    document.getElementById('viewMcq').classList.toggle('hidden', state.activeTab !== 'mcq');
  }

  // ==================== TAB 0: HUB ====================
  function renderHub() {
    const root = document.getElementById('hubRoot');
    const isOralMode = state.examMode === 'oral';
    const scopeLecs = getScopeLectures();
    const scopeCards = getEligibleCardsGlobal();
    const scopeMcqsCount = scopeLecs.reduce((s, l) => s + getEligibleMcqsForLecture(l).length, 0);
    const readiness = computeWeightedReadiness();
    const masteredCards = scopeCards.filter(c => isCardMastered(c.id)).length;
    const overdueCount = countGlobalOverdue();
    const avgRead = Math.round(scopeLecs.reduce((s, l) => s + (getLecState(l.id).readPct || 0), 0) / Math.max(1, scopeLecs.length));

    const activeLec = (LEC_MAP[state.activeLecId] && (!isOralMode || isOralIncluded(LEC_MAP[state.activeLecId])))
      ? LEC_MAP[state.activeLecId]
      : scopeLecs[0] || LECTURES[0];

    const dinaOral = LECTURES.filter(l => isOralIncluded(l) && l.instructor.includes('Dina'));
    const saharOral = LECTURES.filter(l => isOralIncluded(l) && l.instructor.includes('Sahar'));
    const dinaOralSlides = dinaOral.reduce((s, l) => s + (l.oral2027?.slides?.length || 0), 0);
    const saharOralSlides = saharOral.reduce((s, l) => s + (l.oral2027?.slides?.length || 0), 0);
    const totalAllSlides = LECTURES.reduce((s, l) => s + (l.pages || 0), 0);

    const groups = isOralMode
      ? [
          {
            pill: 't1',
            badge: `Dr. Dina · ${dinaOral.length} Lectures · ${dinaOralSlides} Exact Slides`,
            title: 'Filtered Strictly to Her Assigned Oral Slides (Zero Out-of-Scope Questions)',
            lecs: dinaOral
          },
          {
            pill: 't2',
            badge: `Dr. Sahar · ${saharOral.length} Lectures · Med → Diagnosis ONLY`,
            title: 'From Deformities through Heel Pain (All Treatment Hidden in Oral Mode)',
            lecs: saharOral
          }
        ]
      : [
          {
            pill: 't1',
            badge: `Dr. Dina · ${LECTURES.filter(l => l.instructor.includes('Dina')).length} Lectures`,
            title: 'Complete Written Final Scope (All Slides, Summaries, Anki & MCQs)',
            lecs: LECTURES.filter(l => l.instructor.includes('Dina'))
          },
          {
            pill: 't2',
            badge: `Dr. Sahar · ${LECTURES.filter(l => l.instructor.includes('Sahar')).length} Lectures`,
            title: 'Complete Written Final Scope (Medical, Diagnosis & Full PT Treatment)',
            lecs: LECTURES.filter(l => l.instructor.includes('Sahar'))
          }
        ];

    let sectionsHtml = '';
    for (const grp of groups) {
      sectionsHtml += `
        <div class="section-bar">
          <h2><span class="tier-pill ${grp.pill}">${grp.badge}</span> ${grp.title}</h2>
        </div>
        <div class="priority-grid">
          ${grp.lecs.map(l => {
            const ls = getLecState(l.id);
            const pct = Math.round(ls.readPct || 0);
            const eligCards = getEligibleCardsForLecture(l);
            const eligMcqs = getEligibleMcqsForLecture(l);
            const masteredInLec = eligCards.filter(c => isCardMastered(c.id)).length;
            const dueInLec = eligCards.filter(c => isCardDue(c.id)).length;
            const o = l.oral2027 || {};

            const scopeLine = isOralMode
              ? (o.type === 'slides'
                  ? `<strong style="color:var(--accent)">${escapeHtml(o.label)}</strong> (${o.slides.length}/${l.pages} sl)`
                  : `<strong style="color:var(--purple)">Med → Diagnosis Only</strong> (${o.slides.length}/${l.pages} sl · no Tx)`)
              : `Full Deck · ${l.pages} slides · ${eligMcqs.length} MCQs`;

            return `
              <div class="lec-card">
                <div class="lec-card-head">
                  <div>
                    <div class="lec-card-title">${escapeHtml(l.num)} — ${escapeHtml(l.shortTitle)}</div>
                    <div class="lec-card-sub">${escapeHtml(l.instructor)} · ${scopeLine}</div>
                  </div>
                  <button class="mastery-dot-btn" data-ov-cycle="${l.id}" title="Click to set Red / Yellow / Green">
                    <span class="m-dot ${ls.mastery}"></span>
                  </button>
                </div>

                <div style="display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--text-muted);">
                  <div class="micro-bar" style="height:5px;"><div class="micro-bar-fill" style="width:${pct}%"></div></div>
                  <span style="font-variant-numeric:tabular-nums;font-weight:700;">${pct}% read</span>
                  <span>·</span>
                  <span>${masteredInLec}/${eligCards.length} cards</span>
                  <span>·</span>
                  <span>${eligMcqs.length} MCQs</span>
                </div>

                <div class="lec-card-actions">
                  <button class="btn-mini" data-open-lec="${l.id}" data-open-tab="summary">✦ Summary</button>
                  <button class="btn-mini" data-open-lec="${l.id}" data-open-tab="reader">📄 PDF</button>
                  <button class="btn-mini" data-open-lec="${l.id}" data-open-tab="mcq">✅ ${eligMcqs.length}</button>
                  <button class="btn-mini accent" data-open-lec="${l.id}" data-open-tab="anki">⚡ ${dueInLec}</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    }

    root.innerHTML = `
      <div class="hero-card">
        <div>
          <div class="hero-eyebrow">${isOralMode ? '🎯 STRICT ORAL EXAM MODE · 16 OFFICIAL LECTURES' : '📚 FULL WRITTEN FINAL MODE · ALL 25 LECTURES'}</div>
          <div class="hero-title">${isOralMode ? 'PT Ortho Oral Study Hub — Zero Written Leaks' : 'PT Ortho Complete Written Final Syllabus'}</div>
          <div class="hero-desc">
            ${
              isOralMode
                ? `Showing ONLY official oral material: <strong>Dr. Dina’s ${dinaOral.length} lectures (${dinaOralSlides} exact assigned slides)</strong> + <strong>Dr. Sahar’s ${saharOral.length} lectures including Heel Pain (${saharOralSlides} Med→Diagnosis slides, ZERO treatment)</strong>. Every summary, Anki card, and MCQ is strictly filtered.`
                : `Showing all <strong>${LECTURES.length} lectures (${totalAllSlides} slides, ${scopeCards.length} Anki cards, ${scopeMcqsCount} MCQs)</strong> including all PT treatments, exercises, and written-only lectures.`
            }
          </div>
        </div>
        <div class="hero-actions">
          <button id="btnHeroContinue" class="btn-primary">Study ${escapeHtml(activeLec.num)} →</button>
          <button id="btnHeroSpin" class="btn-ghost-light">⚡ ${isOralMode ? `Oral Spinner (${scopeCards.length})` : `Written Spinner (${scopeCards.length})`}</button>
        </div>
      </div>

      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-label">${isOralMode ? 'Oral Readiness' : 'Written Readiness'}</div>
          <div class="stat-value" style="color:var(--accent)">${readiness.toFixed(1)}%</div>
          <div class="stat-sub">Across ${scopeLecs.length} ${isOralMode ? 'oral lectures' : 'total lectures'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Anki Mastered</div>
          <div class="stat-value" style="color:var(--green)">${masteredCards} <span style="font-size:14px;color:var(--text-muted);font-weight:600">/ ${scopeCards.length}</span></div>
          <div class="stat-sub">${isOralMode ? 'Strictly oral-scoped cards' : 'All oral + written cards'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">MCQ Bank Ready</div>
          <div class="stat-value" style="color:var(--blue)">${scopeMcqsCount}</div>
          <div class="stat-sub">${isOralMode ? 'Strictly oral-scoped MCQs' : 'Full written MCQ bank'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Average PDF Progress</div>
          <div class="stat-value">${avgRead}%</div>
          <div class="stat-sub">${overdueCount > 0 ? `${overdueCount} cards due for review` : 'All reviewed cards on track'}</div>
        </div>
      </div>

      ${sectionsHtml}
    `;

    document.getElementById('btnHeroContinue').addEventListener('click', () => {
      selectLecture(activeLec.id, 'summary');
    });
    document.getElementById('btnHeroSpin').addEventListener('click', () => {
      state.ankiScope = 'all';
      state.ankiMode = 'spinner';
      currentCard = null;
      answerRevealed = false;
      switchTab('anki');
    });
    root.querySelectorAll('[data-open-lec]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.openTab === 'anki') {
          state.ankiScope = 'lecture';
          state.ankiMode = 'due';
          currentCard = null;
          answerRevealed = false;
        }
        selectLecture(btn.dataset.openLec, btn.dataset.openTab);
      });
    });
    root.querySelectorAll('[data-ov-cycle]').forEach(btn => {
      btn.addEventListener('click', (e) => cycleMastery(btn.dataset.ovCycle, e));
    });
  }

  // ==================== TAB 1: LECTURE OVERVIEW (2-MIN HEADS-UP PRIMER) ====================
  function renderWrittenOnlyGuard(root, lec) {
    root.innerHTML = `
      <div class="empty-scope-card">
        <div style="font-size:32px;margin-bottom:8px;">📚</div>
        <h2>${escapeHtml(lec.num)} — ${escapeHtml(lec.shortTitle)} is Written Final Only</h2>
        <p>This lecture is excluded from the Official Oral Exam. Switch to <strong>Full Written (25)</strong> mode to view its full summary, Anki cards, and MCQs, or pick one of the 16 Oral lectures.</p>
        <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
          <button id="btnGuardSwitchFinal" class="btn-primary">📚 Switch to Full Written Mode</button>
          <button id="btnGuardBackHub" class="tb-btn" style="padding:9px 14px;">← Back to Oral Hub</button>
        </div>
      </div>
    `;
    document.getElementById('btnGuardSwitchFinal').addEventListener('click', () => setExamMode('final'));
    document.getElementById('btnGuardBackHub').addEventListener('click', () => switchTab('hub'));
  }

  function renderLectureOverview() {
    const lec = LEC_MAP[state.activeLecId] || LECTURES[0];
    const ls = getLecState(lec.id);
    const root = document.getElementById('overviewRoot');
    if (state.examMode === 'oral' && !isOralIncluded(lec)) {
      renderWrittenOnlyGuard(root, lec);
      return;
    }

    const o = lec.oral2027 || {};
    const oralSlideCount = (state.examMode === 'oral' && o.slides && o.slides.length) ? o.slides.length : lec.pages;
    const estDeep = Math.max(4, Math.round(oralSlideCount * 0.45));
    const estSkim = Math.max(2, Math.round(oralSlideCount * 0.14));
    const pct = Math.round(ls.readPct || 0);
    const readBtnLabel = pct > 3 && pct < 98
      ? `Resume PDF (${pct}%) →`
      : (state.examMode === 'oral' && o.slides && o.slides.length ? `Read ${o.slides.length} Oral Slides →` : 'Start Reading PDF →');

    const eligCards = getEligibleCardsForLecture(lec);
    const huntQuestions = [...eligCards]
      .sort((a, b) => (b.weight || 1) - (a.weight || 1))
      .slice(0, 5);

    const visibleTakeaways = getVisibleTakeaways(lec);
    const visibleTraps = getVisibleTraps(lec);

    const skeletonHtml = visibleTakeaways.map((sec, idx) => {
      const p = classifyPillar(sec.heading);
      const firstLine = (sec.bullets[0] || '').split(':')[0];
      const preview = sec.bullets.length > 1
        ? `${sec.bullets.length} key points · starts with ${firstLine.slice(0, 55)}`
        : firstLine.slice(0, 75);
      return `
        <div class="skeleton-node ${p.cls}">
          <div class="sk-step">Part ${idx + 1} · ${sec.slides ? escapeHtml(sec.slides) : p.label}</div>
          <div class="sk-title">${escapeHtml(sec.heading)}</div>
          <div class="sk-preview">${escapeHtml(preview)}</div>
        </div>
      `;
    }).join('');

    const trapsHtml = visibleTraps.length ? `
      <div class="traps-banner">
        <h3>🎯 Heads-Up: What Examiners Target in ${state.examMode === 'oral' ? 'Oral Scope' : 'Full Exam'}</h3>
        <ul>${visibleTraps.map(t => `<li>${formatClinicalText(t)}</li>`).join('')}</ul>
      </div>
    ` : '';

    root.innerHTML = `
      <div class="primer-hero">
        <div style="flex:1;min-width:260px;">
          <div class="hero-eyebrow">Step 1 · 2-Minute Pre-Reading Primer</div>
          <div class="hero-title">${escapeHtml(lec.num)} — ${escapeHtml(lec.shortTitle)}</div>
          <div class="primer-meta-row">
            <span class="primer-pill ${state.examMode === 'oral' ? 'hot' : ''}">
              ${state.examMode === 'oral' ? `🎯 Oral Scope: ${escapeHtml(o.label)}` : `📚 Full Written Scope (${lec.pages} slides)`}
            </span>
            <span class="primer-pill">${escapeHtml(lec.instructor)}</span>
            <span class="primer-pill">${oralSlideCount} Slides · ~${estSkim}m Skim / ~${estDeep}m Deep</span>
            <span class="primer-pill">${eligCards.length} Anki Cards</span>
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;align-items:flex-end;">
          <button id="btnPrimerStartPdf" class="btn-primary">${readBtnLabel}</button>
          <div class="mastery-pills">
            ${['red', 'yellow', 'green'].map(lvl => `
              <button class="m-pill ${lvl} ${ls.mastery === lvl ? 'active' : ''}" data-pr-m="${lvl}">
                ${lvl === 'red' ? 'Red' : lvl === 'yellow' ? 'Yellow' : 'Green'}
              </button>
            `).join('')}
          </div>
        </div>
      </div>

      ${renderScopeCalloutHtml(lec)}
      ${trapsHtml}

      <div class="section-bar" style="margin-top:4px;">
        <h2>🗺️ Mental Skeleton — ${state.examMode === 'oral' ? 'Oral Scope Flow' : 'Complete Lecture Flow'}</h2>
        <span style="font-size:12px;color:var(--text-muted);">${visibleTakeaways.length} focused sections</span>
      </div>
      <div class="skeleton-track">
        ${skeletonHtml}
      </div>

      <div class="hunt-card">
        <h3>🔎 Questions to Hunt For While Reading</h3>
        <div class="hunt-sub">Keep these high-yield questions in mind as you scan the slides.</div>
        <div class="hunt-list">
          ${huntQuestions.map((c, i) => `
            <div class="hunt-item">
              <span class="hunt-num">${i + 1}</span>
              <span>${escapeHtml(c.q)}</span>
            </div>
          `).join('')}
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;padding-top:4px;">
        <button id="btnPrimerToHub" class="tb-btn" style="padding:9px 14px;">← Back to Hub</button>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="btnPrimerToSummary" class="tb-btn" style="padding:9px 14px;">✦ Open Summary</button>
          <button id="btnPrimerToAnki" class="tb-btn active" style="padding:9px 14px;">⚡ Jump to Anki (${eligCards.length})</button>
          <button id="btnPrimerBottomPdf" class="btn-primary">${readBtnLabel}</button>
        </div>
      </div>
    `;

    root.querySelectorAll('[data-pr-m]').forEach(b => {
      b.addEventListener('click', () => setMastery(lec.id, b.dataset.prM));
    });
    const openPdf = () => switchTab('reader');
    document.getElementById('btnPrimerStartPdf').addEventListener('click', openPdf);
    document.getElementById('btnPrimerBottomPdf').addEventListener('click', openPdf);
    document.getElementById('btnPrimerToHub').addEventListener('click', () => switchTab('hub'));
    document.getElementById('btnPrimerToSummary').addEventListener('click', () => switchTab('summary'));
    document.getElementById('btnPrimerToAnki').addEventListener('click', () => {
      state.ankiScope = 'lecture';
      state.ankiMode = 'due';
      currentCard = null;
      answerRevealed = false;
      switchTab('anki');
    });
  }

  // ==================== TAB 2: BULLETPROOF PDF READER + ORAL SLIDE FILTER ====================
  function renderReaderMasteryPills() {
    const lec = LEC_MAP[state.activeLecId];
    if (!lec) return;
    const m = getLecState(lec.id).mastery;
    const wrap = document.getElementById('readerMasteryPills');
    wrap.innerHTML = ['red', 'yellow', 'green'].map(lvl => `
      <button class="m-pill ${lvl} ${m === lvl ? 'active' : ''}" data-set-m="${lvl}">
        ${lvl === 'red' ? 'Red' : lvl === 'yellow' ? 'Yellow' : 'Green'}
      </button>
    `).join('');
    wrap.querySelectorAll('[data-set-m]').forEach(btn => {
      btn.addEventListener('click', () => setMastery(lec.id, btn.dataset.setM));
    });
  }

  function renderPdfScopeBanner(lec) {
    const banner = document.getElementById('pdfScopeBanner');
    const o = lec.oral2027;
    if (!o) { banner.classList.add('hidden'); return; }

    banner.classList.remove('hidden', 'dina', 'sahar', 'written');
    if (state.examMode === 'final') {
      banner.classList.add('written');
      banner.innerHTML = `
        <span>📚 <strong>Full Written Mode:</strong> Showing all ${lec.pages} slides (medical, diagnosis &amp; full treatment).</span>
        <button id="btnBannerToOral" class="tb-btn" style="padding:3px 9px;font-size:11px;">Switch to Oral Mode</button>
      `;
      document.getElementById('btnBannerToOral').addEventListener('click', () => setExamMode('oral'));
      return;
    }

    if (o.included && Array.isArray(o.slides) && o.slides.length) {
      const isDina = o.type === 'slides';
      banner.classList.add(isDina ? 'dina' : 'sahar');
      const filtering = state.readerOralSlidesOnly;
      const desc = isDina
        ? `🎯 <strong>Dr. Dina Oral Scope:</strong> ${escapeHtml(o.label)} (${o.slides.length} of ${lec.pages} slides)`
        : `🎯 <strong>Dr. Sahar Oral Scope:</strong> Med → Diagnosis ONLY (${o.slides.length} of ${lec.pages} slides · Treatment slides skipped)`;
      banner.innerHTML = `
        <span>${desc}</span>
        <button id="btnToggleOralSlides" class="tb-btn active" style="padding:3.5px 10px;font-size:11.5px;">
          ${filtering ? `Oral Slides Only (${o.slides.length}) · Show All ${lec.pages}` : `Showing All ${lec.pages} · Filter to ${o.slides.length} Oral Slides`}
        </button>
      `;
      document.getElementById('btnToggleOralSlides').addEventListener('click', () => {
        state.readerOralSlidesOnly = !state.readerOralSlidesOnly;
        pdfRenderedSliceKey = '';
        scheduleSave();
        updateTopbar();
        ensurePdfLoaded(false);
      });
    } else {
      banner.classList.add('written');
      banner.innerHTML = `
        <span>📚 <strong>Written Final Only:</strong> Not included in the Oral exam.</span>
        <button id="btnBannerBackHub" class="tb-btn" style="padding:3px 9px;font-size:11px;">← Back to Oral Hub</button>
      `;
      document.getElementById('btnBannerBackHub').addEventListener('click', () => switchTab('hub'));
    }
  }

  function encodeRelPath(rel) {
    return '../' + rel.split('/').map(encodeURIComponent).join('/');
  }

  function getTargetPdfScale() {
    const scrollArea = document.getElementById('pdfScrollArea');
    const cw = scrollArea.clientWidth || (window.innerWidth - 320);
    const availW = Math.max(320, Math.min(980, cw - 44));
    if (pdfZoomMode === 'fit') return availW / pdfBaseWidth;
    return pdfManualScale;
  }

  async function loadPdfDocumentRobust(pdfUrl) {
    let resp = await fetch(pdfUrl, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} while fetching PDF`);
    let buf = await resp.arrayBuffer();
    if (!buf || buf.byteLength === 0) {
      // Cache-bust retry in case a browser/webview served an empty cached 304 entry
      const sep = pdfUrl.includes('?') ? '&' : '?';
      resp = await fetch(`${pdfUrl}${sep}cb=${Date.now()}`, { cache: 'reload' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} on retry`);
      buf = await resp.arrayBuffer();
    }
    if (!buf || buf.byteLength === 0) {
      throw new Error('Server returned 0 bytes for this PDF.');
    }
    const bytes = new Uint8Array(buf);
    try {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
      return await window.pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
    } catch (workerErr) {
      console.warn('PDF.js worker load failed, retrying without worker:', workerErr);
      return await window.pdfjsLib.getDocument({ data: bytes.slice(0), disableWorker: true }).promise;
    }
  }

  async function ensurePdfLoaded(forceReload = false) {
    const lec = LEC_MAP[state.activeLecId];
    if (!lec) return;
    renderReaderMasteryPills();
    renderPdfScopeBanner(lec);

    const oralSlice = getOralSlideListForLecture(lec);
    const sliceKey = `${lec.id}|${oralSlice ? oralSlice.join(',') : 'ALL'}`;

    if (!forceReload && pdfLoadedLecId === lec.id && pdfDoc && pdfRenderedSliceKey === sliceKey) {
      updatePdfScrollMetrics(false);
      return;
    }

    // If same PDF is already loaded in memory, just rebuild slots for the new slide slice!
    if (!forceReload && pdfLoadedLecId === lec.id && pdfDoc && pdfRenderedSliceKey !== sliceKey) {
      pdfRenderedSliceKey = sliceKey;
      if (pdfDoc.mode === 'server') {
        pdfBaseWidth = pdfDoc.width;
        buildPdfPageSlots(pdfDoc, lec, pdfDoc.height / pdfDoc.width, oralSlice);
      } else {
        const firstP = await pdfDoc.getPage(oralSlice ? oralSlice[0] : 1);
        const baseVp = firstP.getViewport({ scale: 1 });
        pdfBaseWidth = baseVp.width;
        buildPdfPageSlots(pdfDoc, lec, baseVp.height / baseVp.width, oralSlice);
      }
      return;
    }

    const mySeq = ++pdfLoadSeq;
    const stack = document.getElementById('pdfPagesStack');
    if (pdfObserver) { pdfObserver.disconnect(); pdfObserver = null; }
    pdfRendering.clear();
    pdfRendered.clear();
    if (pdfDoc) {
      if (pdfDoc.destroy) { try { pdfDoc.destroy(); } catch (_) {} }
      pdfDoc = null;
    }
    pdfLoadedLecId = lec.id;
    pdfRenderedSliceKey = sliceKey;

    stack.innerHTML = `<div class="pdf-status-msg">Loading <strong>${escapeHtml(lec.num)} — ${escapeHtml(lec.shortTitle)}</strong>…</div>`;
    document.getElementById('pdfTotalPages').textContent = oralSlice ? oralSlice.length : lec.pages;
    document.getElementById('pageJumpInput').value = 1;

    // Primary: Server-side PyMuPDF Instant Per-Slide Engine (zero 16MB downloads when running locally!)
    if (['localhost', '127.0.0.1'].includes(window.location.hostname)) {
      try {
        const infoUrl = `/api/pdf/info?path=${encodeURIComponent(lec.pdfRelPath)}`;
        const infoRes = await fetch(infoUrl, { cache: 'no-store' });
        if (infoRes.ok) {
          const info = await infoRes.json();
          if (info && info.ok && info.numPages > 0) {
            if (mySeq !== pdfLoadSeq || pdfLoadedLecId !== lec.id) return;
            pdfDoc = { mode: 'server', numPages: info.numPages, width: info.width, height: info.height, relPath: lec.pdfRelPath };
            pdfBaseWidth = info.width;
            buildPdfPageSlots(pdfDoc, lec, info.height / info.width, oralSlice);
            return;
          }
        }
      } catch (srvErr) {
        console.warn('Server per-slide API unavailable, falling back to PDF.js:', srvErr);
      }
    }

    if (typeof window.pdfjsLib === 'undefined') {
      stack.innerHTML = `<div class="pdf-status-msg">PDF engine unavailable. Run <strong>Launch PT Ortho Hub.bat</strong> to start the local server.</div>`;
      return;
    }

    const pdfUrl = encodeRelPath(lec.pdfRelPath);

    try {
      const doc = await loadPdfDocumentRobust(pdfUrl);
      if (mySeq !== pdfLoadSeq || pdfLoadedLecId !== lec.id) {
        try { doc.destroy(); } catch (_) {}
        return;
      }
      pdfDoc = doc;
      const samplePageNum = oralSlice ? Math.min(doc.numPages, oralSlice[0]) : 1;
      const firstPage = await doc.getPage(samplePageNum);
      if (mySeq !== pdfLoadSeq) return;
      const baseVp = firstPage.getViewport({ scale: 1 });
      pdfBaseWidth = baseVp.width;
      buildPdfPageSlots(doc, lec, baseVp.height / baseVp.width, oralSlice);
    } catch (err) {
      if (mySeq !== pdfLoadSeq) return;
      console.error('PDF load failed:', err);
      const isFileProto = window.location.protocol === 'file:';
      stack.innerHTML = `
        <div class="pdf-status-msg">
          <h3 style="color:var(--text);margin-bottom:8px;">Could not load PDF inside reader</h3>
          <p style="margin-bottom:10px;font-size:12.5px;">${
            isFileProto
              ? 'You opened <code>index.html</code> directly via <code>file://</code>. Double-click <strong>Launch PT Ortho Hub.bat</strong> to run the local server.'
              : `Error: <code>${escapeHtml(err && err.message ? err.message : String(err))}</code>`
          }</p>
          <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
            <button id="btnRetryPdf" class="btn-mini accent" style="padding:8px 14px;">Retry Loading</button>
            <a href="${pdfUrl}" target="_blank" class="btn-mini" style="display:inline-block;padding:8px 14px;text-decoration:none;">Open PDF in New Tab</a>
          </div>
        </div>
      `;
      const retry = document.getElementById('btnRetryPdf');
      if (retry) retry.addEventListener('click', () => ensurePdfLoaded(true));
    }
  }

  function buildPdfPageSlots(doc, lec, aspectRatio, oralSlice = null) {
    const stack = document.getElementById('pdfPagesStack');
    const scrollArea = document.getElementById('pdfScrollArea');
    const scale = getTargetPdfScale();
    const slotW = Math.round(pdfBaseWidth * scale);
    const slotH = Math.round(slotW * aspectRatio);

    pdfActiveSlideNums = oralSlice
      ? oralSlice.filter(n => n >= 1 && n <= doc.numPages)
      : Array.from({ length: doc.numPages }, (_, i) => i + 1);

    document.getElementById('pdfTotalPages').textContent = pdfActiveSlideNums.length;
    document.getElementById('zoomLabel').textContent = Math.round(scale * 100) + '%';
    document.getElementById('btnFitWidth').classList.toggle('active', pdfZoomMode === 'fit');

    if (pdfObserver) pdfObserver.disconnect();
    pdfRendering.clear();
    pdfRendered.clear();

    const isFiltered = Boolean(oralSlice);
    const frag = document.createDocumentFragment();
    pdfActiveSlideNums.forEach((actualPageNum, idx) => {
      const slot = document.createElement('div');
      slot.className = 'pdf-page-slot';
      slot.dataset.page = actualPageNum;
      slot.dataset.idx = idx + 1;
      slot.style.width = slotW + 'px';
      slot.style.height = slotH + 'px';
      const badgeTxt = isFiltered
        ? `Slide ${actualPageNum} · ${idx + 1}/${pdfActiveSlideNums.length} oral`
        : `${actualPageNum} / ${doc.numPages}`;
      slot.dataset.badge = badgeTxt;
      slot.innerHTML = `<span style="font-size:12px;color:#94a3b8;">Slide ${actualPageNum}</span><span class="pdf-page-num">${badgeTxt}</span>`;
      frag.appendChild(slot);
    });

    const eligCards = getEligibleCardsForLecture(lec);
    const endCard = document.createElement('div');
    endCard.className = 'pdf-end-card';
    endCard.innerHTML = `
      <h3>End of ${escapeHtml(lec.num)}${isFiltered ? ` (${pdfActiveSlideNums.length} Assigned Oral Slides)` : ''}</h3>
      <p>Lock it in right now: open the visual High-Yield Summary (with Recall Blur mode), then test yourself in Anki without peeking.</p>
      <div class="pdf-end-actions">
        <button class="btn-primary" id="btnEndToSummary">✦ Open High-Yield Summary</button>
        <button class="tb-btn active" id="btnEndToAnki" style="padding:9px 15px;">⚡ Drill ${eligCards.length} Anki Cards</button>
      </div>
    `;
    frag.appendChild(endCard);

    stack.innerHTML = '';
    stack.appendChild(frag);
    syncPdfHlToolbarUI();

    document.getElementById('btnEndToSummary').addEventListener('click', () => switchTab('summary'));
    document.getElementById('btnEndToAnki').addEventListener('click', () => {
      state.ankiScope = 'lecture';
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

    const ls = getLecState(lec.id);
    pdfRestoringScroll = true;
    requestAnimationFrame(() => {
      if (ls.scrollTop && ls.scrollTop > 0 && ls.scrollTop < scrollArea.scrollHeight) {
        scrollArea.scrollTop = ls.scrollTop;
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
      // Fast Server-Side PyMuPDF Per-Slide Renderer + Selectable Text Overlay
      if (doc.mode === 'server') {
        const wPx = Math.floor(doc.width * scale);
        const hPx = Math.floor(doc.height * scale);
        const dpi = Math.max(110, Math.min(200, Math.round(scale * 115)));
        const slideUrl = `/api/pdf/slide?path=${encodeURIComponent(doc.relPath)}&page=${pageNum}&dpi=${dpi}`;
        const textUrl = `/api/pdf/text?path=${encodeURIComponent(doc.relPath)}&page=${pageNum}`;

        const img = document.createElement('img');
        img.className = 'pdf-slide-img';
        img.alt = `Slide ${pageNum}`;
        img.decoding = 'async';

        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = () => reject(new Error(`Failed to render slide ${pageNum}`));
          img.src = slideUrl;
        });
        if (pdfDoc !== doc) return;

        slotEl.style.width = wPx + 'px';
        slotEl.style.height = hPx + 'px';

        const textLayer = document.createElement('div');
        textLayer.className = 'server-text-layer';

        const badge = document.createElement('span');
        badge.className = 'pdf-page-num';
        badge.textContent = slotEl.dataset.badge || `${pageNum} / ${doc.numPages}`;

        slotEl.innerHTML = '';
        slotEl.appendChild(img);
        slotEl.appendChild(textLayer);
        slotEl.appendChild(badge);
        renderPdfPageHighlights(pdfLoadedLecId, pageNum, slotEl);
        pdfRendered.add(pageNum);

        // Fetch selectable text spans asynchronously (non-blocking)
        fetch(textUrl, { cache: 'no-store' })
          .then(r => r.ok ? r.json() : null)
          .then(json => {
            if (!json || !json.ok || !Array.isArray(json.spans) || pdfDoc !== doc) return;
            const frag = document.createDocumentFragment();
            for (const sp of json.spans) {
              const el = document.createElement('span');
              el.textContent = sp.t + ' ';
              el.style.left = sp.x + '%';
              el.style.top = sp.y + '%';
              el.style.width = Math.max(0.5, sp.w) + '%';
              el.style.height = Math.max(0.8, sp.h) + '%';
              el.style.fontSize = Math.max(8, Math.round((sp.h / 100) * hPx * 0.85)) + 'px';
              frag.appendChild(el);
            }
            textLayer.appendChild(frag);
          })
          .catch(() => {});
        return;
      }

      // Fallback: Browser PDF.js canvas + textLayer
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
      renderPdfPageHighlights(pdfLoadedLecId, pageNum, slotEl);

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
      } catch (tlErr) {
        console.warn('Text layer warning slide', pageNum, tlErr);
      }

      pdfRendered.add(pageNum);
    } catch (e) {
      console.warn('Render error slide', pageNum, e);
    } finally {
      pdfRendering.delete(pageNum);
    }
  }

  function updatePdfScrollMetrics(persist = true) {
    if (!pdfDoc || !pdfLoadedLecId) return;
    const scrollArea = document.getElementById('pdfScrollArea');
    const stack = document.getElementById('pdfPagesStack');
    const slots = stack.querySelectorAll('.pdf-page-slot');
    if (!slots.length) return;

    const maxScroll = Math.max(1, scrollArea.scrollHeight - scrollArea.clientHeight);
    const pct = slots.length === 1
      ? 100
      : Math.max(0, Math.min(100, Math.round((scrollArea.scrollTop / maxScroll) * 100)));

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
      const ls = getLecState(pdfLoadedLecId);
      ls.readPct = pct;
      ls.maxPct = pct;
      ls.lastPage = curIdx;
      ls.scrollTop = Math.round(scrollArea.scrollTop);
      scheduleSave();
      const sideRow = document.querySelector(`.lec-item[data-lec="${pdfLoadedLecId}"]`);
      if (sideRow) {
        const bar = sideRow.querySelector('.micro-bar-fill');
        const txt = sideRow.querySelector('.micro-pct');
        if (bar) bar.style.width = ls.readPct + '%';
        if (txt) txt.textContent = ls.readPct + '%';
      }
    }
  }

  function jumpToPdfSlot(slotIdx, smooth = true) {
    if (!pdfDoc) return;
    const clamped = Math.max(1, Math.min(pdfActiveSlideNums.length, Number(slotIdx) || 1));
    const slot = document.querySelector(`.pdf-page-slot[data-idx="${clamped}"]`);
    const scrollArea = document.getElementById('pdfScrollArea');
    if (slot) {
      scrollArea.scrollTo({ top: Math.max(0, slot.offsetTop - 16), behavior: smooth ? 'smooth' : 'auto' });
    }
  }

  function rebuildPdfZoom() {
    if (!pdfDoc || !pdfLoadedLecId) return;
    const lec = LEC_MAP[pdfLoadedLecId];
    const oralSlice = getOralSlideListForLecture(lec);
    if (pdfDoc.mode === 'server') {
      buildPdfPageSlots(pdfDoc, lec, pdfDoc.height / pdfDoc.width, oralSlice);
      return;
    }
    pdfDoc.getPage(oralSlice ? oralSlice[0] : 1).then(p => {
      const vp = p.getViewport({ scale: 1 });
      buildPdfPageSlots(pdfDoc, lec, vp.height / vp.width, oralSlice);
    });
  }

  // ==================== LECTURE HIGHLIGHTER ENGINE (PDF SLIDES) ====================
  function getPdfPageHighlights(lecId, pageNum) {
    ensureHighlightsState();
    const lecMap = state.pdfHighlights[lecId];
    if (!lecMap || !Array.isArray(lecMap[pageNum])) return [];
    return lecMap[pageNum];
  }

  function addPdfPageHighlights(lecId, pageNum, items) {
    if (!lecId || !items.length) return;
    ensureHighlightsState();
    if (!state.pdfHighlights[lecId]) state.pdfHighlights[lecId] = {};
    if (!Array.isArray(state.pdfHighlights[lecId][pageNum])) state.pdfHighlights[lecId][pageNum] = [];
    state.pdfHighlights[lecId][pageNum].push(...items);
  }

  function countLecturePdfHighlights(lecId) {
    ensureHighlightsState();
    const lecMap = state.pdfHighlights[lecId];
    if (!lecMap) return 0;
    let count = 0;
    for (const arr of Object.values(lecMap)) {
      if (Array.isArray(arr)) count += arr.length;
    }
    return count;
  }

  function renderPdfPageHighlights(lecId, pageNum, slotEl) {
    if (!slotEl) return;
    let layer = slotEl.querySelector('.pdf-hl-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'pdf-hl-layer';
      const badge = slotEl.querySelector('.pdf-page-num');
      if (badge) slotEl.insertBefore(layer, badge);
      else slotEl.appendChild(layer);
    }
    const items = lecId ? getPdfPageHighlights(lecId, pageNum) : [];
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
    if (!pdfLoadedLecId) return;
    document.querySelectorAll('#pdfPagesStack .pdf-page-slot').forEach(slot => {
      const pNum = Number(slot.dataset.page);
      if (pNum && slot.querySelector('.pdf-hl-layer')) {
        renderPdfPageHighlights(pdfLoadedLecId, pNum, slot);
      }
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
      const hasAny = Boolean(pdfLoadedLecId && countLecturePdfHighlights(pdfLoadedLecId) > 0);
      btnUndo.disabled = !hasAny;
      btnUndo.style.opacity = hasAny ? '1' : '0.45';
    }
    if (stack) {
      stack.classList.toggle('hl-draw-mode', hlActive && !hlEraser);
      stack.classList.toggle('hl-erase-mode', hlActive && hlEraser);
    }
  }

  function highlightPdfSelection() {
    if (!pdfLoadedLecId) return false;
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
    const round2 = (v) => Math.round(v * 100) / 100;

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
        id: `h_${ts}_${Math.random().toString(36).slice(2, 6)}`,
        x: round2(x), y: round2(y), w: round2(w), h: round2(h),
        color: hlColor, ts
      });
    }

    if (!byPage.size) return false;
    for (const [pNum, entry] of byPage.entries()) {
      addPdfPageHighlights(pdfLoadedLecId, pNum, entry.items);
      renderPdfPageHighlights(pdfLoadedLecId, pNum, entry.slot);
    }
    sel.removeAllRanges();
    scheduleSave();
    syncPdfHlToolbarUI();
    return true;
  }

  function undoLastPdfHighlight() {
    if (!pdfLoadedLecId) return;
    ensureHighlightsState();
    const lecMap = state.pdfHighlights[pdfLoadedLecId];
    if (!lecMap) return;

    let maxTs = -1;
    let fallbackPage = null;
    for (const [pKey, arr] of Object.entries(lecMap)) {
      if (!Array.isArray(arr) || !arr.length) continue;
      fallbackPage = pKey;
      for (const h of arr) {
        if ((h.ts || 0) > maxTs) maxTs = h.ts || 0;
      }
    }
    if (fallbackPage === null) return;

    const touchedPages = new Set();
    if (maxTs > 0) {
      for (const [pKey, arr] of Object.entries(lecMap)) {
        if (!Array.isArray(arr)) continue;
        const before = arr.length;
        const next = arr.filter(h => (h.ts || 0) !== maxTs);
        if (next.length !== before) {
          touchedPages.add(Number(pKey));
          if (next.length) lecMap[pKey] = next;
          else delete lecMap[pKey];
        }
      }
    } else {
      lecMap[fallbackPage].pop();
      if (!lecMap[fallbackPage].length) delete lecMap[fallbackPage];
      touchedPages.add(Number(fallbackPage));
    }

    for (const pNum of touchedPages) {
      const slot = document.querySelector(`#pdfPagesStack .pdf-page-slot[data-page="${pNum}"]`);
      if (slot) renderPdfPageHighlights(pdfLoadedLecId, pNum, slot);
    }
    scheduleSave();
    syncPdfHlToolbarUI();
  }

  function bindPdfHighlighterPointerEvents() {
    const stack = document.getElementById('pdfPagesStack');
    if (!stack) return;
    const clamp = (v) => Math.max(0, Math.min(100, v));
    const round2 = (v) => Math.round(v * 100) / 100;

    stack.addEventListener('pointerdown', (e) => {
      if (!hlActive || !pdfLoadedLecId) return;

      // Eraser mode: click any highlight box to delete it
      if (hlEraser) {
        const box = e.target.closest('.pdf-hl-box');
        if (!box || box.classList.contains('pdf-hl-preview')) return;
        e.preventDefault();
        const pNum = Number(box.dataset.page);
        const hlId = box.dataset.hlId;
        ensureHighlightsState();
        const lecMap = state.pdfHighlights[pdfLoadedLecId];
        if (lecMap && Array.isArray(lecMap[pNum])) {
          lecMap[pNum] = lecMap[pNum].filter(h => h.id !== hlId);
          if (!lecMap[pNum].length) delete lecMap[pNum];
          const slot = box.closest('.pdf-page-slot');
          renderPdfPageHighlights(pdfLoadedLecId, pNum, slot);
          scheduleSave();
          syncPdfHlToolbarUI();
        }
        return;
      }

      // Draw mode: drag anywhere on a slide (works on both text & image slides)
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

      hlDrag = {
        pointerId: e.pointerId,
        layer,
        slot,
        pageNum: Number(slot.dataset.page),
        startX,
        startY,
        curX: startX,
        curY: startY,
        preview
      };
    });

    stack.addEventListener('pointermove', (e) => {
      if (!hlDrag || e.pointerId !== hlDrag.pointerId) return;
      const rect = hlDrag.slot.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      hlDrag.curX = clamp(((e.clientX - rect.left) / rect.width) * 100);
      hlDrag.curY = clamp(((e.clientY - rect.top) / rect.height) * 100);
      const x = Math.min(hlDrag.startX, hlDrag.curX);
      const y = Math.min(hlDrag.startY, hlDrag.curY);
      const w = Math.abs(hlDrag.curX - hlDrag.startX);
      const h = Math.abs(hlDrag.curY - hlDrag.startY);
      hlDrag.preview.style.left = x + '%';
      hlDrag.preview.style.top = y + '%';
      hlDrag.preview.style.width = w + '%';
      hlDrag.preview.style.height = h + '%';
    });

    const finishDrag = (e, commit) => {
      if (!hlDrag || e.pointerId !== hlDrag.pointerId) return;
      const drag = hlDrag;
      hlDrag = null;
      try { drag.layer.releasePointerCapture(e.pointerId); } catch (_) {}
      if (drag.preview && drag.preview.parentNode) drag.preview.parentNode.removeChild(drag.preview);

      if (!commit || !pdfLoadedLecId) return;
      const x = Math.min(drag.startX, drag.curX);
      const y = Math.min(drag.startY, drag.curY);
      const w = Math.abs(drag.curX - drag.startX);
      const h = Math.abs(drag.curY - drag.startY);
      if (w < 0.8 || h < 0.5) return;

      const ts = Date.now();
      addPdfPageHighlights(pdfLoadedLecId, drag.pageNum, [{
        id: `h_${ts}_${Math.random().toString(36).slice(2, 6)}`,
        x: round2(x), y: round2(y), w: round2(w), h: round2(h),
        color: hlColor, ts
      }]);
      renderPdfPageHighlights(pdfLoadedLecId, drag.pageNum, drag.slot);
      scheduleSave();
      syncPdfHlToolbarUI();
    };

    stack.addEventListener('pointerup', (e) => finishDrag(e, true));
    stack.addEventListener('pointercancel', (e) => finishDrag(e, false));
  }

  // ==================== TAB 3: HIGH-YIELD VISUAL SUMMARY ====================
  function slugKey(str) {
    return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 28) || 'sec';
  }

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
    const lec = LEC_MAP[state.activeLecId];
    if (!lec) return;
    const root = document.getElementById('summaryRoot');
    if (state.examMode === 'oral' && !isOralIncluded(lec)) {
      renderWrittenOnlyGuard(root, lec);
      return;
    }

    ensureHighlightsState();
    const sumHlMap = state.summaryHighlights[lec.id] || {};
    const hlCls = (key) => {
      const c = sumHlMap[key];
      return ['yellow', 'green', 'pink', 'blue'].includes(c) ? `sum-hl-${c}` : '';
    };

    const ls = getLecState(lec.id);
    const o = lec.oral2027 || {};
    const isOralMode = state.examMode === 'oral';
    const eligCards = getEligibleCardsForLecture(lec);
    const eligMcqs = getEligibleMcqsForLecture(lec);
    const visibleTakeaways = getVisibleTakeaways(lec);
    const visibleTraps = getVisibleTraps(lec);

    const trapsHtml = visibleTraps.length ? `
      <div class="traps-banner">
        <h3>⚠️ ${isOralMode ? 'Examiner Oral Traps — Strictly In-Scope' : 'High-Yield Exam Traps (Oral + Written)'}</h3>
        <ul>${visibleTraps.map((t, ti) => {
          const key = `trap:${slugKey(t)}:${ti}`;
          return `<li data-shl-key="${escapeHtml(key)}" class="${hlCls(key)}">${formatClinicalText(t)}</li>`;
        }).join('')}</ul>
      </div>
    ` : '';

    const mnemonicsHtml = lec.summary.mnemonics && lec.summary.mnemonics.length ? `
      <div class="mnemonic-wrap">
        <h3>🧠 Memory Hooks &amp; Mnemonics</h3>
        ${lec.summary.mnemonics.map((m, mi) => {
          const key = `mn:${mi}`;
          return `
            <div class="mnemonic-item ${hlCls(key)}" data-shl-key="${key}">
              <div class="mn-phrase">${escapeHtml(m.title)} — ${escapeHtml(m.phrase)}</div>
              <div class="mn-meaning">${formatClinicalText(m.meaning)}</div>
            </div>
          `;
        }).join('')}
      </div>
    ` : '';

    const rapidHtml = lec.summary.oralMustKnow && lec.summary.oralMustKnow.length ? `
      <div class="rapid-strip">
        <h3>✦ Lock-In Rapid-Fire Facts (${isOralMode ? 'Say These Cold in Oral' : 'Core Must-Know Facts'})</h3>
        <div class="rapid-list">
          ${lec.summary.oralMustKnow.map((item, idx) => {
            const key = `rapid:${idx}`;
            return `
              <div class="rapid-item ${hlCls(key)}" data-shl-key="${key}">
                <span class="rapid-num">${idx + 1}</span>
                <span>${formatClinicalText(item)}</span>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    ` : '';

    // Build summary cards; in Full Written mode, insert a clean divider before Written-Only sections
    const oralSecs = visibleTakeaways.filter(s => s.scope === 'oral');
    const writtenSecs = visibleTakeaways.filter(s => s.scope !== 'oral');
    const renderCard = (sec) => {
      const p = classifyPillar(sec.heading);
      const isWr = sec.scope !== 'oral';
      const secPrefix = `${isWr ? 'w' : 'o'}:${slugKey(sec.heading)}`;
      const chip = sec.slides
        ? `<span class="slide-ref-chip ${isWr ? 'written' : ''}">${escapeHtml(sec.slides)}</span>`
        : `<span class="pillar-tag">${isWr && !isOralMode ? 'Written Only' : p.label}</span>`;
      return `
        <div class="sum-card ${p.cls}">
          <div class="sum-card-head">
            <h3><span>${p.icon}</span><span>${escapeHtml(sec.heading)}</span></h3>
            ${chip}
          </div>
          <div class="sum-card-body">
            <ul>${sec.bullets.map((b, bi) => {
              const key = `${secPrefix}:${bi}`;
              return `<li data-shl-key="${escapeHtml(key)}" class="${hlCls(key)}">${formatClinicalText(b)}</li>`;
            }).join('')}</ul>
          </div>
        </div>
      `;
    };

    let cardsGridHtml = '';
    if (isOralMode) {
      cardsGridHtml = oralSecs.map(renderCard).join('');
    } else {
      cardsGridHtml = oralSecs.map(renderCard).join('');
      if (oralSecs.length && writtenSecs.length) {
        cardsGridHtml += `
          <div class="written-section-divider">
            <span>📚 Written Final Only — Additional Slides &amp; PT Treatment Protocols</span>
            <span style="font-size:11px;color:var(--text-muted);">Hidden automatically when you switch back to Oral Mode</span>
          </div>
        `;
      }
      cardsGridHtml += writtenSecs.map(renderCard).join('');
    }

    const slideCountLabel = isOralMode && o.slides && o.slides.length
      ? `${o.slides.length} oral slides (of ${lec.pages})`
      : `${lec.pages} slides`;

    root.innerHTML = `
      <div id="summaryContentWrap" class="${summaryBlurMode ? 'blur-active' : ''} ${hlActive ? 'sum-hl-mode' : ''}">
        <div class="summary-hero">
          <div>
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;flex-wrap:wrap;">
              <span class="tier-pill ${isOralMode ? 't1' : 't4'}">
                ${isOralMode ? `🎯 Oral Scope · ${escapeHtml(o.label)}` : `📚 Full Written · ${o.included ? 'Oral + Written' : 'Written Only'}`}
              </span>
              <span style="font-size:12px;color:var(--text-muted);">${escapeHtml(lec.instructor)} · ${slideCountLabel}</span>
            </div>
            <h1 style="font-size:20px;font-weight:800;letter-spacing:-0.3px;">${escapeHtml(lec.num)} — ${escapeHtml(lec.shortTitle)}</h1>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <div class="sum-hl-bar">
              <button id="btnSumHighlight" class="tb-btn ${hlActive ? 'active' : ''}" title="Highlight mode — click any bullet, trap, mnemonic, or fact (Shortcut: H)">
                ${hlActive ? '🖍️ Highlight: ON' : '🖍️ Highlight'}
              </button>
              <div id="sumHlSwatches" class="hl-swatches ${hlActive ? '' : 'hidden'}">
                ${['yellow', 'green', 'pink', 'blue'].map(c => `<button class="hl-swatch ${c} ${hlColor === c ? 'active' : ''}" data-sum-hl-color="${c}" title="${c[0].toUpperCase() + c.slice(1)} highlighter" aria-label="${c}"></button>`).join('')}
              </div>
            </div>
            <button id="btnToggleBlur" class="tb-btn ${summaryBlurMode ? 'active' : ''}" title="Blur highlighted numbers, tests & red flags for instant self-testing">
              ${summaryBlurMode ? '👁️ Blur: ON (Tap)' : '👁️ Recall Blur'}
            </button>
            <div class="mastery-pills">
              ${['red', 'yellow', 'green'].map(lvl => `
                <button class="m-pill ${lvl} ${ls.mastery === lvl ? 'active' : ''}" data-sum-m="${lvl}">
                  ${lvl === 'red' ? 'Red' : lvl === 'yellow' ? 'Yellow' : 'Green'}
                </button>
              `).join('')}
            </div>
            <button id="btnSumToAnki" class="anki-toggle-btn">⚡ Drill ${eligCards.length} Cards</button>
          </div>
        </div>

        ${renderScopeCalloutHtml(lec)}
        ${trapsHtml}

        <div class="summary-grid">
          ${cardsGridHtml}
        </div>

        ${mnemonicsHtml}
        ${rapidHtml}

        <div style="display:flex;justify-content:space-between;align-items:center;padding-top:8px;flex-wrap:wrap;gap:10px;">
          <button id="btnSumBackPdf" class="tb-btn" style="padding:9px 14px;">← Open Filtered PDF</button>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button id="btnSumToMcq" class="tb-btn" style="padding:9px 14px;">✅ Practice ${eligMcqs.length} MCQs</button>
            <button id="btnSumBottomAnki" class="btn-primary">Start Active Recall (${eligCards.length} Anki Cards) →</button>
          </div>
        </div>
      </div>
    `;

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
        if (!state.summaryHighlights[lec.id]) state.summaryHighlights[lec.id] = {};
        const cur = state.summaryHighlights[lec.id][key];
        el.classList.remove('sum-hl-yellow', 'sum-hl-green', 'sum-hl-pink', 'sum-hl-blue');
        if (cur === hlColor) {
          delete state.summaryHighlights[lec.id][key];
        } else {
          state.summaryHighlights[lec.id][key] = hlColor;
          el.classList.add(`sum-hl-${hlColor}`);
        }
        scheduleSave();
      });
    });

    document.getElementById('btnToggleBlur').addEventListener('click', () => {
      summaryBlurMode = !summaryBlurMode;
      renderSummary();
    });
    root.querySelectorAll('.hl-num, .hl-test, .hl-warn').forEach(el => {
      el.addEventListener('click', () => {
        if (summaryBlurMode && !hlActive) el.classList.toggle('revealed');
      });
    });
    root.querySelectorAll('[data-sum-m]').forEach(btn => {
      btn.addEventListener('click', () => setMastery(lec.id, btn.dataset.sumM));
    });
    const goAnki = () => {
      state.ankiScope = 'lecture';
      state.ankiMode = 'due';
      currentCard = null;
      answerRevealed = false;
      switchTab('anki');
    };
    document.getElementById('btnSumToAnki').addEventListener('click', goAnki);
    document.getElementById('btnSumBottomAnki').addEventListener('click', goAnki);
    document.getElementById('btnSumBackPdf').addEventListener('click', () => switchTab('reader'));
    document.getElementById('btnSumToMcq').addEventListener('click', () => switchTab('mcq'));
  }

  // ==================== TAB 4: ANKI & WEIGHTED SPINNER ====================
  function getActiveCardPool() {
    if (state.ankiScope === 'lecture') {
      const lec = LEC_MAP[state.activeLecId] || getScopeLectures()[0] || LECTURES[0];
      return getEligibleCardsForLecture(lec);
    }
    return getEligibleCardsGlobal();
  }

  function pickNextCard(forceSpin = false) {
    const pool = getActiveCardPool();
    if (!pool.length) { currentCard = null; return; }
    const now = Date.now();

    if (state.ankiMode === 'spinner' || forceSpin) {
      const weights = pool.map(c => {
        const lec = LEC_MAP[c.lecId];
        const cs = state.cards[c.id];
        let w = Math.max(1, (lec.oralHits || 1)) * (c.weight || 1);
        if (cs) {
          if (cs.lastRating === 1) w *= 2.8;
          else if (cs.lastRating === 2) w *= 1.8;
          else if (cs.dueAt > now) w *= 0.3;
        } else {
          w *= 1.3;
        }
        if (currentCard && c.id === currentCard.id && pool.length > 1) w *= 0.05;
        return w;
      });
      const total = weights.reduce((a, b) => a + b, 0);
      let r = Math.random() * total;
      for (let i = 0; i < pool.length; i++) {
        r -= weights[i];
        if (r <= 0) { currentCard = pool[i]; answerRevealed = false; return; }
      }
      currentCard = pool[0];
      answerRevealed = false;
      return;
    }

    const overdue = pool.filter(c => state.cards[c.id] && state.cards[c.id].dueAt <= now)
      .sort((a, b) => state.cards[a.id].dueAt - state.cards[b.id].dueAt);
    if (overdue.length) { currentCard = overdue[0]; answerRevealed = false; return; }

    const unseen = pool.filter(c => !state.cards[c.id])
      .sort((a, b) => {
        const la = LEC_MAP[a.lecId], lb = LEC_MAP[b.lecId];
        return (lb.oralHits - la.oralHits) || ((b.weight || 1) - (a.weight || 1));
      });
    if (unseen.length) { currentCard = unseen[0]; answerRevealed = false; return; }

    currentCard = null;
    answerRevealed = false;
  }

  function rateCurrentCard(rating) {
    if (!currentCard) return;
    const cs = getCardState(currentCard.id);
    const next = computeNextSchedule(cs, rating);
    state.cards[currentCard.id] = {
      reps: next.reps,
      ease: next.ease,
      intervalMs: next.intervalMs,
      dueAt: Date.now() + next.intervalMs,
      lastRating: rating,
      reviews: (cs.reviews || 0) + 1
    };
    sessionCount += 1;

    const lec = LEC_MAP[currentCard.lecId];
    if (lec) {
      const ls = getLecState(lec.id);
      const elig = getEligibleCardsForLecture(lec);
      const allMastered = elig.length > 0 && elig.every(c => isCardMastered(c.id));
      if (allMastered && ls.mastery !== 'green') ls.mastery = 'green';
      else if (ls.mastery === 'none') ls.mastery = rating <= 2 ? 'red' : 'yellow';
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
    cs.lastRating = 1;
    cs.intervalMs = 0;
    cs.dueAt = Date.now();
    // If lecture was green because all cards were mastered, downgrade to yellow
    const card = ALL_CARDS.find(c => c.id === cardId);
    if (card && LEC_MAP[card.lecId]) {
      const ls = getLecState(card.lecId);
      if (ls.mastery === 'green') ls.mastery = 'yellow';
    }
    scheduleSave();
    renderSidebar();
    updateTopbar();
    renderAnki();
  }

  function renderAnki() {
    const root = document.getElementById('ankiRoot');
    const isOralMode = state.examMode === 'oral';
    const scopeLecs = getScopeLectures();
    const lec = LEC_MAP[state.activeLecId] || scopeLecs[0] || LECTURES[0];

    if (isOralMode && state.ankiScope === 'lecture' && !isOralIncluded(lec)) {
      renderWrittenOnlyGuard(root, lec);
      return;
    }

    const lecPool = getEligibleCardsForLecture(lec);
    const globalPool = getEligibleCardsGlobal();
    const pool = getActiveCardPool();
    const now = Date.now();
    const dueCount = pool.filter(c => isCardDue(c.id, now)).length;
    const masteredPool = pool.filter(c => isCardMastered(c.id));
    const masteredCount = masteredPool.length;
    const hiddenCount = lec.cards.length - lecPool.length;
    const oralLecCount = LECTURES.filter(isOralIncluded).length;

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
              <h2 style="font-size:19px;font-weight:800;margin-bottom:6px;">No Mastered Questions Yet</h2>
              <p style="color:var(--text-muted);margin-bottom:18px;max-width:440px;">
                Rate any question <strong>3 · Good</strong> or <strong>4 · Easy</strong> in Spaced Rep or Weighted Spinner and it will show up here for quick review.
              </p>
              <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
                <button id="btnMasteredGoSpin" class="btn-primary">🎲 Start Weighted Spinner</button>
                <button id="btnMasteredGoDue" class="tb-btn" style="padding:9px 14px;">⚡ Start Spaced Rep (${dueCount} due)</button>
              </div>
            </div>
          </div>
        `;
      } else {
        const pctMastered = Math.round((masteredCount / Math.max(1, pool.length)) * 100);
        bodyHtml = `
          <div class="mastered-toolbar">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <span class="mastered-badge">✓ ${masteredCount} of ${pool.length} Mastered (${pctMastered}%)</span>
              <span style="font-size:12px;color:var(--text-muted);">
                ${state.ankiScope === 'lecture' ? `${escapeHtml(lec.num)} — ${escapeHtml(lec.shortTitle)}` : (isOralMode ? `All ${oralLecCount} Official Oral Lectures` : `All ${LECTURES.length} Written Final Lectures`)}
              </span>
            </div>
            <button id="btnToggleMasteredAns" class="tb-btn ${masteredHideAnswers ? 'active' : ''}">
              ${masteredHideAnswers ? '👁️ Show All Answers' : '🙈 Hide Answers (Self-Test)'}
            </button>
          </div>
          <div class="card-bank-list">
            ${masteredPool.map((c, idx) => {
              const cLec = LEC_MAP[c.lecId];
              const cs = state.cards[c.id];
              const ratingLabel = cs && cs.lastRating === 4 ? 'Easy' : 'Good';
              const nextStr = cs && cs.dueAt > now ? `Next in ${formatInterval(cs.dueAt - now)}` : 'Due soon';
              const scopeTag = !isOralMode
                ? `<span class="fc-tag ${c.oral ? 'hot' : ''}">${c.oral ? 'Oral + Written' : 'Written Only'}</span>`
                : '';
              return `
                <div class="bank-item mastered-item">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;">
                    <div class="fc-tags">
                      <span class="fc-tag">#${idx + 1} · ${escapeHtml(cLec.num)} · ${escapeHtml(cLec.shortTitle)}</span>
                      ${c.slides ? `<span class="slide-ref-chip ${c.oral ? '' : 'written'}">${escapeHtml(c.slides)}</span>` : ''}
                      ${scopeTag}
                      <span class="mastered-pill-sm">✓ ${ratingLabel} · ${cs ? cs.reviews : 1}×</span>
                    </div>
                    <div style="display:flex;align-items:center;gap:8px;">
                      <span style="font-size:11px;color:var(--text-muted);font-weight:600;">${nextStr}</span>
                      <button class="tb-btn btn-requeue" data-unmaster="${c.id}" title="Move this question back into your Due / Spinner review queue">↺ Re-queue</button>
                    </div>
                  </div>
                  <div class="bank-q">${escapeHtml(c.q)}</div>
                  <div class="bank-a ${masteredHideAnswers ? 'is-blurred-ans' : ''}" data-toggle-ans="${c.id}" title="${masteredHideAnswers ? 'Click to peek at answer' : ''}">
                    ${formatClinicalText(c.a)}
                  </div>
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
            const cLec = LEC_MAP[c.lecId];
            const cs = state.cards[c.id];
            const isM = isCardMastered(c.id);
            const status = !cs ? 'Unseen' : cs.dueAt <= now ? 'Due Now' : `Next in ${formatInterval(cs.dueAt - now)}`;
            const scopeTag = !isOralMode
              ? `<span class="fc-tag ${c.oral ? 'hot' : ''}">${c.oral ? 'Oral + Written' : 'Written Only'}</span>`
              : '';
            return `
              <div class="bank-item ${isM ? 'mastered-item' : ''}">
                <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:5px;flex-wrap:wrap;">
                  <div class="fc-tags">
                    <span class="fc-tag">#${idx + 1} · ${escapeHtml(cLec.num)}</span>
                    ${c.slides ? `<span class="slide-ref-chip ${c.oral ? '' : 'written'}">${escapeHtml(c.slides)}</span>` : ''}
                    ${scopeTag}
                    ${isM ? `<span class="mastered-pill-sm">✓ Mastered</span>` : ''}
                    <span class="fc-tag ${c.weight >= 5 ? 'hot' : ''}">${escapeHtml(c.tag || 'Core')}</span>
                  </div>
                  <span style="font-size:11px;color:var(--text-muted);font-weight:600;">${status}</span>
                </div>
                <div class="bank-q">${escapeHtml(c.q)}</div>
                <div class="bank-a">${formatClinicalText(c.a)}</div>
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
            <h2 style="font-size:19px;font-weight:800;margin-bottom:6px;">All caught up on this deck!</h2>
            <p style="color:var(--text-muted);margin-bottom:18px;">
              ${masteredCount}/${pool.length} cards mastered.
              ${isFinite(nextDueMs) && nextDueMs > 0 ? `Next spaced review in <strong>${formatInterval(nextDueMs)}</strong>.` : ''}
            </p>
            <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
              <button id="btnSwitchSpinner" class="btn-primary">🎲 Practice with Weighted Spinner</button>
              ${masteredCount > 0 ? `<button id="btnSwitchMastered" class="tb-btn" style="padding:9px 14px;">✓ View Mastered (${masteredCount})</button>` : ''}
              ${state.ankiScope === 'lecture' ? `<button id="btnSwitchAllScope" class="tb-btn" style="padding:9px 14px;">Switch to All ${isOralMode ? `${oralLecCount} Oral Lectures` : `${LECTURES.length} Lectures`}</button>` : ''}
            </div>
          </div>
        </div>
      `;
    } else {
      const cLec = LEC_MAP[currentCard.lecId];
      const cs = getCardState(currentCard.id);
      const intAgain = formatInterval(computeNextSchedule(cs, 1).intervalMs);
      const intHard = formatInterval(computeNextSchedule(cs, 2).intervalMs);
      const intGood = formatInterval(computeNextSchedule(cs, 3).intervalMs);
      const intEasy = formatInterval(computeNextSchedule(cs, 4).intervalMs);

      bodyHtml = `
        <div id="flashcardBox" class="flashcard">
          <div>
            <div class="fc-meta">
              <div class="fc-tags">
                <span class="fc-tag">${escapeHtml(cLec.num)} · ${escapeHtml(cLec.shortTitle)}</span>
                ${currentCard.slides ? `<span class="slide-ref-chip ${currentCard.oral ? '' : 'written'}">${escapeHtml(currentCard.slides)}</span>` : ''}
                <span class="fc-tag ${currentCard.weight >= 5 ? 'hot' : ''}">${escapeHtml(currentCard.tag || 'Oral Core')}</span>
                ${!isOralMode ? `<span class="fc-tag">${currentCard.oral ? 'Oral + Written' : 'Written Only'}</span>` : ''}
              </div>
              <div style="display:flex;align-items:center;gap:8px;">
                ${state.ankiMode === 'spinner' ? `<button id="btnSpinAgain" class="tb-btn active">🎲 Spin Next</button>` : ''}
                <span style="font-size:11.5px;color:var(--text-muted);font-weight:600;">
                  ${cs.reviews ? `Reviewed ${cs.reviews}×` : 'New Card'}
                </span>
              </div>
            </div>

            <div class="fc-question">${escapeHtml(currentCard.q)}</div>

            ${answerRevealed ? `<div class="fc-answer">${formatClinicalText(currentCard.a)}</div>` : ''}
          </div>

          <div class="fc-actions">
            ${!answerRevealed ? `
              <button id="btnReveal" class="btn-reveal">Reveal Answer (Space)</button>
            ` : `
              <div class="rating-row">
                <button class="rate-btn again" data-rate="1">
                  <span class="r-name">1 · Again</span>
                  <span class="r-int">${intAgain}</span>
                </button>
                <button class="rate-btn hard" data-rate="2">
                  <span class="r-name">2 · Hard</span>
                  <span class="r-int">${intHard}</span>
                </button>
                <button class="rate-btn good" data-rate="3">
                  <span class="r-name">3 · Good</span>
                  <span class="r-int">${intGood}</span>
                </button>
                <button class="rate-btn easy" data-rate="4">
                  <span class="r-name">4 · Easy</span>
                  <span class="r-int">${intEasy}</span>
                </button>
              </div>
            `}
          </div>
        </div>
        <div class="kbd-hint">
          Shortcuts: <kbd>Space</kbd> Reveal &nbsp;·&nbsp; <kbd>1</kbd>–<kbd>4</kbd> Rate &nbsp;·&nbsp; <kbd>A</kbd> Toggle Anki
        </div>
      `;
    }

    const filterNote = (isOralMode && state.ankiScope === 'lecture' && hiddenCount > 0)
      ? `<div style="font-size:11.5px;color:var(--accent);margin-bottom:10px;font-weight:600;">🎯 Strict Oral Filter Active: ${hiddenCount} out-of-scope / written-only card${hiddenCount > 1 ? 's' : ''} hidden for ${escapeHtml(lec.num)}. Switch to Full Written mode anytime to study them.</div>`
      : '';

    root.innerHTML = `
      <div class="anki-controls">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <div class="seg-group" title="Choose deck scope">
            <button class="seg-btn ${state.ankiScope === 'lecture' ? 'active' : ''}" data-scope="lecture">
              This Lecture (${lec.num} · ${lecPool.length})
            </button>
            <button class="seg-btn ${state.ankiScope === 'all' ? 'active' : ''}" data-scope="all">
              ${isOralMode ? `All ${oralLecCount} Oral Lecs (${globalPool.length})` : `All ${LECTURES.length} Written Lecs (${globalPool.length})`}
            </button>
          </div>

          <div class="seg-group" title="Choose study mode">
            <button class="seg-btn ${state.ankiMode === 'due' ? 'active' : ''}" data-mode="due">
              Spaced Rep (${dueCount} due)
            </button>
            <button class="seg-btn ${state.ankiMode === 'spinner' ? 'active' : ''}" data-mode="spinner">
              🎲 Weighted Spinner
            </button>
            <button class="seg-btn ${state.ankiMode === 'mastered' ? 'active' : ''}" data-mode="mastered">
              ✓ Mastered (${masteredCount})
            </button>
            <button class="seg-btn ${state.ankiMode === 'bank' ? 'active' : ''}" data-mode="bank">
              All Cards
            </button>
          </div>
        </div>

        <div style="font-size:12px;color:var(--text-muted);font-weight:600;">
          <button id="btnMasteredStatJump" style="font-size:12px;font-weight:600;color:var(--text-muted);padding:0;" title="Open Mastered questions list">
            Mastered: <strong style="color:var(--green)">${masteredCount}/${pool.length}</strong>
          </button> · Session: <strong>${sessionCount}</strong>
        </div>
      </div>

      ${filterNote}
      ${bodyHtml}
    `;

    root.querySelectorAll('[data-scope]').forEach(b => {
      b.addEventListener('click', () => {
        state.ankiScope = b.dataset.scope;
        currentCard = null;
        answerRevealed = false;
        scheduleSave();
        renderAnki();
      });
    });
    root.querySelectorAll('[data-mode]').forEach(b => {
      b.addEventListener('click', () => {
        state.ankiMode = b.dataset.mode;
        currentCard = null;
        answerRevealed = false;
        scheduleSave();
        renderAnki();
      });
    });

    const btnJumpM = document.getElementById('btnMasteredStatJump');
    if (btnJumpM) btnJumpM.addEventListener('click', () => { state.ankiMode = 'mastered'; scheduleSave(); renderAnki(); });
    const btnMGoSpin = document.getElementById('btnMasteredGoSpin');
    if (btnMGoSpin) btnMGoSpin.addEventListener('click', () => { state.ankiMode = 'spinner'; pickNextCard(true); scheduleSave(); renderAnki(); });
    const btnMGoDue = document.getElementById('btnMasteredGoDue');
    if (btnMGoDue) btnMGoDue.addEventListener('click', () => { state.ankiMode = 'due'; currentCard = null; scheduleSave(); renderAnki(); });
    const btnToggleMAns = document.getElementById('btnToggleMasteredAns');
    if (btnToggleMAns) btnToggleMAns.addEventListener('click', () => { masteredHideAnswers = !masteredHideAnswers; renderAnki(); });
    root.querySelectorAll('[data-unmaster]').forEach(b => {
      b.addEventListener('click', () => unmasterCard(b.dataset.unmaster));
    });
    root.querySelectorAll('[data-toggle-ans]').forEach(el => {
      el.addEventListener('click', () => {
        if (masteredHideAnswers) el.classList.toggle('is-peeked');
      });
    });

    const btnRev = document.getElementById('btnReveal');
    if (btnRev) btnRev.addEventListener('click', () => { answerRevealed = true; renderAnki(); });
    const btnSpin = document.getElementById('btnSpinAgain');
    if (btnSpin) {
      btnSpin.addEventListener('click', () => {
        const box = document.getElementById('flashcardBox');
        if (box) box.classList.add('spinning');
        setTimeout(() => { pickNextCard(true); renderAnki(); }, 120);
      });
    }
    const btnSwSpin = document.getElementById('btnSwitchSpinner');
    if (btnSwSpin) {
      btnSwSpin.addEventListener('click', () => { state.ankiMode = 'spinner'; pickNextCard(true); scheduleSave(); renderAnki(); });
    }
    const btnSwM = document.getElementById('btnSwitchMastered');
    if (btnSwM) {
      btnSwM.addEventListener('click', () => { state.ankiMode = 'mastered'; scheduleSave(); renderAnki(); });
    }
    const btnSwAll = document.getElementById('btnSwitchAllScope');
    if (btnSwAll) {
      btnSwAll.addEventListener('click', () => { state.ankiScope = 'all'; currentCard = null; scheduleSave(); renderAnki(); });
    }
    root.querySelectorAll('[data-rate]').forEach(b => {
      b.addEventListener('click', () => rateCurrentCard(Number(b.dataset.rate)));
    });
  }

  // ==================== TAB 5: STRICT MODE-SCOPED MCQ QUIZ ====================
  function ensureMcqState() {
    if (!state.mcqAnswers || typeof state.mcqAnswers !== 'object') state.mcqAnswers = {};
    if (!state.mcqBest || typeof state.mcqBest !== 'object') state.mcqBest = {};
  }

  function renderMcq() {
    ensureMcqState();
    const isOralMode = state.examMode === 'oral';
    const lec = LEC_MAP[state.activeLecId] || getScopeLectures()[0] || LECTURES[0];
    const root = document.getElementById('mcqRoot');

    if (isOralMode && !isOralIncluded(lec)) {
      renderWrittenOnlyGuard(root, lec);
      return;
    }

    const allQs = getEligibleMcqsForLecture(lec);
    const totalFullQs = (MCQS[lec.id] || []).length;
    const hiddenQs = totalFullQs - allQs.length;

    if (!allQs.length) {
      root.innerHTML = `<div class="mcq-card"><h3>No MCQs available in this scope for ${escapeHtml(lec.num)}.</h3></div>`;
      return;
    }

    const modeKey = `${state.examMode}:${lec.id}`;
    const ansMap = state.mcqAnswers[modeKey] || {};
    const revealAll = Boolean(mcqRevealedMap[modeKey]);
    const answeredCount = Object.keys(ansMap).length;
    const correctCount = allQs.reduce((s, q, i) => s + (ansMap[i] === q.answer ? 1 : 0), 0);
    const best = state.mcqBest[modeKey];
    const letters = ['A', 'B', 'C', 'D'];

    root.innerHTML = `
      <div class="mcq-header">
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;flex-wrap:wrap;">
            <span class="tier-pill ${isOralMode ? 't1' : 't4'}">
              ${escapeHtml(lec.num)} · ${allQs.length} ${isOralMode ? 'Oral-Only MCQs' : 'Full Written MCQs'}
            </span>
            <span style="font-size:12px;color:var(--text-muted);">${escapeHtml(lec.instructor)}</span>
            ${best !== undefined ? `<span class="tab-badge teal">Best: ${best}/${allQs.length}</span>` : ''}
          </div>
          <h1 style="font-size:19px;font-weight:800;letter-spacing:-0.3px;">${escapeHtml(lec.shortTitle)} — ${isOralMode ? 'Oral MCQ Check' : 'Full Final MCQ Check'}</h1>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="mcq-score-pill">Score: ${correctCount}/${allQs.length} (${answeredCount} answered)</span>
          <button id="btnMcqRevealAll" class="tb-btn ${revealAll ? 'active' : ''}">${revealAll ? 'Hide Key' : 'Show Answers'}</button>
          <button id="btnMcqReset" class="tb-btn">↺ Retry</button>
        </div>
      </div>

      ${isOralMode && hiddenQs > 0 ? `<div class="scope-callout dina" style="margin-bottom:14px;"><div>🎯 <strong>Strict Oral Filter Active:</strong> ${hiddenQs} out-of-scope / written-only MCQ${hiddenQs > 1 ? 's' : ''} hidden. Every question below is strictly inside ${escapeHtml(lec.instructor)}’s official oral scope.</div></div>` : ''}

      <div class="mcq-list">
        ${allQs.map((q, qi) => {
          const picked = ansMap[qi];
          const isAnswered = picked !== undefined;
          const isRight = isAnswered && picked === q.answer;
          const showKeyOnly = !isAnswered && revealAll;
          const cardCls = isAnswered ? (isRight ? 'is-correct' : 'is-wrong') : (showKeyOnly ? 'is-revealed-only' : '');
          const slideChip = q.slides ? `<span class="slide-ref-chip ${q.oral ? '' : 'written'}">${escapeHtml(q.slides)}</span>` : '';
          const wrBadge = (!isOralMode && !q.oral)
            ? `<span class="oral-scope-tag written">Written Only</span>`
            : '';

          return `
            <div class="mcq-card ${cardCls}">
              <div class="mcq-q-row">
                <div class="mcq-q"><span class="mcq-num">Q${qi + 1}</span>${escapeHtml(q.q)}</div>
                <div style="display:flex;gap:5px;flex-shrink:0;align-items:center;">${slideChip}${wrBadge}</div>
              </div>
              <div class="mcq-options">
                ${q.options.map((opt, oi) => {
                  let cls = '';
                  if (isAnswered) {
                    if (oi === q.answer) cls = 'correct';
                    else if (oi === picked) cls = 'wrong';
                  } else if (showKeyOnly && oi === q.answer) {
                    cls = 'revealed-correct';
                  }
                  return `
                    <button class="mcq-opt ${cls}" data-qi="${qi}" data-oi="${oi}" ${isAnswered ? 'disabled' : ''}>
                      <span class="mcq-opt-key">${letters[oi]}</span>
                      <span>${escapeHtml(opt)}</span>
                    </button>
                  `;
                }).join('')}
              </div>
              ${isAnswered ? `
                <div class="mcq-exp">
                  <strong>${isRight ? '✓ Correct!' : `✗ Answer: ${letters[q.answer]}`}</strong> — ${escapeHtml(q.exp)}
                </div>
              ` : showKeyOnly ? `
                <div class="mcq-exp">
                  <strong>👁️ Key: ${letters[q.answer]}</strong> (unanswered — not counted in score) — ${escapeHtml(q.exp)}
                </div>
              ` : ''}
            </div>
          `;
        }).join('')}
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <button id="btnMcqToAnki" class="tb-btn" style="padding:9px 14px;">← Back to Anki</button>
        <button id="btnMcqBottomRetry" class="btn-primary">↺ Retry All ${allQs.length} MCQs</button>
      </div>
    `;

    root.querySelectorAll('.mcq-opt').forEach(btn => {
      btn.addEventListener('click', () => {
        const qi = Number(btn.dataset.qi);
        const oi = Number(btn.dataset.oi);
        if (!state.mcqAnswers[modeKey]) state.mcqAnswers[modeKey] = {};
        if (state.mcqAnswers[modeKey][qi] !== undefined) return;
        state.mcqAnswers[modeKey][qi] = oi;
        const ans = state.mcqAnswers[modeKey];
        if (Object.keys(ans).length === allQs.length) {
          const score = allQs.reduce((s, q, i) => s + (ans[i] === q.answer ? 1 : 0), 0);
          state.mcqBest[modeKey] = Math.max(state.mcqBest[modeKey] || 0, score);
        }
        scheduleSave();
        updateTopbar();
        renderMcq();
      });
    });

    document.getElementById('btnMcqRevealAll').addEventListener('click', () => {
      mcqRevealedMap[modeKey] = !mcqRevealedMap[modeKey];
      renderMcq();
    });

    const resetQuiz = () => {
      delete state.mcqAnswers[modeKey];
      delete mcqRevealedMap[modeKey];
      scheduleSave();
      updateTopbar();
      renderMcq();
      document.getElementById('viewMcq').scrollTop = 0;
    };
    document.getElementById('btnMcqReset').addEventListener('click', resetQuiz);
    document.getElementById('btnMcqBottomRetry').addEventListener('click', resetQuiz);
    document.getElementById('btnMcqToAnki').addEventListener('click', () => switchTab('anki'));
  }

  // ==================== MASTER RENDER ====================
  function renderAll() {
    renderSidebar();
    updateTopbar();
    if (state.activeTab === 'hub') renderHub();
    else if (state.activeTab === 'overview') renderLectureOverview();
    else if (state.activeTab === 'reader') {
      ensurePdfLoaded(false);
      refreshAllVisiblePdfHighlights();
    }
    else if (state.activeTab === 'summary') renderSummary();
    else if (state.activeTab === 'anki') renderAnki();
    else if (state.activeTab === 'mcq') renderMcq();
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ==================== EVENT WIRING ====================
  function bindEvents() {
    document.getElementById('btnBrandHub').addEventListener('click', () => switchTab('hub'));
    document.getElementById('btnModeOral').addEventListener('click', () => setExamMode('oral'));
    document.getElementById('btnModeFinal').addEventListener('click', () => setExamMode('final'));

    document.getElementById('btnToggleSidebar').addEventListener('click', () => {
      document.getElementById('sidebar').classList.toggle('collapsed');
    });
    document.getElementById('btnCollapseSidebar').addEventListener('click', () => {
      document.getElementById('sidebar').classList.add('collapsed');
    });

    document.getElementById('sidebarSearch').addEventListener('input', (e) => {
      sidebarQuery = e.target.value;
      renderSidebar();
    });
    document.querySelectorAll('.sidebar-filters .chip-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        sidebarFilter = btn.dataset.filter;
        document.querySelectorAll('.sidebar-filters .chip-btn').forEach(b => b.classList.toggle('active', b === btn));
        renderSidebar();
      });
    });

    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    const qAnki = document.getElementById('btnQuickAnki');
    if (qAnki) qAnki.addEventListener('click', toggleQuickAnki);
    const savePill = document.getElementById('savePill');
    if (savePill) savePill.addEventListener('click', promptCloudSyncKey);
    const sbSync = document.getElementById('btnSidebarSync');
    if (sbSync) sbSync.addEventListener('click', promptCloudSyncKey);
    document.getElementById('btnTheme').addEventListener('click', toggleTheme);

    document.getElementById('btnExport').addEventListener('click', exportBackup);
    document.getElementById('btnImport').addEventListener('click', () => document.getElementById('importInput').click());
    document.getElementById('importInput').addEventListener('change', (e) => {
      importBackup(e.target.files[0]);
      e.target.value = '';
    });

    const scrollArea = document.getElementById('pdfScrollArea');
    scrollArea.addEventListener('scroll', () => {
      if (pdfScrollRaf) return;
      pdfScrollRaf = requestAnimationFrame(() => {
        pdfScrollRaf = null;
        updatePdfScrollMetrics(true);
      });
    }, { passive: true });

    document.getElementById('btnPrevPage').addEventListener('click', () => {
      const cur = Number(document.getElementById('pageJumpInput').value) || 1;
      jumpToPdfSlot(cur - 1);
    });
    document.getElementById('btnNextPage').addEventListener('click', () => {
      const cur = Number(document.getElementById('pageJumpInput').value) || 1;
      jumpToPdfSlot(cur + 1);
    });
    document.getElementById('pageJumpInput').addEventListener('change', (e) => jumpToPdfSlot(e.target.value));
    document.getElementById('btnFitWidth').addEventListener('click', () => {
      pdfZoomMode = 'fit';
      rebuildPdfZoom();
    });
    document.getElementById('btnZoomIn').addEventListener('click', () => {
      pdfManualScale = Math.min(2.4, (pdfZoomMode === 'fit' ? getTargetPdfScale() : pdfManualScale) + 0.15);
      pdfZoomMode = 'manual';
      rebuildPdfZoom();
    });
    document.getElementById('btnZoomOut').addEventListener('click', () => {
      pdfManualScale = Math.max(0.5, (pdfZoomMode === 'fit' ? getTargetPdfScale() : pdfManualScale) - 0.15);
      pdfZoomMode = 'manual';
      rebuildPdfZoom();
    });
    document.getElementById('btnReaderToSummary').addEventListener('click', () => switchTab('summary'));

    // PDF Slide Highlighter controls
    bindPdfHighlighterPointerEvents();
    const btnPdfHl = document.getElementById('btnPdfHighlight');
    if (btnPdfHl) {
      btnPdfHl.addEventListener('mousedown', (e) => e.preventDefault()); // Preserve active text selection on slides
      btnPdfHl.addEventListener('click', () => {
        if (highlightPdfSelection()) return;
        hlActive = !hlActive;
        hlEraser = false;
        syncPdfHlToolbarUI();
        syncSummaryHlUI();
      });
    }
    document.querySelectorAll('#pdfHlTools [data-hl-color]').forEach(sw => {
      sw.addEventListener('mousedown', (e) => e.preventDefault());
      sw.addEventListener('click', () => {
        hlColor = sw.dataset.hlColor;
        hlActive = true;
        hlEraser = false;
        if (!highlightPdfSelection()) {
          syncPdfHlToolbarUI();
          syncSummaryHlUI();
        }
      });
    });
    const btnPdfEraser = document.getElementById('btnPdfHlEraser');
    if (btnPdfEraser) {
      btnPdfEraser.addEventListener('click', () => {
        hlActive = true;
        hlEraser = !hlEraser;
        syncPdfHlToolbarUI();
      });
    }
    const btnPdfUndo = document.getElementById('btnPdfHlUndo');
    if (btnPdfUndo) {
      btnPdfUndo.addEventListener('click', undoLastPdfHighlight);
    }
    syncPdfHlToolbarUI();

    // Focus Timer events
    const pillBtn = document.getElementById('btnTimerPill');
    const pop = document.getElementById('timerPopover');
    pillBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      pop.classList.toggle('hidden');
      updateTimerUI();
    });
    pop.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', () => pop.classList.add('hidden'));

    pop.querySelectorAll('.tp-preset').forEach(btn => {
      btn.addEventListener('click', () => setTimerPreset(btn.dataset.preset));
    });
    document.getElementById('btnTimerStartPause').addEventListener('click', toggleTimerStartPause);
    document.getElementById('btnTimerAdd5').addEventListener('click', addTimer5Min);
    document.getElementById('btnTimerReset').addEventListener('click', resetTimer);
    document.getElementById('chkTimerLock').addEventListener('change', (e) => {
      ensureTimerState().warnOnSwitch = e.target.checked;
      scheduleSave();
    });

    window.addEventListener('keydown', (e) => {
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key.toLowerCase() === 'a') {
        e.preventDefault();
        toggleQuickAnki();
        return;
      }
      if (e.key.toLowerCase() === 't') {
        e.preventDefault();
        pop.classList.toggle('hidden');
        updateTimerUI();
        return;
      }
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
        if (!pop.classList.contains('hidden')) {
          pop.classList.add('hidden');
          return;
        }
        if (hlActive) {
          hlActive = false;
          hlEraser = false;
          syncPdfHlToolbarUI();
          syncSummaryHlUI();
          return;
        }
      }
      if (state.activeTab === 'anki' && state.ankiMode !== 'bank' && state.ankiMode !== 'mastered' && currentCard) {
        if (e.code === 'Space') {
          e.preventDefault();
          if (!answerRevealed) { answerRevealed = true; renderAnki(); }
        } else if (answerRevealed && ['1', '2', '3', '4'].includes(e.key)) {
          e.preventDefault();
          rateCurrentCard(Number(e.key));
        }
      } else if (state.activeTab === 'reader') {
        const cur = Number(document.getElementById('pageJumpInput').value) || 1;
        if (e.key === '[') { e.preventDefault(); jumpToPdfSlot(cur - 1); }
        if (e.key === ']') { e.preventDefault(); jumpToPdfSlot(cur + 1); }
      }
    });
  }

  // ==================== FOCUS TIMER ENGINE ====================
  let timerInterval = null;
  let timerLastSaveSec = 0;

  function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  let lastChimeAt = 0;

  function ensureTimerState() {
    const def = defaultState().timer;
    if (!state.timer || typeof state.timer !== 'object') {
      state.timer = def;
    } else {
      // Mutate in-place so callers holding `const t = ensureTimerState()` NEVER become detached!
      for (const k of Object.keys(def)) {
        if (state.timer[k] === undefined) state.timer[k] = def[k];
      }
      if (!state.timer.daily || typeof state.timer.daily !== 'object') {
        state.timer.daily = {};
      }
    }
    if (!Number.isFinite(state.timer.remainingMs) || state.timer.remainingMs < 0) {
      state.timer.remainingMs = (state.timer.presetMin || 25) * 60 * 1000;
    }
    if (!Number.isFinite(state.timer.elapsedMs) || state.timer.elapsedMs < 0) {
      state.timer.elapsedMs = 0;
    }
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
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }

  function playDoneChime() {
    const now = Date.now();
    if (now - lastChimeAt < 5000) return; // Hard guard: never ring more than once per completion
    lastChimeAt = now;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const freqs = [523.25, 659.25, 783.99];
      freqs.forEach((f, idx) => {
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

  function persistTimerLocalQuiet() {
    try {
      state.updatedAt = Date.now();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) {}
  }

  function flushTimerLog(now = Date.now()) {
    const t = ensureTimerState();
    if (!t.running || !t.startedAt) return;
    const deltaSec = Math.max(0, Math.floor((now - t.startedAt) / 1000));
    if (deltaSec <= 0) return;
    // Cap absurd deltas (e.g. laptop slept for 8 hours) to avoid corrupting stats
    const cappedSec = Math.min(deltaSec, 3 * 3600);
    const dk = todayKey();
    t.daily[dk] = (t.daily[dk] || 0) + cappedSec;
    if (t.lockedLecId && LEC_MAP[t.lockedLecId]) {
      const ls = getLecState(t.lockedLecId);
      ls.studySec = (ls.studySec || 0) + cappedSec;
    }
    t.startedAt = now;
  }

  function tickTimer() {
    const t = ensureTimerState();
    if (t.running) {
      const now = Date.now();
      if (t.mode === 'down') {
        if (!t.endsAt || t.endsAt <= 0) {
          t.endsAt = now + Math.max(1000, t.remainingMs || (t.presetMin || 25) * 60 * 1000);
        }
        if (now >= t.endsAt) {
          const endTs = t.endsAt;
          flushTimerLog(endTs);
          t.running = false;
          t.done = true;
          t.remainingMs = 0;
          t.startedAt = 0;
          t.endsAt = 0;
          t.lastResumeAt = 0;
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
            persistTimerLocalQuiet(); // Quiet local save only — zero sync spam
          }
        }
      } else {
        // Stopwatch mode
        if (!t.lastResumeAt) t.lastResumeAt = now;
        const secNow = Math.floor(now / 1000);
        if (secNow - timerLastSaveSec >= 15) {
          flushTimerLog(now);
          t.elapsedMs = Math.max(0, t.elapsedMs + (now - t.lastResumeAt));
          t.lastResumeAt = now;
          timerLastSaveSec = secNow;
          persistTimerLocalQuiet();
        }
      }
    }
    updateTimerUI();
  }

  function setTimerPreset(preset) {
    const t = ensureTimerState();
    if (t.running) flushTimerLog();
    t.running = false;
    t.done = false;
    t.startedAt = 0;
    t.endsAt = 0;
    t.lastResumeAt = 0;
    t.lockedLecId = null;
    if (preset === 'up') {
      t.mode = 'up';
      t.elapsedMs = 0;
    } else {
      const mins = Number(preset) || 25;
      t.mode = 'down';
      t.presetMin = mins;
      t.remainingMs = mins * 60 * 1000;
    }
    scheduleSave();
    updateTimerUI();
  }

  function toggleTimerStartPause() {
    const t = ensureTimerState();
    const now = Date.now();
    if (t.running) {
      flushTimerLog(now);
      if (t.mode === 'down') {
        t.remainingMs = Math.max(0, t.endsAt - now);
      } else {
        t.elapsedMs = Math.max(0, t.elapsedMs + (now - (t.lastResumeAt || now)));
      }
      t.running = false;
      t.startedAt = 0;
      t.endsAt = 0;
      t.lastResumeAt = 0;
    } else {
      if (t.mode === 'down' && (t.done || t.remainingMs <= 0)) {
        t.remainingMs = (t.presetMin || 25) * 60 * 1000;
      }
      t.done = false;
      t.running = true;
      t.startedAt = now;
      t.lastResumeAt = now;
      t.lockedLecId = state.activeLecId || t.lockedLecId;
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
    if (t.running) {
      t.endsAt += add;
      t.remainingMs = Math.max(0, t.endsAt - Date.now());
    } else if (wasDone || t.remainingMs <= 0) {
      const now = Date.now();
      t.remainingMs = add;
      t.running = true;
      t.startedAt = now;
      t.lastResumeAt = now;
      t.endsAt = now + add;
      t.lockedLecId = state.activeLecId || t.lockedLecId;
      timerLastSaveSec = Math.floor(now / 1000);
    } else {
      t.remainingMs += add;
    }
    scheduleSave();
    updateTimerUI();
  }

  function resetTimer() {
    const t = ensureTimerState();
    if (t.running) flushTimerLog();
    t.running = false;
    t.done = false;
    t.startedAt = 0;
    t.endsAt = 0;
    t.lastResumeAt = 0;
    t.lockedLecId = null;
    if (t.mode === 'down') t.remainingMs = (t.presetMin || 25) * 60 * 1000;
    else t.elapsedMs = 0;
    scheduleSave();
    updateTimerUI();
  }

  function updateTimerUI() {
    const t = ensureTimerState();
    const now = Date.now();
    const isDown = t.mode === 'down';
    let showMs = 0;
    if (isDown) {
      showMs = t.running ? Math.max(0, t.endsAt - now) : t.remainingMs;
    } else {
      showMs = t.running ? t.elapsedMs + Math.max(0, now - (t.lastResumeAt || now)) : t.elapsedMs;
    }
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
    if (pill) {
      pill.classList.toggle('running', Boolean(t.running));
      pill.classList.toggle('done', Boolean(t.done));
    }
    if (btnMain) btnMain.textContent = t.running ? 'Pause' : t.done ? 'Restart' : 'Start';
    if (btnAdd5) btnAdd5.classList.toggle('hidden', !isDown);
    const btnReset = document.getElementById('btnTimerReset');
    if (btnReset) btnReset.title = t.done ? 'Dismiss & Reset' : 'Reset timer';
    if (chk) chk.checked = Boolean(t.warnOnSwitch);
    if (lecTag) {
      const l = t.lockedLecId ? LEC_MAP[t.lockedLecId] : LEC_MAP[state.activeLecId];
      lecTag.textContent = t.done
        ? 'Done'
        : (t.running && l ? l.num : (l ? l.num : 'Ready'));
    }

    document.querySelectorAll('.tp-preset').forEach(b => {
      const isUp = b.dataset.preset === 'up';
      const active = (!isDown && isUp) || (isDown && !isUp && Number(b.dataset.preset) === t.presetMin);
      b.classList.toggle('active', active);
    });

    const liveDeltaSec = (t.running && t.startedAt) ? Math.min(3 * 3600, Math.max(0, Math.floor((now - t.startedAt) / 1000))) : 0;
    const todaySec = (t.daily[todayKey()] || 0) + liveDeltaSec;
    const activeLs = state.activeLecId ? getLecState(state.activeLecId) : null;
    const liveLecExtra = (t.running && t.lockedLecId === state.activeLecId) ? liveDeltaSec : 0;
    const lecSec = (activeLs ? activeLs.studySec || 0 : 0) + liveLecExtra;

    const elToday = document.getElementById('tpTodayMin');
    const elLec = document.getElementById('tpLecMin');
    if (elToday) elToday.textContent = formatMins(todaySec);
    if (elLec) elLec.textContent = formatMins(lecSec);
  }

  function startTimerLoop() {
    if (timerInterval) clearInterval(timerInterval);
    const t = ensureTimerState();
    const now = Date.now();
    timerLastSaveSec = Math.floor(now / 1000);
    // If an old countdown expired >60s before page load, silently reset instead of blasting a chime
    if (t.running && t.mode === 'down' && t.endsAt && now - t.endsAt > 60000) {
      t.running = false;
      t.done = false;
      t.remainingMs = (t.presetMin || 25) * 60 * 1000;
      t.startedAt = 0;
      t.endsAt = 0;
      t.lastResumeAt = 0;
      persistTimerLocalQuiet();
    }
    updateTimerUI();
    timerInterval = setInterval(tickTimer, 250);
  }

  // ==================== BOOT ====================
  loadLocal();
  applyTheme();
  bindEvents();
  renderAll();
  setSaveStatus();
  startTimerLoop();
  syncWithDiskOnBoot();
})();
