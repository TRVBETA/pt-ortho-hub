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
      version: 4,
      updatedAt: 0,
      theme: 'light',
      examMode: 'oral',            // 'oral' (Official 2027 Oral Scope) | 'final' (All 24 Written Final)
      readerOralSlidesOnly: true,  // When in Oral mode on Dr. Dina's 9 lecs, filter to exact slides
      activeLecId: LECTURES[0] ? LECTURES[0].id : null,
      activeTab: 'hub',
      prevNonAnkiTab: 'overview',
      ankiScope: 'lecture',
      ankiMode: 'due',
      lectures: {},
      cards: {},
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
        warnOnSwitch: true,
        daily: {}
      }
    };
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

  // ==================== OFFICIAL 2027 ORAL HELPERS ====================
  function isOralIncluded(lec) {
    return Boolean(lec && lec.oral2027 && lec.oral2027.included);
  }

  function getEligibleCardsForLecture(lec) {
    if (!lec) return [];
    if (state.examMode === 'oral' && lec.oral2027 && lec.oral2027.excludeTreatment) {
      return lec.cards.filter(c => !c.isTreatment).map(c => ({ ...c, lecId: lec.id }));
    }
    return lec.cards.map(c => ({ ...c, lecId: lec.id }));
  }

  function getEligibleCardsGlobal() {
    const lecs = state.examMode === 'oral' ? LECTURES.filter(isOralIncluded) : LECTURES;
    return lecs.flatMap(getEligibleCardsForLecture);
  }

  function getOralSlideListForLecture(lec) {
    if (
      state.examMode === 'oral' &&
      state.readerOralSlidesOnly &&
      lec.oral2027 &&
      lec.oral2027.type === 'slides' &&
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
    if (o.type === 'slides') {
      return `
        <div class="scope-callout dina">
          <div>🎯 <strong>Dr. Dina Official 2027 Oral Scope:</strong> ${escapeHtml(o.label)} <span style="color:var(--text-muted);font-weight:600;">(${o.slides.length} of ${lec.pages} slides)</span></div>
          <span class="oral-scope-tag dina">In Sun 3/1 Oral</span>
        </div>
      `;
    }
    if (o.type === 'med_to_dx') {
      return `
        <div class="scope-callout sahar">
          <div>🎯 <strong>Dr. Sahar Official 2027 Oral Scope:</strong> Medical &amp; General info up to <strong>Diagnosis ONLY</strong> — skip PT role &amp; Treatment until Written Final.</div>
          <span class="oral-scope-tag sahar">No Treatment</span>
        </div>
      `;
    }
    return `
      <div class="scope-callout written">
        <div>📚 <strong>Written Final Only (Sun 10/1):</strong> Excluded from Sun 3/1 Final Oral — park this lecture until after Oral unless you're in Full Final mode.</div>
        <span class="oral-scope-tag written">Not in Oral</span>
      </div>
    `;
  }

  // ==================== AUTO-SAVE (LOCAL + DISK) ====================
  function setSaveStatus(text, isSaving = false) {
    const pill = document.getElementById('savePill');
    if (!pill) return;
    pill.textContent = text;
    pill.classList.toggle('saving', isSaving);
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
      : 'Enter a personal Cloud Sync Code (min 4 chars, e.g. "boodi-2027").\nUse the SAME code on your phone & laptop to auto-save across every device:';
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
      state.activeTab = 'overview';
      state.prevNonAnkiTab = 'overview';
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
      switchTab(state.prevNonAnkiTab || 'overview');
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

    const groups = state.examMode === 'oral'
      ? [
          {
            title: '🎯 Dr. Dina · Official Oral',
            sub: '9 lecs · 165 sl',
            match: l => isOralIncluded(l) && l.instructor.includes('Dina')
          },
          {
            title: '🎯 Dr. Sahar · Official Oral',
            sub: '6 lecs · Med→Dx',
            match: l => isOralIncluded(l) && l.instructor.includes('Sahar')
          },
          {
            title: '📚 Written Final Only (After Jan 3)',
            sub: '9 lecs',
            match: l => !isOralIncluded(l)
          }
        ]
      : [
          { title: 'Tier 1 · Oral Core', sub: '75.2%', match: l => l.tier === 1 },
          { title: 'Tier 2 · Frequent Flyers', sub: '90.5%', match: l => l.tier === 2 },
          { title: 'Tier 3 · Targeted Oral', sub: '100%', match: l => l.tier === 3 },
          { title: 'Tier 4 · Written & Prac', sub: '7 lecs', match: l => l.tier === 4 }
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
        if (l.oral2027) {
          if (l.oral2027.type === 'slides') {
            scopeBadge = `<span class="oral-scope-tag dina">${l.oral2027.slides.length} sl</span>`;
          } else if (l.oral2027.type === 'med_to_dx') {
            scopeBadge = `<span class="oral-scope-tag sahar">Med→Dx</span>`;
          } else {
            scopeBadge = `<span class="oral-scope-tag written">Written</span>`;
          }
        }

        const masteryTitle = ls.mastery === 'none' ? 'Click to set mastery (Red/Yellow/Green)' : `Mastery: ${ls.mastery.toUpperCase()} (click to cycle)`;
        const mutedCls = state.examMode === 'oral' && !isOralIncluded(l) ? 'style="opacity:0.62"' : '';

        html += `
          <div class="lec-item ${isActive ? 'active' : ''}" data-lec="${l.id}" ${mutedCls}>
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
    const scopeLecs = state.examMode === 'oral' ? LECTURES.filter(isOralIncluded) : LECTURES;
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
    const lec = LEC_MAP[state.activeLecId] || LECTURES[0];
    const ls = getLecState(lec.id);

    document.getElementById('btnModeOral').classList.toggle('active', state.examMode === 'oral');
    document.getElementById('btnModeFinal').classList.toggle('active', state.examMode === 'final');

    document.getElementById('crumbTitle').textContent =
      state.activeTab === 'hub'
        ? (state.examMode === 'oral' ? 'PT Ortho Hub — Official 2027 Oral Scope' : 'PT Ortho Hub — Full Written Final')
        : `${lec.num}: ${lec.shortTitle}`;
    document.getElementById('crumbSub').textContent =
      state.activeTab === 'hub'
        ? (state.examMode === 'oral' ? '15 Oral Lectures (165 Dina slides + 6 Sahar Med→Dx)' : 'All 24 Lectures · 213 Slide-Grounded Cards')
        : `${lec.instructor} · ${lec.oral2027 ? lec.oral2027.label : `Tier ${lec.tier}`}`;

    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === state.activeTab);
    });

    document.getElementById('tabReadPct').textContent = Math.round(ls.readPct || 0) + '%';

    const lecDue = countLectureDue(lec.id);
    const overdueGlobal = countGlobalOverdue();
    document.getElementById('tabDueBadge').textContent = overdueGlobal > 0 ? overdueGlobal : lecDue;

    const qBtn = document.getElementById('btnQuickAnki');
    const qLbl = document.getElementById('quickAnkiLabel');
    const inAnki = state.activeTab === 'anki';
    qBtn.classList.toggle('is-on', inAnki);
    qLbl.textContent = inAnki ? 'Back' : `Anki (${lecDue})`;

    // MCQ badge: show saved score (e.g. 8/10) or count (10)
    const mcqBadge = document.getElementById('tabMcqBadge');
    if (mcqBadge) {
      const qs = MCQS[lec.id] || [];
      const ans = (state.mcqAnswers && state.mcqAnswers[lec.id]) || {};
      const answeredCount = Object.keys(ans).length;
      if (answeredCount > 0 && qs.length > 0) {
        const right = qs.reduce((s, q, i) => s + (ans[i] === q.answer ? 1 : 0), 0);
        mcqBadge.textContent = `${right}/${qs.length}`;
      } else {
        mcqBadge.textContent = String(qs.length || 10);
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
    const now = new Date();
    const daysOral = Math.max(0, Math.ceil((ORAL_DATE - now) / DAY));
    const daysWritten = Math.max(0, Math.ceil((WRITTEN_DATE - now) / DAY));

    const scopeLecs = state.examMode === 'oral' ? LECTURES.filter(isOralIncluded) : LECTURES;
    const scopeCards = getEligibleCardsGlobal();
    const readiness = computeWeightedReadiness();
    const masteredCards = scopeCards.filter(c => isCardMastered(c.id)).length;
    const overdueCount = countGlobalOverdue();
    const avgRead = Math.round(scopeLecs.reduce((s, l) => s + (getLecState(l.id).readPct || 0), 0) / Math.max(1, scopeLecs.length));

    const activeLec = LEC_MAP[state.activeLecId] || LECTURES[0];

    const groups = state.examMode === 'oral'
      ? [
          {
            pill: 't1', badge: 'Dr. Dina · 9 Lectures · 165 Exact Slides',
            title: 'Official Oral Scope — Filtered to Her Exact Assigned Slides',
            lecs: LECTURES.filter(l => isOralIncluded(l) && l.instructor.includes('Dina')),
            parked: false
          },
          {
            pill: 't2', badge: 'Dr. Sahar · 6 Lectures · Med → Diagnosis ONLY',
            title: 'Official Oral Scope — From Deformities Onward (No PT / No Treatment)',
            lecs: LECTURES.filter(l => isOralIncluded(l) && l.instructor.includes('Sahar')),
            parked: false
          },
          {
            pill: 't4', badge: 'Written Final Only · 9 Lectures',
            title: 'Excluded from Sun 3/1 Oral — Park Until After Oral for Sun 10/1 Written',
            lecs: LECTURES.filter(l => !isOralIncluded(l)),
            parked: true
          }
        ]
      : [
          { pill: 't1', badge: 'Tier 1 · 75.2% of Past Oral', title: 'Must-Master Core (7 Lectures)', lecs: LECTURES.filter(l => l.tier === 1), parked: false },
          { pill: 't2', badge: 'Tier 2 · Reaches 90.5%', title: 'High-Yield Frequent Flyers (4 Lectures)', lecs: LECTURES.filter(l => l.tier === 2), parked: false },
          { pill: 't3', badge: 'Tier 3 · Reaches 100%', title: 'Targeted Quick-Wins (6 Lectures)', lecs: LECTURES.filter(l => l.tier === 3), parked: false },
          { pill: 't4', badge: 'Tier 4 · Written & Prac', title: 'Trauma, Cervical & Knee Ligaments (7 Lectures)', lecs: LECTURES.filter(l => l.tier === 4), parked: false }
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
            const masteredInLec = eligCards.filter(c => isCardMastered(c.id)).length;
            const dueInLec = eligCards.filter(c => isCardDue(c.id)).length;
            const o = l.oral2027 || {};
            const scopeLine = o.type === 'slides'
              ? `<strong style="color:var(--accent)">${escapeHtml(o.label)}</strong> (${o.slides.length}/${l.pages} sl)`
              : o.type === 'med_to_dx'
                ? `<strong style="color:var(--purple)">Med → Diagnosis Only</strong> (skip Tx)`
                : `Written Final Only · ${l.pages} slides`;

            return `
              <div class="lec-card ${grp.parked ? 'is-written-parked' : ''}">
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
                </div>

                <div class="lec-card-actions">
                  <button class="btn-mini" data-open-lec="${l.id}" data-open-tab="overview">🧭 Primer</button>
                  <button class="btn-mini" data-open-lec="${l.id}" data-open-tab="reader">📄 PDF</button>
                  <button class="btn-mini" data-open-lec="${l.id}" data-open-tab="summary">✦ Summary</button>
                  <button class="btn-mini accent" data-open-lec="${l.id}" data-open-tab="anki">⚡ ${dueInLec}</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    }

    const heelNote = state.examMode === 'oral' ? `
      <div class="scope-callout sahar" style="margin-bottom:14px;">
        <div>📌 <strong>Heads-Up on Dr. Sahar's Message:</strong> She mentioned <em>"from Deformities up to the last lecture Heel Pain (Medical → Diagnosis only, no treatment)"</em>. If a separate <strong>Heel Pain</strong> PDF gets uploaded on LMS, drop it into <code>Lec/Dr. Sahar/</code> and we can add it right in!</div>
      </div>
    ` : '';

    root.innerHTML = `
      <div class="hero-card">
        <div>
          <div class="hero-eyebrow">${state.examMode === 'oral' ? '🎯 OFFICIAL 2027 ORAL MODE ACTIVE · SUN 3/1' : '📚 FULL WRITTEN FINAL MODE · SUN 10/1'}</div>
          <div class="hero-title">Oral &amp; Practical in ${daysOral} days · Written Final in ${daysWritten} days</div>
          <div class="hero-desc">
            ${
              state.examMode === 'oral'
                ? 'Filtered to both doctors’ official 2027 oral announcements: <strong>Dr. Dina’s 9 lectures (165 exact slides only!)</strong> + <strong>Dr. Sahar’s 6 lectures (Medical → Diagnosis only, Treatment hidden)</strong>. Switch to <strong>Full Final</strong> anytime after Sun 3/1.'
                : 'Showing all <strong>24 lectures (1,504 slides &amp; 213 cards)</strong> including full PT treatment protocols for the 50-mark Written Final on Sun 10/1.'
            }
          </div>
        </div>
        <div class="hero-actions">
          <button id="btnHeroContinue" class="btn-primary">Continue ${escapeHtml(activeLec.num)} →</button>
          <button id="btnHeroSpin" class="btn-ghost-light">⚡ ${state.examMode === 'oral' ? 'Oral 2027 Spinner' : 'Full Final Spinner'}</button>
        </div>
      </div>

      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-label">${state.examMode === 'oral' ? 'Oral 2027 Readiness' : 'Full Final Readiness'}</div>
          <div class="stat-value" style="color:var(--accent)">${readiness.toFixed(1)}%</div>
          <div class="stat-sub">${state.examMode === 'oral' ? 'Across 15 official oral lecs' : 'Across all 24 lectures'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Cards Mastered</div>
          <div class="stat-value" style="color:var(--green)">${masteredCards} <span style="font-size:14px;color:var(--text-muted);font-weight:600">/ ${scopeCards.length}</span></div>
          <div class="stat-sub">${state.examMode === 'oral' ? 'Oral-eligible cards only' : 'All 213 cards'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Spaced Rep Overdue</div>
          <div class="stat-value" style="color:${overdueCount > 0 ? 'var(--amber)' : 'var(--text)'}">${overdueCount}</div>
          <div class="stat-sub">${overdueCount > 0 ? 'Ready for review now' : 'All reviewed cards on track'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Average PDF Progress</div>
          <div class="stat-value">${avgRead}%</div>
          <div class="stat-sub">${state.examMode === 'oral' ? 'Across 15 oral lectures' : 'Across all 24 lectures'}</div>
        </div>
      </div>

      ${heelNote}
      ${sectionsHtml}
    `;

    document.getElementById('btnHeroContinue').addEventListener('click', () => {
      selectLecture(activeLec.id, 'overview');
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
  function renderLectureOverview() {
    const lec = LEC_MAP[state.activeLecId] || LECTURES[0];
    const ls = getLecState(lec.id);
    const root = document.getElementById('overviewRoot');
    const o = lec.oral2027 || {};
    const oralSlideCount = (state.examMode === 'oral' && o.type === 'slides') ? o.slides.length : lec.pages;
    const estDeep = Math.max(5, Math.round(oralSlideCount * 0.48));
    const estSkim = Math.max(2, Math.round(oralSlideCount * 0.14));
    const pct = Math.round(ls.readPct || 0);
    const readBtnLabel = pct > 3 && pct < 98
      ? `Resume PDF (${pct}%) →`
      : (state.examMode === 'oral' && o.type === 'slides' ? `Read ${o.slides.length} Oral Slides →` : 'Start Reading PDF →');

    const eligCards = getEligibleCardsForLecture(lec);
    const huntQuestions = [...eligCards]
      .sort((a, b) => (b.weight || 1) - (a.weight || 1))
      .slice(0, 5);

    const visibleTakeaways = lec.summary.coreTakeaways.filter(sec => {
      if (state.examMode === 'oral' && o.excludeTreatment && classifyPillar(sec.heading).isTx) return false;
      return true;
    });

    const skeletonHtml = visibleTakeaways.map((sec, idx) => {
      const p = classifyPillar(sec.heading);
      const firstLine = (sec.bullets[0] || '').split(':')[0];
      const preview = sec.bullets.length > 1
        ? `${sec.bullets.length} key points · starts with ${firstLine.slice(0, 55)}`
        : firstLine.slice(0, 75);
      return `
        <div class="skeleton-node ${p.cls}">
          <div class="sk-step">Part ${idx + 1} · ${p.icon} ${p.label}</div>
          <div class="sk-title">${escapeHtml(sec.heading)}</div>
          <div class="sk-preview">${escapeHtml(preview)}</div>
        </div>
      `;
    }).join('');

    const trapsHtml = lec.examTraps && lec.examTraps.length ? `
      <div class="traps-banner">
        <h3>🎯 Heads-Up: What Examiners Actually Target in This Lecture</h3>
        <ul>${lec.examTraps.map(t => `<li>${formatClinicalText(t)}</li>`).join('')}</ul>
      </div>
    ` : '';

    root.innerHTML = `
      <div class="primer-hero">
        <div style="flex:1;min-width:260px;">
          <div class="hero-eyebrow">Step 1 · 2-Minute Pre-Reading Primer (Heads-Up)</div>
          <div class="hero-title">${escapeHtml(lec.num)} — ${escapeHtml(lec.shortTitle)}</div>
          <div class="primer-meta-row">
            <span class="primer-pill ${o.included ? 'hot' : ''}">
              ${o.included ? `🎯 Oral 2027: ${escapeHtml(o.label)}` : '📚 Written Final Only (After Jan 3)'}
            </span>
            <span class="primer-pill">${escapeHtml(lec.instructor)}</span>
            <span class="primer-pill">${oralSlideCount} Slides · ~${estSkim}m Prime / ~${estDeep}m Deep</span>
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
        <h2>🗺️ Mental Skeleton — The Lecture's Main Flow</h2>
        <span style="font-size:12px;color:var(--text-muted);">
          ${state.examMode === 'oral' && o.excludeTreatment ? 'Treatment pillar hidden for Oral (Medical → Diagnosis only)' : `Scan these ${visibleTakeaways.length} pillars before opening Slide 1`}
        </span>
      </div>
      <div class="skeleton-track">
        ${skeletonHtml}
      </div>

      <div class="hunt-card">
        <h3>🔎 Questions to Hunt For While Reading (No Spoilers)</h3>
        <div class="hunt-sub">Keep these top exam questions in mind as you scroll — spotting answers actively doubles retention.</div>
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
          <button id="btnPrimerToSummary" class="tb-btn" style="padding:9px 14px;">✦ Skip to Summary</button>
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
    if (o.type === 'slides') {
      banner.classList.add('dina');
      const filtering = state.examMode === 'oral' && state.readerOralSlidesOnly;
      banner.innerHTML = `
        <span>🎯 <strong>Dr. Dina Oral Scope:</strong> ${escapeHtml(o.label)} (${o.slides.length} of ${lec.pages} slides)</span>
        <button id="btnToggleOralSlides" class="tb-btn active" style="padding:3.5px 10px;font-size:11.5px;">
          ${filtering ? `Showing ${o.slides.length} Oral Slides Only · Show All ${lec.pages}` : `Showing All ${lec.pages} Slides · Filter to ${o.slides.length} Oral Slides`}
        </button>
      `;
      document.getElementById('btnToggleOralSlides').addEventListener('click', () => {
        if (state.examMode !== 'oral') state.examMode = 'oral';
        state.readerOralSlidesOnly = !state.readerOralSlidesOnly;
        pdfRenderedSliceKey = '';
        scheduleSave();
        updateTopbar();
        ensurePdfLoaded(false);
      });
    } else if (o.type === 'med_to_dx') {
      banner.classList.add('sahar');
      banner.innerHTML = `
        <span>🎯 <strong>Dr. Sahar Oral Scope:</strong> Study <strong>Medical &amp; General info up to Diagnosis ONLY</strong> — skip PT role &amp; Treatment slides until Written Final!</span>
        <span style="font-size:11px;opacity:0.85;">All ${lec.pages} slides shown (multiple topics per deck)</span>
      `;
    } else {
      banner.classList.add('written');
      banner.innerHTML = `
        <span>📚 <strong>Written Final Only (Sun 10/1):</strong> Not included in Sun 3/1 Oral exam.</span>
        <button id="btnBannerBackHub" class="tb-btn" style="padding:3px 9px;font-size:11px;">← Back to Oral Lectures</button>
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

  // ==================== TAB 3: HIGH-YIELD VISUAL SUMMARY ====================
  function renderSummary() {
    const lec = LEC_MAP[state.activeLecId];
    if (!lec) return;
    const ls = getLecState(lec.id);
    const o = lec.oral2027 || {};
    const eligCards = getEligibleCardsForLecture(lec);
    const root = document.getElementById('summaryRoot');

    const trapsHtml = lec.examTraps && lec.examTraps.length ? `
      <div class="traps-banner">
        <h3>⚠️ Examiner Oral Traps — High-Probability Questions</h3>
        <ul>${lec.examTraps.map(t => `<li>${formatClinicalText(t)}</li>`).join('')}</ul>
      </div>
    ` : '';

    const mnemonicsHtml = lec.summary.mnemonics && lec.summary.mnemonics.length ? `
      <div class="mnemonic-wrap">
        <h3>🧠 Memory Hooks &amp; Mnemonics</h3>
        ${lec.summary.mnemonics.map(m => `
          <div class="mnemonic-item">
            <div class="mn-phrase">${escapeHtml(m.title)} — ${escapeHtml(m.phrase)}</div>
            <div class="mn-meaning">${formatClinicalText(m.meaning)}</div>
          </div>
        `).join('')}
      </div>
    ` : '';

    const rapidHtml = lec.summary.oralMustKnow && lec.summary.oralMustKnow.length ? `
      <div class="rapid-strip">
        <h3>✦ Lock-In Rapid-Fire Facts (Say These Cold)</h3>
        <div class="rapid-list">
          ${lec.summary.oralMustKnow.map((item, idx) => `
            <div class="rapid-item">
              <span class="rapid-num">${idx + 1}</span>
              <span>${formatClinicalText(item)}</span>
            </div>
          `).join('')}
        </div>
      </div>
    ` : '';

    root.innerHTML = `
      <div id="summaryContentWrap" class="${summaryBlurMode ? 'blur-active' : ''}">
        <div class="summary-hero">
          <div>
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;flex-wrap:wrap;">
              <span class="tier-pill t${lec.tier}">${o.included ? `🎯 Oral 2027 · ${escapeHtml(o.label)}` : '📚 Written Final Only'}</span>
              <span style="font-size:12px;color:var(--text-muted);">${escapeHtml(lec.instructor)} · ${lec.pages} slides</span>
            </div>
            <h1 style="font-size:20px;font-weight:800;letter-spacing:-0.3px;">${escapeHtml(lec.num)} — ${escapeHtml(lec.shortTitle)}</h1>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <button id="btnToggleBlur" class="tb-btn ${summaryBlurMode ? 'active' : ''}" title="Blur highlighted numbers, tests & red flags for instant self-testing">
              ${summaryBlurMode ? '👁️ Blur: ON (Hover/Tap)' : '👁️ Recall Blur'}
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
          ${lec.summary.coreTakeaways.map((sec, sIdx) => {
            const p = classifyPillar(sec.heading);
            const parkTx = state.examMode === 'oral' && o.excludeTreatment && p.isTx;
            return `
              <div class="sum-card ${p.cls} ${parkTx ? 'tx-parked' : ''}" data-sum-card="${sIdx}">
                <div class="sum-card-head">
                  <h3><span>${p.icon}</span><span>${escapeHtml(sec.heading)}</span></h3>
                  ${
                    parkTx
                      ? `<button class="tb-btn" data-expand-tx="${sIdx}" style="padding:2px 8px;font-size:10.5px;">📚 Written Only (Show)</button>`
                      : `<span class="pillar-tag">${p.label}</span>`
                  }
                </div>
                <div class="sum-card-body">
                  <ul>${sec.bullets.map(b => `<li>${formatClinicalText(b)}</li>`).join('')}</ul>
                </div>
              </div>
            `;
          }).join('')}
        </div>

        ${mnemonicsHtml}
        ${rapidHtml}

        <div style="display:flex;justify-content:space-between;align-items:center;padding-top:8px;flex-wrap:wrap;gap:10px;">
          <button id="btnSumBackPdf" class="tb-btn" style="padding:9px 14px;">← Back to PDF Reader</button>
          <button id="btnSumBottomAnki" class="btn-primary">Start Active Recall (${eligCards.length} Anki Cards) →</button>
        </div>
      </div>
    `;

    document.getElementById('btnToggleBlur').addEventListener('click', () => {
      summaryBlurMode = !summaryBlurMode;
      renderSummary();
    });
    root.querySelectorAll('[data-expand-tx]').forEach(btn => {
      btn.addEventListener('click', () => {
        const card = root.querySelector(`[data-sum-card="${btn.dataset.expandTx}"]`);
        if (card) {
          const isExp = card.classList.toggle('expanded');
          btn.textContent = isExp ? '📚 Written Only (Hide)' : '📚 Written Only (Show)';
        }
      });
    });
    root.querySelectorAll('.hl-num, .hl-test, .hl-warn').forEach(el => {
      el.addEventListener('click', () => {
        if (summaryBlurMode) el.classList.toggle('revealed');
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
  }

  // ==================== TAB 4: ANKI & WEIGHTED SPINNER ====================
  function getActiveCardPool() {
    if (state.ankiScope === 'lecture') {
      const lec = LEC_MAP[state.activeLecId] || LECTURES[0];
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

  function renderAnki() {
    const root = document.getElementById('ankiRoot');
    const lec = LEC_MAP[state.activeLecId] || LECTURES[0];
    const lecPool = getEligibleCardsForLecture(lec);
    const globalPool = getEligibleCardsGlobal();
    const pool = getActiveCardPool();
    const now = Date.now();
    const dueCount = pool.filter(c => isCardDue(c.id, now)).length;
    const masteredCount = pool.filter(c => isCardMastered(c.id)).length;
    const hiddenTxCount = lec.cards.length - lecPool.length;

    if (state.ankiMode !== 'bank' && (!currentCard || !pool.some(c => c.id === currentCard.id))) {
      pickNextCard(state.ankiMode === 'spinner');
    }

    let bodyHtml = '';
    if (state.ankiMode === 'bank') {
      bodyHtml = `
        <div class="card-bank-list">
          ${pool.map((c, idx) => {
            const cLec = LEC_MAP[c.lecId];
            const cs = state.cards[c.id];
            const status = !cs ? 'Unseen' : cs.dueAt <= now ? 'Due Now' : `Next in ${formatInterval(cs.dueAt - now)}`;
            return `
              <div class="bank-item">
                <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:5px;flex-wrap:wrap;">
                  <div class="fc-tags">
                    <span class="fc-tag">#${idx + 1} · ${escapeHtml(cLec.num)}</span>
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
              ${state.ankiScope === 'lecture' ? `<button id="btnSwitchAllScope" class="tb-btn" style="padding:9px 14px;">Switch to All ${state.examMode === 'oral' ? '15 Oral Lectures' : '24 Lectures'}</button>` : ''}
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
                <span class="fc-tag ${currentCard.weight >= 5 ? 'hot' : ''}">${escapeHtml(currentCard.tag || 'Oral Core')}</span>
                ${cLec.oral2027 && cLec.oral2027.type === 'slides' ? `<span class="fc-tag">${escapeHtml(cLec.oral2027.label)}</span>` : ''}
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

    const filterNote = (state.ankiScope === 'lecture' && hiddenTxCount > 0)
      ? `<div style="font-size:11.5px;color:var(--purple);margin-bottom:10px;font-weight:600;">🎯 Oral 2027 Mode: ${hiddenTxCount} treatment card${hiddenTxCount > 1 ? 's' : ''} hidden for ${escapeHtml(lec.num)} (Dr. Sahar: Med → Diagnosis only). Flip to Full Final anytime to include them.</div>`
      : '';

    root.innerHTML = `
      <div class="anki-controls">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <div class="seg-group" title="Choose deck scope">
            <button class="seg-btn ${state.ankiScope === 'lecture' ? 'active' : ''}" data-scope="lecture">
              This Lecture (${lec.num} · ${lecPool.length})
            </button>
            <button class="seg-btn ${state.ankiScope === 'all' ? 'active' : ''}" data-scope="all">
              ${state.examMode === 'oral' ? `All 15 Oral Lecs (${globalPool.length})` : `All 24 Lecs (${globalPool.length})`}
            </button>
          </div>

          <div class="seg-group" title="Choose study mode">
            <button class="seg-btn ${state.ankiMode === 'due' ? 'active' : ''}" data-mode="due">
              Spaced Rep (${dueCount} due)
            </button>
            <button class="seg-btn ${state.ankiMode === 'spinner' ? 'active' : ''}" data-mode="spinner">
              🎲 Weighted Spinner
            </button>
            <button class="seg-btn ${state.ankiMode === 'bank' ? 'active' : ''}" data-mode="bank">
              All Cards
            </button>
          </div>
        </div>

        <div style="font-size:12px;color:var(--text-muted);font-weight:600;">
          Mastered: <strong style="color:var(--green)">${masteredCount}/${pool.length}</strong> · Session: <strong>${sessionCount}</strong>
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
    const btnSwAll = document.getElementById('btnSwitchAllScope');
    if (btnSwAll) {
      btnSwAll.addEventListener('click', () => { state.ankiScope = 'all'; currentCard = null; scheduleSave(); renderAnki(); });
    }
    root.querySelectorAll('[data-rate]').forEach(b => {
      b.addEventListener('click', () => rateCurrentCard(Number(b.dataset.rate)));
    });
  }

  // ==================== TAB 5: 10-MCQ QUIZ ====================
  function ensureMcqState() {
    if (!state.mcqAnswers || typeof state.mcqAnswers !== 'object') state.mcqAnswers = {};
    if (!state.mcqBest || typeof state.mcqBest !== 'object') state.mcqBest = {};
  }

  function renderMcq() {
    ensureMcqState();
    const lec = LEC_MAP[state.activeLecId] || LECTURES[0];
    const root = document.getElementById('mcqRoot');
    const allQs = MCQS[lec.id] || [];
    if (!allQs.length) {
      root.innerHTML = `<div class="mcq-card"><h3>No MCQs loaded for ${escapeHtml(lec.num)}.</h3></div>`;
      return;
    }

    const ansMap = state.mcqAnswers[lec.id] || {};
    const answeredCount = Object.keys(ansMap).length;
    const correctCount = allQs.reduce((s, q, i) => s + (ansMap[i] === q.answer ? 1 : 0), 0);
    const best = state.mcqBest[lec.id];
    const letters = ['A', 'B', 'C', 'D'];
    const o = lec.oral2027 || {};
    const saharOralNote = state.examMode === 'oral' && o.excludeTreatment;

    root.innerHTML = `
      <div class="mcq-header">
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;flex-wrap:wrap;">
            <span class="tier-pill t${lec.tier}">${escapeHtml(lec.num)} · 10 High-Yield MCQs</span>
            <span style="font-size:12px;color:var(--text-muted);">${escapeHtml(lec.instructor)}</span>
            ${best !== undefined ? `<span class="tab-badge teal">Best: ${best}/${allQs.length}</span>` : ''}
          </div>
          <h1 style="font-size:19px;font-weight:800;letter-spacing:-0.3px;">${escapeHtml(lec.shortTitle)} — Quick MCQ Check</h1>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="mcq-score-pill">Score: ${correctCount}/${allQs.length} (${answeredCount} answered)</span>
          <button id="btnMcqRevealAll" class="tb-btn">Show Answers</button>
          <button id="btnMcqReset" class="tb-btn">↺ Retry</button>
        </div>
      </div>

      ${saharOralNote ? `<div class="scope-callout sahar" style="margin-bottom:14px;"><div>🎯 <strong>Dr. Sahar Oral Note:</strong> Any treatment question below is tagged <strong>Written Only</strong> so you can focus on Medical → Diagnosis first.</div></div>` : ''}

      <div class="mcq-list">
        ${allQs.map((q, qi) => {
          const picked = ansMap[qi];
          const isAnswered = picked !== undefined;
          const isRight = isAnswered && picked === q.answer;
          const cardCls = isAnswered ? (isRight ? 'is-correct' : 'is-wrong') : '';
          const txBadge = (saharOralNote && q.isTreatment)
            ? `<span class="oral-scope-tag written">Written Only</span>`
            : '';

          return `
            <div class="mcq-card ${cardCls}">
              <div class="mcq-q-row">
                <div class="mcq-q"><span class="mcq-num">Q${qi + 1}</span>${escapeHtml(q.q)}</div>
                ${txBadge}
              </div>
              <div class="mcq-options">
                ${q.options.map((opt, oi) => {
                  let cls = '';
                  if (isAnswered) {
                    if (oi === q.answer) cls = 'correct';
                    else if (oi === picked) cls = 'wrong';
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
              ` : ''}
            </div>
          `;
        }).join('')}
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <button id="btnMcqToAnki" class="tb-btn" style="padding:9px 14px;">← Back to Anki</button>
        <button id="btnMcqBottomRetry" class="btn-primary">↺ Retry All 10 MCQs</button>
      </div>
    `;

    root.querySelectorAll('.mcq-opt').forEach(btn => {
      btn.addEventListener('click', () => {
        const qi = Number(btn.dataset.qi);
        const oi = Number(btn.dataset.oi);
        if (!state.mcqAnswers[lec.id]) state.mcqAnswers[lec.id] = {};
        if (state.mcqAnswers[lec.id][qi] !== undefined) return;
        state.mcqAnswers[lec.id][qi] = oi;
        const ans = state.mcqAnswers[lec.id];
        if (Object.keys(ans).length === allQs.length) {
          const score = allQs.reduce((s, q, i) => s + (ans[i] === q.answer ? 1 : 0), 0);
          state.mcqBest[lec.id] = Math.max(state.mcqBest[lec.id] || 0, score);
        }
        scheduleSave();
        updateTopbar();
        renderMcq();
      });
    });

    document.getElementById('btnMcqRevealAll').addEventListener('click', () => {
      if (!state.mcqAnswers[lec.id]) state.mcqAnswers[lec.id] = {};
      allQs.forEach((q, i) => {
        if (state.mcqAnswers[lec.id][i] === undefined) state.mcqAnswers[lec.id][i] = q.answer;
      });
      scheduleSave();
      updateTopbar();
      renderMcq();
    });

    const resetQuiz = () => {
      delete state.mcqAnswers[lec.id];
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
    else if (state.activeTab === 'reader') ensurePdfLoaded(false);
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
    document.getElementById('btnQuickAnki').addEventListener('click', toggleQuickAnki);
    document.getElementById('savePill').addEventListener('click', promptCloudSyncKey);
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

    // Commit Timer events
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
      if (state.activeTab === 'anki' && state.ankiMode !== 'bank' && currentCard) {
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

  // ==================== COMMIT TIMER ENGINE ====================
  let timerInterval = null;
  let timerLastSaveSec = 0;

  function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function ensureTimerState() {
    const def = defaultState().timer;
    if (!state.timer || typeof state.timer !== 'object') state.timer = def;
    else state.timer = { ...def, ...state.timer, daily: state.timer.daily || {} };
    return state.timer;
  }

  function formatMMSS(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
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
    } catch (_) {}
  }

  function flushTimerLog(now = Date.now()) {
    const t = ensureTimerState();
    if (!t.running || !t.startedAt) return;
    const deltaSec = Math.max(0, Math.floor((now - t.startedAt) / 1000));
    if (deltaSec <= 0) return;
    const dk = todayKey();
    t.daily[dk] = (t.daily[dk] || 0) + deltaSec;
    if (t.lockedLecId && LEC_MAP[t.lockedLecId]) {
      const ls = getLecState(t.lockedLecId);
      ls.studySec = (ls.studySec || 0) + deltaSec;
    }
    t.startedAt = now;
  }

  function tickTimer() {
    const t = ensureTimerState();
    if (t.running) {
      const now = Date.now();
      if (t.mode === 'down' && now >= t.endsAt) {
        flushTimerLog(t.endsAt);
        t.running = false;
        t.done = true;
        t.remainingMs = 0;
        t.startedAt = 0;
        t.endsAt = 0;
        playDoneChime();
        scheduleSave();
        const pop = document.getElementById('timerPopover');
        if (pop) pop.classList.remove('hidden');
      } else {
        const secNow = Math.floor(now / 1000);
        if (secNow - timerLastSaveSec >= 15) {
          flushTimerLog(now);
          timerLastSaveSec = secNow;
          scheduleSave();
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
      if (t.mode === 'down') t.remainingMs = Math.max(0, t.endsAt - now);
      else t.elapsedMs = Math.max(0, t.elapsedMs + (now - (t.lastResumeAt || now)));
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
    const add = 5 * 60 * 1000;
    const wasDone = t.done;
    t.done = false;
    if (t.mode === 'up') {
      t.mode = 'down';
      t.presetMin = 25;
      t.remainingMs = add;
      if (t.running) t.endsAt = Date.now() + add;
    } else if (t.running) {
      t.endsAt += add;
    } else if (wasDone || t.remainingMs <= 0) {
      // Auto-resume when adding +5m to a finished timer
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
    let showMs = 0;
    if (t.mode === 'down') {
      showMs = t.running ? Math.max(0, t.endsAt - now) : t.remainingMs;
    } else {
      showMs = t.running ? t.elapsedMs + (now - (t.lastResumeAt || now)) : t.elapsedMs;
    }
    const txt = formatMMSS(showMs);
    const pill = document.getElementById('btnTimerPill');
    const disp = document.getElementById('timerDisplay');
    const big = document.getElementById('tpBigTime');
    const icon = document.getElementById('timerIcon');
    const btnMain = document.getElementById('btnTimerStartPause');
    const lecTag = document.getElementById('tpLecTag');
    const chk = document.getElementById('chkTimerLock');

    if (disp) disp.textContent = txt;
    if (big) big.textContent = t.done ? '00:00' : txt;
    if (icon) icon.textContent = t.done ? '🔔' : t.running ? '⏳' : '⏱';
    if (pill) {
      pill.classList.toggle('running', Boolean(t.running));
      pill.classList.toggle('done', Boolean(t.done));
    }
    if (btnMain) btnMain.textContent = t.running ? 'Pause' : t.done ? 'Restart Session' : 'Start & Commit';
    const btnReset = document.getElementById('btnTimerReset');
    if (btnReset) btnReset.title = t.done ? 'Dismiss & Reset' : 'Reset timer';
    if (chk) chk.checked = Boolean(t.warnOnSwitch);
    if (lecTag) {
      const l = t.lockedLecId ? LEC_MAP[t.lockedLecId] : LEC_MAP[state.activeLecId];
      lecTag.textContent = t.done
        ? '✓ Time up!'
        : (t.lockedLecId && l ? `🔒 ${l.num}` : (l ? `Next: ${l.num}` : 'No lock'));
    }

    document.querySelectorAll('.tp-preset').forEach(b => {
      const isUp = b.dataset.preset === 'up';
      const active = (t.mode === 'up' && isUp) || (t.mode === 'down' && !isUp && Number(b.dataset.preset) === t.presetMin);
      b.classList.toggle('active', active);
    });

    const todaySec = (t.daily[todayKey()] || 0) + (t.running && t.startedAt ? Math.max(0, Math.floor((now - t.startedAt) / 1000)) : 0);
    const activeLs = state.activeLecId ? getLecState(state.activeLecId) : null;
    const liveLecExtra = (t.running && t.lockedLecId === state.activeLecId && t.startedAt)
      ? Math.max(0, Math.floor((now - t.startedAt) / 1000))
      : 0;
    const lecSec = (activeLs ? activeLs.studySec || 0 : 0) + liveLecExtra;

    const elToday = document.getElementById('tpTodayMin');
    const elLec = document.getElementById('tpLecMin');
    if (elToday) elToday.textContent = formatMins(todaySec);
    if (elLec) elLec.textContent = formatMins(lecSec);
  }

  function startTimerLoop() {
    if (timerInterval) clearInterval(timerInterval);
    updateTimerUI();
    timerInterval = setInterval(tickTimer, 1000);
  }

  // ==================== BOOT ====================
  loadLocal();
  applyTheme();
  bindEvents();
  renderAll();
  startTimerLoop();
  syncWithDiskOnBoot();
})();
