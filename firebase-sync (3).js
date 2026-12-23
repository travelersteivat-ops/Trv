// firebase-sync.js — Modul sinkronisasi Firebase Firestore untuk HanziCraft (travelersteivat-ops.github.io/Trv/)
// Proyek Firebase: HanziFlashcard (hanziflashcard-6c3a3)
// Arsitektur: 20 bucket (vocab_chunks/bucket_0 .. bucket_19) + dokumen meta di users/{userId}
// Autentikasi: Email/Password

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
  getDoc,
  collection,
  getDocs,
  onSnapshot,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

// Konfigurasi proyek Firebase: HanziFlashcard (hanziflashcard-6c3a3)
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
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

let currentUser = null;
let unsubscribeMeta = null;
let isApplyingRemote = false;

// Hash sederhana untuk membagi kosakata ke 20 bucket agar tetap di bawah batas 1 MiB/dokumen
function getBucketIndex(key) {
  const str = String(key || "");
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash) % BUCKET_COUNT;
}

function normalizeVocabKey(item) {
  if (!item) return "";
  return String(item.id || item.hanzi || item.word || item.front || JSON.stringify(item)).trim();
}

// Simpan / unggah seluruh daftar kosakata ke Firestore (20 bucket)
async function uploadVocab(vocabList) {
  if (!currentUser) {
    console.warn("[HanziCraft Sync] Belum login, unggahan ditunda.");
    return false;
  }
  if (!Array.isArray(vocabList)) return false;

  const buckets = Array.from({ length: BUCKET_COUNT }, () => ({}));
  for (const item of vocabList) {
    const key = normalizeVocabKey(item);
    if (!key) continue;
    const idx = getBucketIndex(key);
    buckets[idx][key] = item;
  }

  const uid = currentUser.uid;
  const writes = [];

  for (let i = 0; i < BUCKET_COUNT; i++) {
    const ref = doc(db, "users", uid, "vocab_chunks", `bucket_${i}`);
    writes.push(
      setDoc(ref, {
        index: i,
        items: buckets[i],
        updatedAt: serverTimestamp()
      })
    );
  }

  await Promise.all(writes);

  const metaRef = doc(db, "users", uid, "meta", "sync");
  await setDoc(metaRef, {
    totalItems: vocabList.length,
    bucketCount: BUCKET_COUNT,
    updatedAt: serverTimestamp(),
    clientTime: Date.now()
  }, { merge: true });

  console.log(`[HanziCraft Sync] Berhasil mengunggah ${vocabList.length} kosakata ke Firestore.`);
  return true;
}

// Unduh seluruh kosakata dari 20 bucket di Firestore
async function downloadVocab() {
  if (!currentUser) return null;
  const uid = currentUser.uid;
  const colRef = collection(db, "users", uid, "vocab_chunks");
  const snapshot = await getDocs(colRef);

  const merged = [];
  snapshot.forEach((docSnap) => {
    const data = docSnap.data();
    if (data && data.items && typeof data.items === "object") {
      Object.values(data.items).forEach((item) => {
        if (item) merged.push(item);
      });
    }
  });

  console.log(`[HanziCraft Sync] Berhasil mengunduh ${merged.length} kosakata dari Firestore.`);
  return merged;
}

// Pasang pendengar real-time pada dokumen meta agar HP & tablet otomatis sinkron
function startRealtimeSync(onRemoteData) {
  stopRealtimeSync();
  if (!currentUser) return;

  const metaRef = doc(db, "users", currentUser.uid, "meta", "sync");
  unsubscribeMeta = onSnapshot(metaRef, async (snap) => {
    if (!snap.exists() || isApplyingRemote) return;
    const remoteList = await downloadVocab();
    if (remoteList && typeof onRemoteData === "function") {
      isApplyingRemote = true;
      try {
        onRemoteData(remoteList, snap.data());
      } finally {
        isApplyingRemote = false;
      }
    }
  }, (err) => {
    console.error("[HanziCraft Sync] Gagal memantau perubahan real-time:", err);
  });
}

function stopRealtimeSync() {
  if (typeof unsubscribeMeta === "function") {
    unsubscribeMeta();
    unsubscribeMeta = null;
  }
}

// Antarmuka global agar mudah dipanggil dari file HTML utama HanziCraft
window.HanziCraftSync = {
  app,
  auth,
  db,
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

// Inisialisasi status login otomatis
onAuthStateChanged(auth, (user) => {
  currentUser = user;
  if (user) {
    console.log(`[HanziCraft Sync] Login aktif sebagai ${user.email} (${user.uid})`);
  } else {
    stopRealtimeSync();
    console.log("[HanziCraft Sync] Belum ada akun yang login.");
  }
});
