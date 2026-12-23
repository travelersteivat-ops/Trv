/**
 * HanziCraft Sisteng — Firebase Firestore Cloud Sync (Drop-in Module · hanziflashcard-6c3a3)
 * Kompatibel dengan: flashcard-mandarin-v14.12.01.F.html
 *
 * Fitur utama:
 * - Terintegrasi langsung dengan index.html (<script type="module" src="./firebase-sync.js"></script> sebelum </body>)
 * - Auto-refresh UI live via window.__HC_BRIDGE__.reloadFromStorage() (fallback banner bila tidak tersedia)
 * - Offline-first: jika offline atau belum dikonfigurasi, aplikasi tetap berjalan normal 100% lokal
 * - Penyimpanan Chunked (20 bucket deterministik: b00–b19) agar aman jauh di bawah batas 1 MiB/dokumen Firestore
 *   dan hemat kuota baca/tulis Spark Plan (~21 reads per buka, ~1 write per kartu yang direview)
 * - Sinkronisasi real-time (onSnapshot) lintas HP (POCO F7) & laptop/desktop
 * - Conflict-safe merge: per-kartu (timestamp modifikasi) + per-hari heatmap (Math.max) + union bacaan/kalimat kustom
 * - Autentikasi Email/Password & Google Sign-In (dengan fallback redirect untuk PWA/Android)
 * - API key Gemini TIDAK pernah ikut disinkronkan ke cloud
 */

const STORAGE_KEY = 'hanzicraft_mandarin_v14_12';
const META_KEY = 'hanzicraft_mandarin_v14_12_meta';
const SYNC_CFG_KEY = 'hanzicraft_fb_config_v1';
const SYNC_STATE_KEY = 'hanzicraft_fb_state_v1';

// Konfigurasi proyek Firebase HanziCraft aktif (tertanam otomatis di semua perangkat)
const DEFAULT_FIREBASE_CONFIG = {
  apiKey: "AIzaSyBDkED9VbF-kp0_wdEDURO8KztGQgcCUeo",
  authDomain: "hanziflashcard-6c3a3.firebaseapp.com",
  projectId: "hanziflashcard-6c3a3",
  storageBucket: "hanziflashcard-6c3a3.firebasestorage.app",
  messagingSenderId: "1451327541",
  appId: "1:1451327541:web:29d72c7a3e46e92e7a717c",
  measurementId: "G-SQ5EL9LJ39"
};

// Sesuaikan bila Firebase Console menampilkan versi SDK web yang lebih baru
const FIREBASE_SDK_VER = '10.14.1';
const BUCKET_COUNT = 20;
const SYNC_DEBOUNCE_MS = 1200;
const MIN_RESUME_SYNC_MS = 10000;
const SYNC_PROJ_KEY = 'hanzicraft_fb_active_project_v1';
const MAX_DOC_BYTES = 900000; // Buffer aman di bawah batas keras Firestore (1.048.576 byte)

// Simpan referensi asli Storage.prototype agar sessionStorage tidak ikut terdampak dan hasil sync tidak memicu loop
const rawSetItem = Storage.prototype.setItem;
const rawGetItem = Storage.prototype.getItem;
const origSetItem = (k, v) => rawSetItem.call(localStorage, k, v);
const origGetItem = (k) => rawGetItem.call(localStorage, k);

let isApplyingRemote = false;
let suppressLocalReloadPrompt = false;
let pushTimer = null;
let unsubBuckets = null;
let unsubMeta = null;

// Handle modul Firebase (dimuat dinamis hanya saat online & terkonfigurasi)
let fbAppMod = null;
let fbAuthMod = null;
let fbFsMod = null;
let fbApp = null;
let fbAuth = null;
let fbDb = null;
let currentUser = null;
let bootInProgress = false;

// Snapshot lokal untuk deteksi perubahan (diff per-kartu)
let lastVocabJsonByKey = new Map();
let lastMetaStr = '';

// ---------- Util Dasar ----------
function genId(prefix) {
  return prefix + '_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function byteLen(str) {
  try {
    return new TextEncoder().encode(str).length;
  } catch {
    return str.length * 2;
  }
}

