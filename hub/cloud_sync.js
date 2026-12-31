/**
 * PT Study Hub — Fortified Cross-Device Cloud Sync (Supabase REST + x-sync-key RLS)
 * Zero external SDK needed — uses native fetch() with timeouts, retries, offline guards,
 * and safe keepalive flushing. Backward-compatible with both PT Ortho Hub and Surgery Oral Anki.
 */
(function () {
  'use strict';

  const SUPABASE_URL = 'https://cazjmhbqdysvfduaohkq.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_f6P9cnMfvAUzs3IVbm9TVA_Xwi0ag1c';
  const SYNC_KEY_STORAGE = 'pt_study_sync_key_v1';
  const DEVICE_ID_STORAGE = 'pt_study_device_id_v1';
  const DEFAULT_TIMEOUT_MS = 12000;
  const KEEPALIVE_MAX_BYTES = 58000; // Browser keepalive limit is ~64KB

  let lastSuccessAt = 0;
  let lastError = null;

  function normalizeKey(raw) {
    return String(raw || '').trim().toLowerCase().replace(/\s+/g, '-');
  }

  function getSyncKey() {
    try {
      return normalizeKey(localStorage.getItem(SYNC_KEY_STORAGE) || '');
    } catch (_) {
      return '';
    }
  }

  function setSyncKey(raw) {
    const k = normalizeKey(raw);
    try {
      if (k) localStorage.setItem(SYNC_KEY_STORAGE, k);
      else localStorage.removeItem(SYNC_KEY_STORAGE);
    } catch (_) {}
    return k;
  }

  function getDeviceId() {
    try {
      let id = localStorage.getItem(DEVICE_ID_STORAGE);
      if (!id) {
        id = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
        localStorage.setItem(DEVICE_ID_STORAGE, id);
      }
      return id;
    } catch (_) {
      return 'dev_ephemeral';
    }
  }

  function makeHeaders(syncKey, extra = {}) {
    return {
      apikey: SUPABASE_KEY,
      Authorization: 'Bearer ' + SUPABASE_KEY,
      'x-sync-key': syncKey,
      'Content-Type': 'application/json',
      ...extra
    };
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function isRetryableFailure(res) {
    if (!res || res.ok) return false;
    if (res.reason === 'network' || res.reason === 'timeout') return true;
    if (res.reason === 'http' && (res.status === 408 || res.status === 429 || res.status >= 500)) return true;
    return false;
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
    // Keepalive requests cannot reliably use AbortController across all mobile browsers
    if (options.keepalive) {
      return fetch(url, options);
    }
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetch(url, ctrl ? { ...options, signal: ctrl.signal } : options);
      return res;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function formatError(res) {
    if (!res || res.ok) return '';
    if (res.reason === 'no_key') return 'No Cloud Sync Code configured.';
    if (res.reason === 'offline') return 'You are offline — changes are saved locally and will sync when back online.';
    if (res.reason === 'timeout') return 'Cloud request timed out — will retry automatically.';
    if (res.reason === 'serialize') return 'Could not encode local progress data.';
    if (res.reason === 'http') {
      if (res.status === 401 || res.status === 403) return `Access rejected (HTTP ${res.status}). Check your Sync Code.`;
      if (res.status === 413) return 'Progress payload is too large for cloud sync (HTTP 413).';
      if (res.status === 429) return 'Cloud sync rate-limited (HTTP 429) — retrying shortly.';
      return `Cloud server error (HTTP ${res.status}).`;
    }
    return 'Network error reaching cloud — changes remain safe locally.';
  }

  async function pullOnce(appName, syncKey, opts = {}) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { ok: false, reason: 'offline', message: 'Browser offline' };
    }
    try {
      const url = `${SUPABASE_URL}/rest/v1/study_progress?app_name=eq.${encodeURIComponent(appName)}&sync_key=eq.${encodeURIComponent(syncKey)}&select=data,updated_at&limit=1`;
      const res = await fetchWithTimeout(
        url,
        { headers: makeHeaders(syncKey), cache: 'no-store' },
        opts.timeoutMs || DEFAULT_TIMEOUT_MS
      );
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        return { ok: false, reason: 'http', status: res.status, message: txt };
      }
      const rows = await res.json();
      if (Array.isArray(rows) && rows.length > 0) {
        return { ok: true, row: rows[0] };
      }
      return { ok: true, row: null };
    } catch (err) {
      const isAbort = err && (err.name === 'AbortError' || String(err).includes('AbortError'));
      return { ok: false, reason: isAbort ? 'timeout' : 'network', message: String(err) };
    }
  }

  async function pull(appName, syncKey = getSyncKey(), opts = {}) {
    const cleanKey = normalizeKey(syncKey);
    if (!cleanKey || cleanKey.length < 4) return { ok: false, reason: 'no_key' };

    const maxRetries = opts.noRetry ? 0 : (typeof opts.retries === 'number' ? opts.retries : 2);
    const delays = [600, 1600, 3200];
    let result = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      result = await pullOnce(appName, cleanKey, opts);
      if (result.ok) {
        lastSuccessAt = Date.now();
        lastError = null;
        return result;
      }
      if (!isRetryableFailure(result) || attempt === maxRetries) break;
      await sleep(delays[attempt] || 2000);
    }

    lastError = result;
    return result;
  }

  async function pushOnce(appName, bodyStr, syncKey, opts = {}) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { ok: false, reason: 'offline', message: 'Browser offline' };
    }
    try {
      const url = `${SUPABASE_URL}/rest/v1/study_progress?on_conflict=sync_key,app_name`;
      const byteLen = typeof Blob !== 'undefined' ? new Blob([bodyStr]).size : bodyStr.length;
      const useKeepalive = Boolean(opts.keepalive && byteLen <= KEEPALIVE_MAX_BYTES);

      const res = await fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: makeHeaders(syncKey, { Prefer: 'resolution=merge-duplicates,return=minimal' }),
          body: bodyStr,
          keepalive: useKeepalive,
          cache: 'no-store'
        },
        opts.timeoutMs || DEFAULT_TIMEOUT_MS
      );
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        return { ok: false, reason: 'http', status: res.status, message: txt };
      }
      return { ok: true, bytes: byteLen };
    } catch (err) {
      const isAbort = err && (err.name === 'AbortError' || String(err).includes('AbortError'));
      return { ok: false, reason: isAbort ? 'timeout' : 'network', message: String(err) };
    }
  }

  async function push(appName, data, updatedAt = Date.now(), syncKey = getSyncKey(), opts = {}) {
    const cleanKey = normalizeKey(syncKey);
    if (!cleanKey || cleanKey.length < 4) return { ok: false, reason: 'no_key' };

    let bodyStr;
    try {
      const payload = {
        sync_key: cleanKey,
        app_name: appName,
        data: data,
        updated_at: Number(updatedAt) || Date.now()
      };
      bodyStr = JSON.stringify(payload);
    } catch (err) {
      const fail = { ok: false, reason: 'serialize', message: String(err) };
      lastError = fail;
      return fail;
    }

    const maxRetries = (opts.noRetry || opts.keepalive) ? 0 : (typeof opts.retries === 'number' ? opts.retries : 2);
    const delays = [600, 1600, 3200];
    let result = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      result = await pushOnce(appName, bodyStr, cleanKey, opts);
      if (result.ok) {
        lastSuccessAt = Date.now();
        lastError = null;
        return result;
      }
      if (!isRetryableFailure(result) || attempt === maxRetries) break;
      await sleep(delays[attempt] || 2000);
    }

    lastError = result;
    return result;
  }

  window.PTCloudSync = {
    getSyncKey,
    setSyncKey,
    normalizeKey,
    getDeviceId,
    formatError,
    getLastSuccessAt: () => lastSuccessAt,
    getLastError: () => lastError,
    pull,
    push
  };
})();
