// firebase-sync.js — Modul sinkronisasi Firebase Firestore untuk HanziCraft (travelersteivat-ops.github.io/Trv/)
// Proyek Firebase: HanziFlashcard (hanziflashcard-6c3a3)
// Arsitektur: 20 bucket (vocab_chunks/bucket_0 .. bucket_19) + dokumen meta di users/{userId}

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore,
  doc,
  setDoc,
  collection,
  getDocs,
  onSnapshot,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyBDkED9VbF-kp0_wdEDURO8KztGQgcCUeo",
  authDomain: "hanziflashcard-6c3a3.firebaseapp.com",
  projectId: "hanziflashcard-6c3a3",
  storageBucket: "hanziflashcard-6c3a3.firebasestorage.app",
  messagingSenderId: "1451327541",
  appId: "1:1451327541:web:29d72c7a3e46e92e7a717c",
  measurementId: "G-SQ5EL9LJ39"
};

const BUCKET_COUNT = 20;
const DEVICE_ID = (() => {
  try {
    const k = "hanzicraft_device_id";
    let id = localStorage.getItem(k);
    if (!id) {
      id = `dev_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(k, id);
    }
    return id;
  } catch {
    return "dev_unknown";
  }
})();

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

let currentUser = null;
let unsubscribeMeta = null;
let syncQueue = Promise.resolve();
let lastAppliedClientTime = 0;
let suppressNextSnapshot = false;

function hashString(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

function getRawKey(item) {
  if (!item || typeof item !== "object") return "";
  return String(item.id ?? item.hanzi ?? item.word ?? item.front ?? "").trim();
}

function toSafeFieldKey(item) {
  const raw = getRawKey(item);
  if (!raw) return "";
  // Hindari karakter bermasalah di field Firestore (., /, *, [, ], ~)
  const clean = raw.replace(/[./*[\]~]/g, "_");
  return `${clean.slice(0, 60)}__${hashString(raw).toString(36)}`;
}

async function uploadVocab(vocabList) {
  if (!currentUser) {
    console.warn("[HanziCraft Sync] Belum login, unggahan ditunda.");
    return { ok: false, reason: "not_authenticated" };
  }
  if (!Array.isArray(vocabList)) {
    return { ok: false, reason: "invalid_list" };
  }

  const runUpload = async () => {
    const uid = currentUser.uid;
    const buckets = Array.from({ length: BUCKET_COUNT }, () => ({}));

    for (const item of vocabList) {
      const safeKey = toSafeFieldKey(item);
      if (!safeKey) continue;
      const idx = hashString(safeKey) % BUCKET_COUNT;
      buckets[idx][safeKey] = item;
    }

    const clientTime = Date.now();
    const writes = [];

    for (let i = 0; i < BUCKET_COUNT; i++) {
      const ref = doc(db, "users", uid, "vocab_chunks", `bucket_${i}`);
      writes.push(
        setDoc(ref, {
          index: i,
          items: buckets[i],
          updatedAt: serverTimestamp(),
          updatedBy: DEVICE_ID
        })
      );
    }

    await Promise.all(writes);

    suppressNextSnapshot = true;
    lastAppliedClientTime = clientTime;

    const metaRef = doc(db, "users", uid, "meta", "sync");
    await setDoc(
      metaRef,
      {
        totalItems: vocabList.length,
        bucketCount: BUCKET_COUNT,
        updatedAt: serverTimestamp(),
        clientTime,
        updatedBy: DEVICE_ID
      },
      { merge: true }
    );

    console.log(`[HanziCraft Sync] Berhasil mengunggah ${vocabList.length} kosakata.`);
    return { ok: true, count: vocabList.length, clientTime };
  };

  syncQueue = syncQueue.then(runUpload, runUpload);
  return syncQueue;
}

async function downloadVocab() {
  if (!currentUser) return null;
  const uid = currentUser.uid;
  const colRef = collection(db, "users", uid, "vocab_chunks");
  const snapshot = await getDocs(colRef);

  const mapByKey = new Map();
  snapshot.forEach((docSnap) => {
    const data = docSnap.data();
    const items = data?.items;
    if (!items || typeof items !== "object") return;

    for (const [k, item] of Object.entries(items)) {
      if (!item) continue;
      const dedupeKey = getRawKey(item) || k;
      if (!mapByKey.has(dedupeKey)) {
        mapByKey.set(dedupeKey, item);
      }
    }
  });

  const merged = Array.from(mapByKey.values());
  console.log(`[HanziCraft Sync] Berhasil mengunduh ${merged.length} kosakata.`);
  return merged;
}

function startRealtimeSync(onRemoteData) {
  stopRealtimeSync();
  if (!currentUser) return;

  const metaRef = doc(db, "users", currentUser.uid, "meta", "sync");
  unsubscribeMeta = onSnapshot(
    metaRef,
    async (snap) => {
      if (!snap.exists()) return;
      const meta = snap.data() || {};

      if (suppressNextSnapshot && meta.updatedBy === DEVICE_ID) {
        suppressNextSnapshot = false;
        return;
      }

      const remoteTime = Number(meta.clientTime || 0);
      if (remoteTime && remoteTime <= lastAppliedClientTime && meta.updatedBy === DEVICE_ID) {
        return;
      }

      const remoteList = await downloadVocab();
      if (!remoteList || typeof onRemoteData !== "function") return;

      lastAppliedClientTime = Math.max(lastAppliedClientTime, remoteTime || Date.now());
      onRemoteData(remoteList, meta);
    },
    (err) => {
      console.error("[HanziCraft Sync] Gagal memantau real-time:", err);
    }
  );
}

function stopRealtimeSync() {
  if (typeof unsubscribeMeta === "function") {
    unsubscribeMeta();
    unsubscribeMeta = null;
  }
}

window.HanziCraftSync = {
  app,
  auth,
  db,
  deviceId: DEVICE_ID,
  get currentUser() {
    return currentUser;
  },
  async login(email, password) {
    const cred = await signInWithEmailAndPassword(auth, email, password);
    return cred.user;
  },
  async register(email, password) {
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    return cred.user;
  },
  async logout() {
    stopRealtimeSync();
    await signOut(auth);
  },
  uploadVocab,
  downloadVocab,
  startRealtimeSync,
  stopRealtimeSync,
  onAuthChange(callback) {
    return onAuthStateChanged(auth, (user) => {
      currentUser = user;
      if (typeof callback === "function") callback(user);
    });
  }
};

onAuthStateChanged(auth, (user) => {
  currentUser = user;
  if (user) {
    console.log(`[HanziCraft Sync] Login aktif: ${user.email} (${user.uid})`);
  } else {
    stopRealtimeSync();
    console.log("[HanziCraft Sync] Belum login.");
  }
});