function bucketIndex(key) {
  // FNV-1a 32-bit hash deterministik
  let h = 2166136261 >>> 0;
  const s = String(key || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h % BUCKET_COUNT;
}

function bucketId(i) {
  return 'b' + String(i).padStart(2, '0');
}

function escHtml(s) {
  return String(s || '').replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function fmtTime(ts) {
  if (!ts) return 'Belum pernah';
  try {
    return new Date(ts).toLocaleString('id-ID', {
      day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
    });
  } catch {
    return String(ts);
  }
}

function loadSyncState() {
  const base = {
    deviceId: genId('dev'),
    lastSyncAt: 0,
    metaUpdatedAt: 0,
    cardMods: {},
    deleted: {},
    dirtyBuckets: [],
    metaDirty: false,
    autoSync: true,
    hasDoneInitialSync: false
  };
  try {
    const raw = origGetItem(SYNC_STATE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw);
    return Object.assign(base, parsed, {
      cardMods: parsed.cardMods && typeof parsed.cardMods === 'object' ? parsed.cardMods : {},
      deleted: parsed.deleted && typeof parsed.deleted === 'object' ? parsed.deleted : {},
      dirtyBuckets: Array.isArray(parsed.dirtyBuckets) ? parsed.dirtyBuckets : []
    });
  } catch {
    return base;
  }
}

let syncState = loadSyncState();

function saveSyncState() {
  try {
    origSetItem(SYNC_STATE_KEY, JSON.stringify(syncState));
  } catch (e) {
    console.warn('[FirebaseSync] Gagal menyimpan syncState:', e);
  }
}

function hasValidConfig(cfg) {
  return !!(cfg && cfg.apiKey && cfg.projectId && cfg.authDomain && cfg.appId);
}

function loadFirebaseConfig() {
  try {
    const raw = origGetItem(SYNC_CFG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (hasValidConfig(parsed)) {
        // Jika localStorage masih menyimpan proyek lama (mis. flashcard-73b72) tanpa override manual baru,
        // alihkan otomatis ke DEFAULT_FIREBASE_CONFIG (hanziflashcard-6c3a3).
        if (hasValidConfig(DEFAULT_FIREBASE_CONFIG) && parsed.projectId !== DEFAULT_FIREBASE_CONFIG.projectId && !parsed._manualOverride) {
          console.info('[FirebaseSync] Mengalihkan konfigurasi lama', parsed.projectId, '→', DEFAULT_FIREBASE_CONFIG.projectId);
          origSetItem(SYNC_CFG_KEY, JSON.stringify(DEFAULT_FIREBASE_CONFIG));
          resetSyncStateForProjectSwitch();
          return DEFAULT_FIREBASE_CONFIG;
        }
        return parsed;
      }
    }
  } catch {}
  if (hasValidConfig(DEFAULT_FIREBASE_CONFIG)) {
    const lastProj = origGetItem(SYNC_PROJ_KEY);
    if (lastProj && lastProj !== DEFAULT_FIREBASE_CONFIG.projectId) {
      resetSyncStateForProjectSwitch();
    }
    return DEFAULT_FIREBASE_CONFIG;
  }
  return null;
}

function resetSyncStateForProjectSwitch() {
  syncState.hasDoneInitialSync = false;
  syncState.lastSyncAt = 0;
  syncState.dirtyBuckets = [];
  syncState.metaDirty = false;
  saveSyncState();
}

function parseFirebaseConfigInput(rawText) {
  const txt = String(rawText || '').trim();
  if (!txt) throw new Error('Teks konfigurasi kosong.');
  // 1. Coba parse JSON murni
  try {
    const j = JSON.parse(txt);
    if (hasValidConfig(j)) return j;
  } catch {}
  // 2. Ekstrak dari snippet JS Firebase Console: const firebaseConfig = { apiKey: "...", ... };
  const keys = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId', 'measurementId'];
  const out = {};
  for (const k of keys) {
    const re = new RegExp(`["']?${k}["']?\\s*:\\s*["']([^"']+)["']`);
    const m = txt.match(re);
    if (m) out[k] = m[1].trim();
  }
  if (!hasValidConfig(out)) {
    throw new Error('Field wajib tidak lengkap (perlu apiKey, authDomain, projectId, dan appId).');
  }
  return out;
}

function readLocalVocab() {
  try {
    const raw = origGetItem(STORAGE_KEY);
    if (!raw) return null;
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
}

function readLocalMeta() {
  try {
    const raw = origGetItem(META_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function buildKeyedMap(arr) {
  const counts = new Map();
  for (const v of arr || []) {
    const hz = String((v && v.hanzi) || '');
    counts.set(hz, (counts.get(hz) || 0) + 1);
  }
  const map = new Map();
  const seen = new Map();
  (arr || []).forEach((v, idx) => {
    if (!v || typeof v !== 'object') return;
    const hz = String(v.hanzi || '').trim();
    if (!hz) return;
    let key = hz;
    if ((counts.get(hz) || 0) > 1) {
      const occ = (seen.get(hz) || 0) + 1;
      seen.set(hz, occ);
      key = `${hz}#${v.no ?? idx}_${occ}`;
    }
    map.set(key, v);
  });
  return map;
}

function hasCardProgress(v) {
  if (!v) return false;
  return !!((v.reps || 0) > 0 || (v.interval || 0) > 0 || (v.lapses || 0) > 0 || v.star || v.isCustom || (v.note && String(v.note).trim()));
}

function snapshotLocalState() {
  const arr = readLocalVocab();
  lastVocabJsonByKey = new Map();
  if (arr) {
    const km = buildKeyedMap(arr);
    for (const [k, v] of km.entries()) {
      lastVocabJsonByKey.set(k, JSON.stringify(v));
    }
  }
  lastMetaStr = origGetItem(META_KEY) || '';
}

// ---------- Logika Merge Conflict-Safe ----------
function mergeCard(localItem, localMod, remoteItem, remoteMod) {
  if (!localItem) return { item: Object.assign({}, remoteItem), mod: remoteMod || 0, tookRemote: true };
  if (!remoteItem) return { item: Object.assign({}, localItem), mod: localMod || 0, tookRemote: false };

  const lm = Number(localMod) || 0;
  const rm = Number(remoteMod) || 0;

  if (rm > lm) return { item: Object.assign({}, remoteItem), mod: rm, tookRemote: true };
  if (lm > rm) return { item: Object.assign({}, localItem), mod: lm, tookRemote: false };

  // Tie-break bila keduanya belum punya timestamp edit (mis. instalasi awal)
  const lp = (localItem.reps || 0) * 10 + (localItem.interval || 0) + (localItem.lapses || 0) * 2 + (localItem.star ? 5 : 0) + (localItem.isCustom ? 5 : 0);
  const rp = (remoteItem.reps || 0) * 10 + (remoteItem.interval || 0) + (remoteItem.lapses || 0) * 2 + (remoteItem.star ? 5 : 0) + (remoteItem.isCustom ? 5 : 0);
  if (rp > lp) return { item: Object.assign({}, remoteItem), mod: rm, tookRemote: true };
  if (lp > rp) return { item: Object.assign({}, localItem), mod: lm, tookRemote: false };

  // Bila progres sama, pilih yang isinya lebih lengkap (mis. sudah diperkaya JSON AI)
  const lLen = JSON.stringify(localItem).length;
  const rLen = JSON.stringify(remoteItem).length;
  if (rLen > lLen) return { item: Object.assign({}, remoteItem), mod: rm, tookRemote: true };
  return { item: Object.assign({}, localItem), mod: lm, tookRemote: false };
}

function mergeMeta(localMeta, localTs, remoteMeta, remoteTs) {
  if (!localMeta && !remoteMeta) return { meta: null, ts: 0, changed: false };
  if (!localMeta) return { meta: Object.assign({}, remoteMeta), ts: remoteTs || Date.now(), changed: true };
  if (!remoteMeta) return { meta: Object.assign({}, localMeta), ts: localTs || 0, changed: false };

  const lt = Number(localTs) || 0;
  const rt = Number(remoteTs) || 0;
  const base = rt >= lt ? Object.assign({}, localMeta, remoteMeta) : Object.assign({}, remoteMeta, localMeta);

  // Merge riwayat heatmap per tanggal secara kumulatif maksimum (anti hilang)
  const lh = (localMeta.history && typeof localMeta.history === 'object') ? localMeta.history : {};
  const rh = (remoteMeta.history && typeof remoteMeta.history === 'object') ? remoteMeta.history : {};
  const hist = {};
  const days = new Set([...Object.keys(lh), ...Object.keys(rh)]);
  for (const d of days) {
    const a = lh[d] || {};
    const b = rh[d] || {};
    hist[d] = {
      rev: Math.max(Number(a.rev) || 0, Number(b.rev) || 0),
      newC: Math.max(Number(a.newC) || 0, Number(b.newC) || 0),
      qOk: Math.max(Number(a.qOk) || 0, Number(b.qOk) || 0),
      qTot: Math.max(Number(a.qTot) || 0, Number(b.qTot) || 0)
    };
  }
  base.history = hist;

  // Statistik kuis global
  base.quizTotal = Math.max(Number(localMeta.quizTotal) || 0, Number(remoteMeta.quizTotal) || 0);
  base.quizCorrect = Math.max(Number(localMeta.quizCorrect) || 0, Number(remoteMeta.quizCorrect) || 0);

  // Streak & counter harian
  const lDay = String(localMeta.lastDay || '');
  const rDay = String(remoteMeta.lastDay || '');
  if (lDay === rDay) {
    base.lastDay = lDay;
    base.reviewedToday = Math.max(Number(localMeta.reviewedToday) || 0, Number(remoteMeta.reviewedToday) || 0);
    base.newToday = Math.max(Number(localMeta.newToday) || 0, Number(remoteMeta.newToday) || 0);
    base.streak = Math.max(Number(localMeta.streak) || 0, Number(remoteMeta.streak) || 0);
  } else if (rDay > lDay) {
    base.lastDay = rDay;
    base.reviewedToday = Number(remoteMeta.reviewedToday) || 0;
    base.newToday = Number(remoteMeta.newToday) || 0;
    base.streak = Math.max(Number(remoteMeta.streak) || 0, Number(localMeta.streak) || 0);
  } else {
    base.lastDay = lDay;
    base.reviewedToday = Number(localMeta.reviewedToday) || 0;
    base.newToday = Number(localMeta.newToday) || 0;
    base.streak = Math.max(Number(localMeta.streak) || 0, Number(remoteMeta.streak) || 0);
  }

  // Union bacaan selesai
  base.readDone = [...new Set([
    ...(Array.isArray(localMeta.readDone) ? localMeta.readDone : []),
    ...(Array.isArray(remoteMeta.readDone) ? remoteMeta.readDone : [])
  ])];

  // Union bacaan kustom AI
  const readMap = new Map();
  for (const r of [...(localMeta.customReadings || []), ...(remoteMeta.customReadings || [])]) {
    if (!r || typeof r !== 'object') continue;
    const rk = r.id || r.title;
    if (rk && !readMap.has(rk)) readMap.set(rk, r);
  }
  base.customReadings = [...readMap.values()];

  // Union soal susun kalimat kustom AI
  const sentMap = new Map();
  for (const s of [...(localMeta.customSentences || []), ...(remoteMeta.customSentences || [])]) {
    if (!s || typeof s !== 'object') continue;
    const sk = s.full || JSON.stringify(s.chunks || []);
    if (sk && !sentMap.has(sk)) sentMap.set(sk, s);
  }
  base.customSentences = [...sentMap.values()];

  const changed = JSON.stringify(base) !== JSON.stringify(localMeta);
  return { meta: base, ts: Math.max(lt, rt), changed };
}

function writeMergedLocal(vocabArr, metaObj) {
  isApplyingRemote = true;
  try {
    if (vocabArr) {
      vocabArr.sort((a, b) => (Number(a.no) || 0) - (Number(b.no) || 0));
      const str = JSON.stringify(vocabArr);
      origSetItem(STORAGE_KEY, str);
      const km = buildKeyedMap(vocabArr);
      lastVocabJsonByKey = new Map();
      for (const [k, v] of km.entries()) lastVocabJsonByKey.set(k, JSON.stringify(v));
    }
    if (metaObj) {
      const mStr = JSON.stringify(metaObj);
      origSetItem(META_KEY, mStr);
      lastMetaStr = mStr;
    }
  } finally {
    isApplyingRemote = false;
  }
}

// Segarkan array memori & tampilan aktif aplikasi tanpa perlu muat ulang halaman
function refreshHostApp(toastText) {
  const bridge = (typeof window !== 'undefined') ? window.__HC_BRIDGE__ : null;
  if (!bridge || typeof bridge.reloadFromStorage !== 'function') return false;
  isApplyingRemote = true;
  try {
    bridge.reloadFromStorage();
    if (toastText && typeof bridge.toast === 'function') {
      bridge.toast(toastText);
    }
    return true;
  } catch (e) {
    console.warn('[FirebaseSync] Live refresh gagal, gunakan banner reload:', e);
    return false;
  } finally {
    isApplyingRemote = false;
  }
}

// ---------- Intercept localStorage.setItem ----------
Storage.prototype.setItem = function (key, value) {
  rawSetItem.call(this, key, value);
  if (this !== localStorage || isApplyingRemote) return;
  if (key === STORAGE_KEY) {
    onLocalVocabWrite(String(value));
  } else if (key === META_KEY) {
    onLocalMetaWrite(String(value));
  }
};

function markBucketDirty(bi) {
  if (!syncState.dirtyBuckets.includes(bi)) {
    syncState.dirtyBuckets.push(bi);
  }
}

function onLocalVocabWrite(jsonStr) {
  let arr;
  try {
    arr = JSON.parse(jsonStr);
    if (!Array.isArray(arr)) return;
  } catch {
    return;
  }

  const now = Date.now();
  const nextMap = buildKeyedMap(arr);
  const wasEmpty = lastVocabJsonByKey.size === 0;
  let dirtyCount = 0;

  // Kartu ditambah / berubah
  for (const [k, v] of nextMap.entries()) {
    const vJson = JSON.stringify(v);
    const prevJson = lastVocabJsonByKey.get(k);
    if (prevJson === undefined) {
      if (!wasEmpty || hasCardProgress(v)) {
        syncState.cardMods[k] = now;
        delete syncState.deleted[k];
        markBucketDirty(bucketIndex(k));
        dirtyCount++;
      }
    } else if (prevJson !== vJson) {
      syncState.cardMods[k] = now;
      delete syncState.deleted[k];
      markBucketDirty(bucketIndex(k));
      dirtyCount++;
    }
    lastVocabJsonByKey.set(k, vJson);
  }

  // Kartu dihapus
  for (const oldKey of [...lastVocabJsonByKey.keys()]) {
    if (!nextMap.has(oldKey)) {
      syncState.deleted[oldKey] = now;
      delete syncState.cardMods[oldKey];
      lastVocabJsonByKey.delete(oldKey);
      markBucketDirty(bucketIndex(oldKey));
      dirtyCount++;
    }
  }

  if (dirtyCount > 0) {
    saveSyncState();
    schedulePush();
  }
}

function onLocalMetaWrite(jsonStr) {
  if (jsonStr === lastMetaStr) return;
  lastMetaStr = jsonStr;
  syncState.metaUpdatedAt = Date.now();
  syncState.metaDirty = true;
  saveSyncState();
  schedulePush();
}

function schedulePush() {
  if (!syncState.autoSync || !currentUser || !fbDb) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    setSyncStatus('Offline · menunggu koneksi untuk sinkron', 'warn');
    return;
  }
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    flushDirty().catch(err => setSyncStatus('Gagal kirim: ' + err.message, 'err'));
  }, SYNC_DEBOUNCE_MS);
}

// ---------- Firebase Dynamic Loader ----------
async function ensureFirebaseLoaded(cfg) {
  if (fbApp && fbAuth && fbDb && fbApp.options && fbApp.options.projectId === cfg.projectId) return;
  if (fbApp && fbApp.options && fbApp.options.projectId !== cfg.projectId) {
    window.location.reload();
    return;
  }
  const base = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VER}`;
  if (!fbAppMod) fbAppMod = await import(`${base}/firebase-app.js`);
  if (!fbAuthMod) fbAuthMod = await import(`${base}/firebase-auth.js`);
  if (!fbFsMod) fbFsMod = await import(`${base}/firebase-firestore.js`);

  const existing = fbAppMod.getApps();
  fbApp = existing.length ? existing[0] : fbAppMod.initializeApp(cfg);
  fbAuth = fbAuthMod.getAuth(fbApp);
  fbDb = fbFsMod.getFirestore(fbApp);

  // Pastikan sesi login bertahan di PWA/WebView Android meski aplikasi ditutup
  try {
    if (fbAuthMod.setPersistence && fbAuthMod.browserLocalPersistence) {
      await fbAuthMod.setPersistence(fbAuth, fbAuthMod.browserLocalPersistence);
    }
  } catch (e) {
    console.warn('[FirebaseSync] setPersistence warning:', e);
  }

  // Deteksi pergantian proyek Firebase agar perangkat langsung sinkron ulang dari awal
  const prevProj = origGetItem(SYNC_PROJ_KEY);
  if (prevProj && prevProj !== cfg.projectId) {
    resetSyncStateForProjectSwitch();
  }
  origSetItem(SYNC_PROJ_KEY, cfg.projectId);

  fbAuthMod.onAuthStateChanged(fbAuth, async (user) => {
    currentUser = user || null;
    updateAuthUI();
    stopRealtimeListeners();
    if (user) {
      setSyncStatus('Terhubung · menyinkronkan data...', 'loading');
      try {
        await performFullMerge();
        startRealtimeListeners();
      } catch (e) {
        console.error('[FirebaseSync] Sync error:', e);
        setSyncStatus('Gagal sinkron: ' + friendlyError(e), 'err');
      }
    } else {
      setSyncStatus('Belum masuk akun cloud', '');
    }
  });

  // Tangani kembalian signInWithRedirect (khusus mobile/PWA)
  try {
    await fbAuthMod.getRedirectResult(fbAuth);
  } catch (e) {
    if (e && e.code !== 'auth/null-user') {
      console.warn('[FirebaseSync] Redirect result:', e);
    }
  }
}

function friendlyError(err) {
  const code = err && err.code ? String(err.code) : '';
  const map = {
    'auth/invalid-credential': 'Email atau sandi salah.',
    'auth/wrong-password': 'Sandi salah.',
    'auth/user-not-found': 'Akun belum terdaftar. Klik "Daftar".',
    'auth/email-already-in-use': 'Email sudah terdaftar. Silakan klik "Masuk".',
    'auth/weak-password': 'Sandi minimal 6 karakter.',
    'auth/invalid-email': 'Format email tidak valid.',
    'auth/unauthorized-domain': 'Domain ini belum ditambahkan di Authorized Domains Firebase Console.',
    'auth/operation-not-allowed': 'Metode Email/Password belum diaktifkan di Authentication → Sign-in method Firebase Console.',
    'auth/network-request-failed': 'Koneksi jaringan gagal saat menghubungi Firebase Auth.',
    'auth/popup-blocked': 'Popup diblokir browser — coba lagi atau gunakan Email/Sandi.',
    'permission-denied': 'Akses Firestore ditolak — pastikan Rules sudah di-Publish (huruf kecil rules_version) & akun login sama.',
    'resource-exhausted': 'Kuota Firestore habis sementara — coba lagi nanti.',
    'unavailable': 'Koneksi ke Firestore sedang terputus.'
  };
  return map[code] || (err && err.message) || String(err);
}

// ---------- Operasi Firestore (Bucketed) ----------
function bucketColRef(uid) {
  return fbFsMod.collection(fbDb, 'users', uid, 'vocab_chunks');
}

function bucketDocRef(uid, bi) {
  return fbFsMod.doc(fbDb, 'users', uid, 'vocab_chunks', bucketId(bi));
}

function metaDocRef(uid) {
  return fbFsMod.doc(fbDb, 'users', uid, 'state', 'meta');
}

function buildBucketPayload(bi, km, mods, deletedMap, now) {
  const items = [];
  for (const [k, v] of km.entries()) {
    if (bucketIndex(k) === bi) {
      items.push({ k, d: v, m: Number(mods[k]) || 0 });
    }
  }
  const deleted = [];
  for (const [k, ts] of Object.entries(deletedMap || {})) {
    if (bucketIndex(k) === bi) {
      deleted.push({ k, m: Number(ts) || 0 });
    }
  }
  const payload = {
    items,
    deleted,
    updatedAt: now,
    deviceId: syncState.deviceId
  };
  const sz = byteLen(JSON.stringify(payload));
  if (sz > MAX_DOC_BYTES) {
    throw new Error(`Bucket ${bucketId(bi)} melebihi batas aman (${Math.round(sz / 1024)} KB). Pertimbangkan membagi koleksi.`);
  }
  return payload;
}

async function flushDirty() {
  if (!currentUser || !fbDb) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const uid = currentUser.uid;
  const now = Date.now();
  const buckets = [...syncState.dirtyBuckets];
  const metaDirty = !!syncState.metaDirty;
  if (!buckets.length && !metaDirty) return;

  setSyncStatus('Mengirim perubahan ke cloud...', 'loading');
  const km = buildKeyedMap(readLocalVocab() || []);
  const batch = fbFsMod.writeBatch(fbDb);

  for (const bi of buckets) {
    const payload = buildBucketPayload(bi, km, syncState.cardMods, syncState.deleted, now);
    batch.set(bucketDocRef(uid, bi), payload);
  }
  if (metaDirty) {
    const m = readLocalMeta();
    if (m) {
      batch.set(metaDocRef(uid), {
        meta: m,
        updatedAt: syncState.metaUpdatedAt || now,
        deviceId: syncState.deviceId,
        clientVersion: 'v14.12.01.F'
      });
    }
  }

  await batch.commit();
  syncState.dirtyBuckets = syncState.dirtyBuckets.filter(b => !buckets.includes(b));
  if (metaDirty) syncState.metaDirty = false;
  syncState.lastSyncAt = now;
  saveSyncState();
  setSyncStatus(`Tersinkron · ${fmtTime(now)}`, 'ok');
}

async function pushAllToCloud() {
  if (!currentUser || !fbDb) throw new Error('Masuk akun cloud terlebih dahulu.');
  const uid = currentUser.uid;
  const arr = readLocalVocab();
  if (!arr || !arr.length) throw new Error('Data kosakata lokal kosong.');
  const now = Date.now();
  setSyncStatus('Mengunggah penuh (20 bucket + meta)...', 'loading');

  const km = buildKeyedMap(arr);
  const batch = fbFsMod.writeBatch(fbDb);
  for (let bi = 0; bi < BUCKET_COUNT; bi++) {
    const payload = buildBucketPayload(bi, km, syncState.cardMods, syncState.deleted, now);
    batch.set(bucketDocRef(uid, bi), payload);
  }
  const m = readLocalMeta();
  if (m) {
    batch.set(metaDocRef(uid), {
      meta: m,
      updatedAt: syncState.metaUpdatedAt || now,
      deviceId: syncState.deviceId,
      clientVersion: 'v14.12.01.F'
    });
  }
  await batch.commit();
  syncState.dirtyBuckets = [];
  syncState.metaDirty = false;
  syncState.lastSyncAt = now;
  syncState.hasDoneInitialSync = true;
  saveSyncState();
  setSyncStatus(`Upload penuh berhasil · ${arr.length} kata · ${fmtTime(now)}`, 'ok');
}

async function performFullMerge(forcePull = false) {
  if (!currentUser || !fbDb) return;
  const uid = currentUser.uid;
  setSyncStatus('Memeriksa data di Firestore...', 'loading');

  let bucketSnap, metaSnap;
  try {
    [bucketSnap, metaSnap] = await Promise.all([
      fbFsMod.getDocsFromServer ? fbFsMod.getDocsFromServer(bucketColRef(uid)) : fbFsMod.getDocs(bucketColRef(uid)),
      fbFsMod.getDocFromServer ? fbFsMod.getDocFromServer(metaDocRef(uid)) : fbFsMod.getDoc(metaDocRef(uid))
    ]);
  } catch (serverErr) {
    console.warn('[FirebaseSync] Fallback dari server read ke cache/default:', serverErr && serverErr.code);
    [bucketSnap, metaSnap] = await Promise.all([
      fbFsMod.getDocs(bucketColRef(uid)),
      fbFsMod.getDoc(metaDocRef(uid))
    ]);
  }

  // Bila Firestore benar-benar kosong (perangkat pertama), langsung unggah semua!
  if (bucketSnap.empty && !metaSnap.exists()) {
    const localArr = readLocalVocab();
    if (localArr && localArr.length) {
      await pushAllToCloud();
      return;
    }
    setSyncStatus('Cloud kosong · belum ada data lokal untuk dikirim', 'warn');
    return;
  }

  const localArr = readLocalVocab() || [];
  const localMap = buildKeyedMap(localArr);
  const mergedMap = new Map();
  const nextMods = Object.assign({}, syncState.cardMods);
  const nextDel = Object.assign({}, syncState.deleted);
  const remoteSeenKeys = new Set();
  const bucketsToPush = new Set();
  let vocabChangedLocally = false;

  // 1. Proses semua item dari Firestore
  bucketSnap.forEach(docSnap => {
    const data = docSnap.data() || {};
    const biMatch = docSnap.id.match(/^b(\d+)$/);
    const bi = biMatch ? parseInt(biMatch[1], 10) : null;
    const remoteItems = Array.isArray(data.items) ? data.items : [];
    const remoteDeleted = Array.isArray(data.deleted) ? data.deleted : [];

    for (const delEntry of remoteDeleted) {
      if (!delEntry || !delEntry.k) continue;
      const dTs = Number(delEntry.m) || 0;
      if (dTs > (Number(nextDel[delEntry.k]) || 0)) {
        nextDel[delEntry.k] = dTs;
      }
    }

    for (const entry of remoteItems) {
      if (!entry || !entry.k || !entry.d) continue;
      const k = entry.k;
      const rMod = Number(entry.m) || 0;
      remoteSeenKeys.add(k);

      // Hormati tombstone penghapusan bila lebih baru
      const delTs = Number(nextDel[k]) || 0;
      if (!forcePull && delTs > rMod && delTs > (Number(syncState.cardMods[k]) || 0)) {
        if (localMap.has(k)) vocabChangedLocally = true;
        if (bi !== null) bucketsToPush.add(bi);
        continue;
      }

      const lItem = localMap.get(k);
      const lMod = Number(syncState.cardMods[k]) || 0;
      if (forcePull) {
        mergedMap.set(k, Object.assign({}, entry.d));
        nextMods[k] = rMod;
        if (!lItem || JSON.stringify(lItem) !== JSON.stringify(entry.d)) vocabChangedLocally = true;
      } else {
        const res = mergeCard(lItem, lMod, entry.d, rMod);
        mergedMap.set(k, res.item);
        nextMods[k] = res.mod;
        if (!lItem || (res.tookRemote && JSON.stringify(lItem) !== JSON.stringify(entry.d))) {
          vocabChangedLocally = true;
        }
        if (!res.tookRemote && lItem && JSON.stringify(lItem) !== JSON.stringify(entry.d) && bi !== null) {
          bucketsToPush.add(bi);
        }
      }
    }
  });

  // 2. Masukkan kartu lokal yang belum ada di remote
  if (!forcePull) {
    for (const [k, v] of localMap.entries()) {
      if (remoteSeenKeys.has(k)) continue;
      const delTs = Number(nextDel[k]) || 0;
      const lMod = Number(syncState.cardMods[k]) || 0;
      if (delTs > lMod) {
        vocabChangedLocally = true;
        continue;
      }
      mergedMap.set(k, v);
      nextMods[k] = lMod;
      bucketsToPush.add(bucketIndex(k));
    }
  } else if (mergedMap.size === 0 && localMap.size > 0) {
    // Safeguard jika remote kosong tidak terduga
    for (const [k, v] of localMap.entries()) mergedMap.set(k, v);
  }

  // 3. Merge meta
  const localMeta = readLocalMeta();
  const remoteMetaDoc = metaSnap.exists() ? metaSnap.data() : null;
  const metaMerge = forcePull && remoteMetaDoc && remoteMetaDoc.meta
    ? { meta: remoteMetaDoc.meta, ts: Number(remoteMetaDoc.updatedAt) || Date.now(), changed: JSON.stringify(remoteMetaDoc.meta) !== JSON.stringify(localMeta) }
    : mergeMeta(localMeta, syncState.metaUpdatedAt, remoteMetaDoc && remoteMetaDoc.meta, remoteMetaDoc && remoteMetaDoc.updatedAt);

  const mergedArr = [...mergedMap.values()];
  if (vocabChangedLocally || metaMerge.changed) {
    writeMergedLocal(vocabChangedLocally ? mergedArr : null, metaMerge.changed ? metaMerge.meta : null);
  }

  syncState.cardMods = nextMods;
  syncState.deleted = nextDel;
  if (metaMerge.ts) syncState.metaUpdatedAt = metaMerge.ts;
  if (!forcePull && bucketsToPush.size > 0) {
    bucketsToPush.forEach(bi => markBucketDirty(bi));
  }
  if (!forcePull && remoteMetaDoc && (syncState.metaUpdatedAt > (Number(remoteMetaDoc.updatedAt) || 0) || JSON.stringify(metaMerge.meta) !== JSON.stringify(remoteMetaDoc.meta))) {
    syncState.metaDirty = true;
  }
  syncState.lastSyncAt = Date.now();
  syncState.hasDoneInitialSync = true;
  saveSyncState();

  if (!forcePull && (syncState.dirtyBuckets.length > 0 || syncState.metaDirty)) {
    await flushDirty();
  } else {
    setSyncStatus(`Tersinkron · ${mergedArr.length} kata · ${fmtTime(syncState.lastSyncAt)}`, 'ok');
  }

  if (vocabChangedLocally || metaMerge.changed) {
    const localHadProgress = localArr.some(hasCardProgress);
    const msg = (!localHadProgress && mergedArr.some(hasCardProgress))
      ? 'Data belajar dari Cloud berhasil ditarik & diperbarui.'
      : 'Perubahan terbaru dari perangkat lain sudah digabung.';
    const refreshed = refreshHostApp(msg);
    if (!refreshed) {
      showReloadBanner(msg, !localHadProgress && mergedArr.some(hasCardProgress) && !suppressLocalReloadPrompt);
    }
  }
}

// ---------- Real-time Listeners ----------
function stopRealtimeListeners() {
  if (unsubBuckets) { unsubBuckets(); unsubBuckets = null; }
  if (unsubMeta) { unsubMeta(); unsubMeta = null; }
}

function startRealtimeListeners() {
  stopRealtimeListeners();
  if (!currentUser || !fbDb) return;
  const uid = currentUser.uid;

  unsubBuckets = fbFsMod.onSnapshot(bucketColRef(uid), (snapshot) => {
    if (snapshot.metadata.hasPendingWrites) return;
    let changed = false;
    const localArr = readLocalVocab() || [];
    const localMap = buildKeyedMap(localArr);
    const nextMods = Object.assign({}, syncState.cardMods);
    const nextDel = Object.assign({}, syncState.deleted);

    snapshot.docChanges().forEach(ch => {
      if (ch.type === 'removed') return;
      const data = ch.doc.data() || {};
      if (data.deviceId === syncState.deviceId) return; // Abaikan pantulan diri sendiri

      for (const delEntry of (data.deleted || [])) {
        if (!delEntry || !delEntry.k) continue;
        const dTs = Number(delEntry.m) || 0;
        if (dTs > (Number(nextDel[delEntry.k]) || 0) && dTs > (Number(nextMods[delEntry.k]) || 0)) {
          nextDel[delEntry.k] = dTs;
          if (localMap.has(delEntry.k)) {
            localMap.delete(delEntry.k);
            delete nextMods[delEntry.k];
            changed = true;
          }
        }
      }

      for (const entry of (data.items || [])) {
        if (!entry || !entry.k || !entry.d) continue;
        const k = entry.k;
        const rMod = Number(entry.m) || 0;
        if ((Number(nextDel[k]) || 0) > rMod) continue;
        const lItem = localMap.get(k);
        const lMod = Number(nextMods[k]) || 0;
        const res = mergeCard(lItem, lMod, entry.d, rMod);
        if (!lItem || (res.tookRemote && JSON.stringify(lItem) !== JSON.stringify(entry.d))) {
          localMap.set(k, res.item);
          nextMods[k] = res.mod;
          changed = true;
        }
      }
    });

    if (changed) {
      writeMergedLocal([...localMap.values()], null);
      syncState.cardMods = nextMods;
      syncState.deleted = nextDel;
      syncState.lastSyncAt = Date.now();
      saveSyncState();
      setSyncStatus(`Update real-time diterima · ${fmtTime(syncState.lastSyncAt)}`, 'ok');
      if (!refreshHostApp('Kartu terbaru masuk dari perangkat lain.')) {
        showReloadBanner('Kartu terbaru masuk dari perangkat lain.');
      }
    }
  }, err => {
    console.warn('[FirebaseSync] Listener bucket error:', err);
    setSyncStatus('Listener error: ' + friendlyError(err), 'err');
  });

  unsubMeta = fbFsMod.onSnapshot(metaDocRef(uid), (docSnap) => {
    if (!docSnap.exists() || docSnap.metadata.hasPendingWrites) return;
    const data = docSnap.data() || {};
    if (data.deviceId === syncState.deviceId || !data.meta) return;
    const merged = mergeMeta(readLocalMeta(), syncState.metaUpdatedAt, data.meta, data.updatedAt);
    if (merged.changed) {
      writeMergedLocal(null, merged.meta);
      syncState.metaUpdatedAt = merged.ts;
      syncState.lastSyncAt = Date.now();
      saveSyncState();
      setSyncStatus(`Progres harian diperbarui · ${fmtTime(syncState.lastSyncAt)}`, 'ok');
      if (!refreshHostApp('Progres & heatmap terbaru masuk dari perangkat lain.')) {
        showReloadBanner('Progres & heatmap terbaru masuk dari perangkat lain.');
      }
    }
  }, err => {
    console.warn('[FirebaseSync] Listener meta error:', err);
    setSyncStatus('Listener meta error: ' + friendlyError(err), 'err');
  });
}

// ---------- UI Injection (Native mengikuti tema HanziCraft) ----------
function setSyncStatus(text, kind) {
  const pill = document.getElementById('fbSyncPill');
  const pillTxt = document.getElementById('fbSyncPillTxt');
  const msg = document.getElementById('fbSyncMsg');
  if (pill && pillTxt) {
    pill.classList.toggle('live', kind === 'ok');
    pillTxt.textContent = kind === 'ok' ? 'Cloud Aktif' : (kind === 'loading' ? 'Menyinkron...' : (kind === 'err' ? 'Error' : (kind === 'warn' ? 'Perlu Cek' : 'Lokal')));
  }
  if (msg) {
    msg.textContent = text;
    msg.className = 'status-msg' + (kind === 'err' ? ' err' : '');
    if (kind === 'warn') msg.style.color = 'var(--warn)';
    else if (kind === 'loading') msg.style.color = 'var(--accent-text)';
    else msg.style.color = '';
  }
  const lastSyncEl = document.getElementById('fbLastSyncLabel');
  if (lastSyncEl && kind === 'ok') {
    const localCnt = (readLocalVocab() || []).length;
    const activeCfg = loadFirebaseConfig();
    const projTxt = activeCfg ? activeCfg.projectId : '—';
    lastSyncEl.textContent = `Sinkron: ${fmtTime(syncState.lastSyncAt)} · ${localCnt} kartu lokal · ${projTxt} · ${syncState.deviceId}`;
  }
}

function showReloadBanner(text, suggestAuto = false) {
  let banner = document.getElementById('hcCloudBanner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'hcCloudBanner';
    banner.style.cssText = [
      'position:fixed', 'left:50%', 'transform:translateX(-50%)',
      'bottom:calc(var(--nav-h, 62px) + 14px + env(safe-area-inset-bottom, 0px))',
      'z-index:950', 'display:flex', 'align-items:center', 'gap:8px', 'flex-wrap:wrap',
      'max-width:94vw', 'padding:9px 13px', 'border-radius:14px',
      'background:var(--surface)', 'border:1px solid var(--accent)',
      'box-shadow:var(--shadow-card)', 'font-size:12.5px', 'color:var(--ink)'
    ].join(';');
    document.body.appendChild(banner);
  }
  banner.innerHTML = `
    <span style="font-weight:600;">${escHtml(text)}</span>
    <button type="button" class="btn btn-xs btn-primary" id="btnHcCloudReload">Muat Ulang</button>
    <button type="button" class="btn btn-xs btn-ghost" id="btnHcCloudDismiss">Nanti</button>
  `;
  banner.style.display = 'flex';
  const btnReload = document.getElementById('btnHcCloudReload');
  const btnDismiss = document.getElementById('btnHcCloudDismiss');
  if (btnReload) btnReload.onclick = () => window.location.reload();
  if (btnDismiss) btnDismiss.onclick = () => { banner.style.display = 'none'; };
  if (suggestAuto) {
    setTimeout(() => {
      if (banner && banner.style.display === 'flex') window.location.reload();
    }, 1800);
  }
}

function updateAuthUI() {
  const cfg = loadFirebaseConfig();
  const cfgDone = hasValidConfig(cfg);
  const authWrap = document.getElementById('fbAuthWrap');
  const signedInWrap = document.getElementById('fbSignedInWrap');
  const cfgDetails = document.getElementById('fbCfgDetails');
  const emailLabel = document.getElementById('fbUserEmail');
  const lastSyncEl = document.getElementById('fbLastSyncLabel');

  if (cfgDetails && cfgDone && !cfgDetails.dataset.userToggled) {
    cfgDetails.open = false;
  }
  if (authWrap) authWrap.style.display = (cfgDone && !currentUser) ? 'block' : 'none';
  if (signedInWrap) signedInWrap.style.display = (cfgDone && !!currentUser) ? 'block' : 'none';
  if (emailLabel && currentUser) {
    emailLabel.textContent = currentUser.email || currentUser.displayName || 'Akun Cloud';
  }
  if (lastSyncEl) {
    const localCnt = (readLocalVocab() || []).length;
    const activeCfg = loadFirebaseConfig();
    const projTxt = activeCfg ? activeCfg.projectId : '—';
    lastSyncEl.textContent = `Sinkron: ${fmtTime(syncState.lastSyncAt)} · ${localCnt} kartu lokal · ${projTxt} · ${syncState.deviceId}`;
  }
}

function injectCloudSyncCard() {
  if (document.getElementById('cloudSyncBox')) return;
  const tabData = document.getElementById('tab-data');
  if (!tabData) return;
  const anchor = document.getElementById('aiSettingsBox');

  const box = document.createElement('div');
  box.className = 'surface-box';
  box.id = 'cloudSyncBox';
  const cfg = loadFirebaseConfig();
  const isFromDefault = hasValidConfig(DEFAULT_FIREBASE_CONFIG) && !origGetItem(SYNC_CFG_KEY);

  box.innerHTML = `
    <div class="add-head-row" style="margin-bottom:6px;">
      <div>
        <h3 class="box-title" style="margin-bottom:2px;">
          <svg class="i i-sm" viewBox="0 0 24 24"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>
          Sinkronisasi Cloud — Firebase Firestore
        </h3>
        <p class="box-sub" style="margin-bottom:0;">
          Sinkron otomatis real-time antar HP &amp; laptop menggunakan 20 bucket terpecah (aman di bawah batas 1 MiB/dokumen Firestore). API key Gemini tetap lokal di perangkat ini.
        </p>
      </div>
      <span class="ai-status-pill" id="fbSyncPill"><i></i><span id="fbSyncPillTxt">Lokal</span></span>
    </div>

    <details id="fbCfgDetails" ${hasValidConfig(cfg) ? '' : 'open'} style="margin-top:10px;">
      <summary style="cursor:pointer; font-size:12px; font-weight:700; color:var(--accent-text); margin-bottom:8px;">
        1. Konfigurasi Proyek Firebase ${hasValidConfig(cfg) ? '(' + escHtml(cfg.projectId) + ' aktif · klik untuk ubah)' : '(Wajib diisi sekali)'}
      </summary>
      <div class="field" style="margin-bottom:6px;">
        <label for="fbCfgInput">Tempel firebaseConfig (JSON atau potongan kode JS dari Firebase Console)</label>
        <textarea id="fbCfgInput" rows="5" style="width:100%; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11.5px;" placeholder='{\n  "apiKey": "AIza...",\n  "authDomain": "nama-proyek.firebaseapp.com",\n  "projectId": "nama-proyek",\n  "storageBucket": "nama-proyek.firebasestorage.app",\n  "messagingSenderId": "123456789",\n  "appId": "1:123456789:web:abcdef"\n}'></textarea>
      </div>
      <div style="display:flex; gap:6px; flex-wrap:wrap;">
        <button type="button" class="btn btn-sm btn-primary" id="btnFbSaveCfg">Simpan Konfigurasi</button>
        <button type="button" class="btn btn-sm btn-danger" id="btnFbClearCfg" ${isFromDefault ? 'disabled title="Konfigurasi ditanam di firebase-sync.js"' : ''}>Hapus Konfigurasi</button>
      </div>
    </details>

    <div id="fbAuthWrap" style="display:none; margin-top:12px; padding-top:12px; border-top:1px solid var(--border);">
      <div style="font-size:12px; font-weight:700; color:var(--ink-2); margin-bottom:8px;">2. Masuk / Daftar Akun Sinkron</div>
      <div class="row-grid" style="margin-bottom:8px;">
        <input type="email" id="fbEmail" placeholder="Email akun cloud" autocomplete="email" />
        <input type="password" id="fbPassword" placeholder="Sandi (min. 6 karakter)" autocomplete="current-password" />
      </div>
      <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
        <button type="button" class="btn btn-sm btn-primary" id="btnFbSignIn">Masuk</button>
        <button type="button" class="btn btn-sm" id="btnFbSignUp">Daftar Baru</button>
        <button type="button" class="btn btn-sm" id="btnFbGoogle">Masuk dengan Google</button>
      </div>
      <div class="field-hint">Pakai akun yang sama di semua perangkat. Email/Sandi paling stabil di aplikasi APK/PWA Android.</div>
    </div>

    <div id="fbSignedInWrap" style="display:none; margin-top:12px; padding-top:12px; border-top:1px solid var(--border);">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
        <div>
          <div style="font-size:13px; font-weight:700; color:var(--ink);" id="fbUserEmail">—</div>
          <div style="font-size:11.5px; color:var(--muted);" id="fbLastSyncLabel">Sinkron terakhir: —</div>
        </div>
        <button type="button" class="btn btn-xs btn-danger" id="btnFbSignOut">Keluar</button>
      </div>
      <div class="pref-row" style="padding-top:4px; margin-bottom:8px;">
        <div class="pref-label">Auto-Sync Saat Belajar<small>Kirim otomatis ~1,2 detik setelah review/edit</small></div>
        <label class="switch"><input type="checkbox" id="chkFbAutoSync" ${syncState.autoSync ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div style="display:flex; gap:6px; flex-wrap:wrap;">
        <button type="button" class="btn btn-sm btn-primary" id="btnFbSyncNow">Sinkron Sekarang (Gabung)</button>
        <button type="button" class="btn btn-sm" id="btnFbPushAll">Kirim Semua ke Cloud</button>
        <button type="button" class="btn btn-sm" id="btnFbPullForce">Tarik Ulang dari Cloud</button>
      </div>
    </div>

    <div id="fbSyncMsg" class="status-msg" style="margin-top:9px;"></div>
  `;

  if (anchor && anchor.nextSibling) {
    tabData.insertBefore(box, anchor.nextSibling);
  } else {
    tabData.prepend(box);
  }

  // Isi pratinjau config tersimpan (bila ada)
  if (cfg) {
    const inp = document.getElementById('fbCfgInput');
    if (inp) inp.value = JSON.stringify(cfg, null, 2);
  }

  const details = document.getElementById('fbCfgDetails');
  if (details) details.addEventListener('toggle', () => { details.dataset.userToggled = '1'; });

  document.getElementById('btnFbSaveCfg').onclick = async () => {
    try {
      const parsed = parseFirebaseConfigInput(document.getElementById('fbCfgInput').value);
      if (hasValidConfig(DEFAULT_FIREBASE_CONFIG) && parsed.projectId !== DEFAULT_FIREBASE_CONFIG.projectId) {
        parsed._manualOverride = true;
      }
      origSetItem(SYNC_CFG_KEY, JSON.stringify(parsed));
      stopRealtimeListeners();
      resetSyncStateForProjectSwitch();
      setSyncStatus('Konfigurasi tersimpan · memuat Firebase...', 'loading');
      updateAuthUI();
      await initFirebase();
      setSyncStatus('Konfigurasi aktif · silakan Masuk atau Daftar akun cloud.', 'ok');
    } catch (e) {
      setSyncStatus(e.message, 'err');
    }
  };

  document.getElementById('btnFbClearCfg').onclick = () => {
    if (!confirm('Hapus konfigurasi Firebase dari perangkat ini? Data lokal Anda tetap aman.')) return;
    stopRealtimeListeners();
    localStorage.removeItem(SYNC_CFG_KEY);
    document.getElementById('fbCfgInput').value = '';
    currentUser = null;
    updateAuthUI();
    setSyncStatus('Konfigurasi dihapus · aplikasi kembali ke mode lokal.', '');
  };

  document.getElementById('btnFbSignIn').onclick = async () => {
    const email = document.getElementById('fbEmail').value.trim();
    const pass = document.getElementById('fbPassword').value;
    if (!email || !pass) { setSyncStatus('Isi email dan sandi terlebih dahulu.', 'err'); return; }
    try {
      setSyncStatus('Sedang masuk...', 'loading');
      await initFirebase();
      await fbAuthMod.signInWithEmailAndPassword(fbAuth, email, pass);
    } catch (e) {
      setSyncStatus(friendlyError(e), 'err');
    }
  };

  document.getElementById('btnFbSignUp').onclick = async () => {
    const email = document.getElementById('fbEmail').value.trim();
    const pass = document.getElementById('fbPassword').value;
    if (!email || pass.length < 6) { setSyncStatus('Gunakan email valid & sandi minimal 6 karakter.', 'err'); return; }
    try {
      setSyncStatus('Mendaftarkan akun cloud...', 'loading');
      await initFirebase();
      await fbAuthMod.createUserWithEmailAndPassword(fbAuth, email, pass);
    } catch (e) {
      setSyncStatus(friendlyError(e), 'err');
    }
  };

  document.getElementById('btnFbGoogle').onclick = async () => {
    try {
      setSyncStatus('Membuka login Google...', 'loading');
      await initFirebase();
      const provider = new fbAuthMod.GoogleAuthProvider();
      try {
        await fbAuthMod.signInWithPopup(fbAuth, provider);
      } catch (popErr) {
        if (popErr && (popErr.code === 'auth/popup-blocked' || popErr.code === 'auth/operation-not-supported-in-this-environment')) {
          await fbAuthMod.signInWithRedirect(fbAuth, provider);
        } else {
          throw popErr;
        }
      }
    } catch (e) {
      setSyncStatus(friendlyError(e), 'err');
    }
  };

  document.getElementById('btnFbSignOut').onclick = async () => {
    if (!fbAuth || !fbAuthMod) return;
    stopRealtimeListeners();
    await fbAuthMod.signOut(fbAuth);
    setSyncStatus('Berhasil keluar · data lokal tetap utuh.', '');
  };

  document.getElementById('chkFbAutoSync').onchange = (e) => {
    syncState.autoSync = !!e.target.checked;
    saveSyncState();
    setSyncStatus(syncState.autoSync ? 'Auto-sync aktif' : 'Auto-sync dijeda (manual saja)', '');
    if (syncState.autoSync) schedulePush();
  };

  document.getElementById('btnFbSyncNow').onclick = async () => {
    try {
      await performFullMerge(false);
    } catch (e) {
      setSyncStatus('Gagal sinkron: ' + friendlyError(e), 'err');
    }
  };

  document.getElementById('btnFbPushAll').onclick = async () => {
    if (!confirm('Timpa seluruh 20 bucket di Cloud dengan data lokal perangkat ini?')) return;
    try {
      await pushAllToCloud();
    } catch (e) {
      setSyncStatus('Gagal upload penuh: ' + friendlyError(e), 'err');
    }
  };

  document.getElementById('btnFbPullForce').onclick = async () => {
    if (!confirm('Tarik ulang seluruh data dari Cloud (menimpa perubahan lokal yang belum terkirim)?')) return;
    try {
      await performFullMerge(true);
    } catch (e) {
      setSyncStatus('Gagal tarik ulang: ' + friendlyError(e), 'err');
    }
  };

  updateAuthUI();
}

async function initFirebase() {
  const cfg = loadFirebaseConfig();
  if (!cfg) {
    setSyncStatus('Siap dikonfigurasi · tempel firebaseConfig di atas.', '');
    return;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    setSyncStatus('Mode Offline · perubahan akan dikirim saat online.', 'warn');
    return;
  }
  if (fbDb && fbApp && fbApp.options && fbApp.options.projectId === cfg.projectId) return;
  if (bootInProgress) return;
  bootInProgress = true;
  try {
    await ensureFirebaseLoaded(cfg);
  } catch (e) {
    console.warn('[FirebaseSync] Gagal memuat SDK Firebase:', e);
    setSyncStatus('Tidak bisa memuat Firebase SDK (cek koneksi internet / blokir CDN).', 'err');
  } finally {
    bootInProgress = false;
  }
}

function boot() {
  snapshotLocalState();
  injectCloudSyncCard();
  window.addEventListener('online', () => {
    if (currentUser && fbDb) flushDirty().catch(() => {});
    else initFirebase();
  });
  window.addEventListener('offline', () => {
    if (loadFirebaseConfig()) setSyncStatus('Offline · progres tersimpan lokal.', 'warn');
  });
  document.addEventListener('visibilitychange', () => {
    if (!currentUser || !fbDb) return;
    if (document.visibilityState === 'hidden') {
      flushDirty().catch(() => {});
    } else if (document.visibilityState === 'visible' && navigator.onLine !== false) {
      const elapsed = Date.now() - (syncState.lastSyncAt || 0);
      flushDirty()
        .then(() => {
          if (elapsed > MIN_RESUME_SYNC_MS) return performFullMerge(false);
        })
        .catch(() => {});
    }
  });
  window.addEventListener('pagehide', () => {
    if (currentUser && fbDb) flushDirty().catch(() => {});
  });
  if (loadFirebaseConfig()) {
    initFirebase();
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
