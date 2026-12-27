/**
 * PT Study Hub — Cross-Device Cloud Sync (Supabase REST + x-sync-key RLS)
 * Zero external SDK needed — uses native fetch().
 */
(function () {
  'use strict';

  const SUPABASE_URL = 'https://cazjmhbqdysvfduaohkq.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_f6P9cnMfvAUzs3IVbm9TVA_Xwi0ag1c';
  const SYNC_KEY_STORAGE = 'pt_study_sync_key_v1';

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

  function makeHeaders(syncKey, extra = {}) {
    return {
      apikey: SUPABASE_KEY,
      Authorization: 'Bearer ' + SUPABASE_KEY,
      'x-sync-key': syncKey,
      'Content-Type': 'application/json',
      ...extra
    };
  }

  async function pull(appName, syncKey = getSyncKey()) {
    if (!syncKey || syncKey.length < 4) return { ok: false, reason: 'no_key' };
    try {
      const url = `${SUPABASE_URL}/rest/v1/study_progress?app_name=eq.${encodeURIComponent(appName)}&sync_key=eq.${encodeURIComponent(syncKey)}&select=data,updated_at&limit=1`;
      const res = await fetch(url, { headers: makeHeaders(syncKey), cache: 'no-store' });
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
      return { ok: false, reason: 'network', message: String(err) };
    }
  }

  async function push(appName, data, updatedAt = Date.now(), syncKey = getSyncKey()) {
    if (!syncKey || syncKey.length < 4) return { ok: false, reason: 'no_key' };
    try {
      const url = `${SUPABASE_URL}/rest/v1/study_progress?on_conflict=sync_key,app_name`;
      const payload = {
        sync_key: syncKey,
        app_name: appName,
        data: data,
        updated_at: updatedAt
      };
      const res = await fetch(url, {
        method: 'POST',
        headers: makeHeaders(syncKey, { Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        return { ok: false, reason: 'http', status: res.status, message: txt };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: 'network', message: String(err) };
    }
  }

  window.PTCloudSync = {
    getSyncKey,
    setSyncKey,
    normalizeKey,
    pull,
    push
  };
})();
