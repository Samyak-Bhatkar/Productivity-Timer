/* Grand Dial — optional Firebase Auth (Google Sign-In) + Firestore cloud backup.
 * Local storage remains the primary offline-first store; cloud sync runs only when signed in.
 */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  doc,
  getDoc,
  getFirestore,
  onSnapshot,
  setDoc,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

const firebaseConfig = {
  apiKey: 'AIzaSyBQDwTnAs7OAMNL3PXmymr6QFGZLVcPasE',
  authDomain: 'grand-dial.firebaseapp.com',
  projectId: 'grand-dial',
  storageBucket: 'grand-dial.firebasestorage.app',
  messagingSenderId: '572396704880',
  appId: '1:572396704880:web:358ba3f847cc520cc810b5',
  measurementId: 'G-H8MQY2CJKE',
};

const MAX_DATA_JSON_BYTES = 900000;
const DEBOUNCE_MS = 1500;
const TIMER_DEBOUNCE_MS = 120;
const DEVICE_ID_KEY = 'grand_dial_device_id';

function getDeviceId() {
  try {
    let id = window.localStorage.getItem(DEVICE_ID_KEY);
    if (!id) {
      id = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      window.localStorage.setItem(DEVICE_ID_KEY, id);
    }
    return id.slice(0, 48);
  } catch (_) {
    return `dev_${Math.random().toString(36).slice(2, 10)}`;
  }
}
const DEVICE_ID = getDeviceId();

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const provider = new GoogleAuthProvider();
provider.setCustomParameters({ prompt: 'select_account' });

let currentUser = null;
let uploadTimer = null;
let timerUploadHandle = null;
let unsubTimerSync = null;
let syncing = false;
let lastSyncedAt = null;

function authBtn() {
  return document.getElementById('btn-auth');
}

function userLabel(user) {
  if (!user) return 'Sign in';
  const raw = (user.displayName || user.email || 'Account').trim();
  const first = raw.split(/\s+/)[0].split('@')[0];
  return first.length > 14 ? `${first.slice(0, 13)}…` : first;
}

function updateButton() {
  const btn = authBtn();
  if (!btn) return;
  if (!currentUser) {
    btn.textContent = 'Sign in';
    btn.title = 'Sign in with Google to back up your data';
    return;
  }
  btn.textContent = userLabel(currentUser);
  const who = currentUser.email || currentUser.displayName || 'Signed in';
  if (syncing) {
    btn.title = `${who} · Syncing… (click to sign out)`;
  } else if (lastSyncedAt) {
    const t = new Date(lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    btn.title = `${who} · Synced at ${t} (click to sign out)`;
  } else {
    btn.title = `${who} · Click to sign out`;
  }
}

function backupRef(uid) {
  return doc(db, 'users', uid, 'backups', 'state');
}

function timerSyncRef(uid) {
  return doc(db, 'users', uid, 'sync', 'timer');
}

async function uploadTimerState() {
  if (!currentUser || !window.GDAppCloud || !window.GDAppCloud.getTimerSyncDoc) return;
  const payload = window.GDAppCloud.getTimerSyncDoc(DEVICE_ID);
  if (!payload) return;
  try {
    await setDoc(timerSyncRef(currentUser.uid), payload);
  } catch (err) {
    window.GDAppCloud.setCloudWarning(`Cloud timer sync paused: ${err && err.message ? err.message : 'offline or denied'}`);
  }
}

function scheduleTimerUpload() {
  if (!currentUser) return;
  if (timerUploadHandle) clearTimeout(timerUploadHandle);
  timerUploadHandle = setTimeout(() => {
    timerUploadHandle = null;
    uploadTimerState();
  }, TIMER_DEBOUNCE_MS);
}

function stopTimerListener() {
  if (unsubTimerSync) {
    try { unsubTimerSync(); } catch (_) {}
    unsubTimerSync = null;
  }
  if (timerUploadHandle) {
    clearTimeout(timerUploadHandle);
    timerUploadHandle = null;
  }
}

function startTimerListener(uid) {
  stopTimerListener();
  unsubTimerSync = onSnapshot(
    timerSyncRef(uid),
    (snap) => {
      if (!snap.exists() || !window.GDAppCloud || !window.GDAppCloud.applyRemoteTimer) return;
      const data = snap.data();
      if (!data || data.updatedBy === DEVICE_ID) return;
      window.GDAppCloud.applyRemoteTimer(data);
    },
    (err) => {
      if (window.GDAppCloud) {
        window.GDAppCloud.setCloudWarning(`Cloud timer sync paused: ${err && err.message ? err.message : 'offline or denied'}`);
      }
    }
  );
}

async function uploadState() {
  if (!currentUser || !window.GDAppCloud) return;
  const snap = window.GDAppCloud.getSnapshot();
  if (!snap || typeof snap.dataJson !== 'string') return;
  if (snap.dataJson.length > MAX_DATA_JSON_BYTES) {
    window.GDAppCloud.setCloudWarning('Cloud backup skipped: data exceeds 900 KB limit. Export JSON for a full backup.');
    return;
  }
  syncing = true;
  updateButton();
  try {
    await setDoc(backupRef(currentUser.uid), {
      schemaVersion: Math.trunc(Number(snap.schemaVersion) || 1),
      updatedAt: Number(snap.updatedAt) || Date.now(),
      dataJson: snap.dataJson,
      sessionCount: Math.max(0, Math.trunc(Number(snap.sessionCount) || 0)),
      projectCount: Math.max(0, Math.trunc(Number(snap.projectCount) || 0)),
      updatedBy: 'web',
    });
    lastSyncedAt = Date.now();
    window.GDAppCloud.setCloudWarning(null);
  } catch (err) {
    window.GDAppCloud.setCloudWarning(`Cloud sync paused: ${err && err.message ? err.message : 'offline or denied'}`);
  } finally {
    syncing = false;
    updateButton();
  }
}

function scheduleUpload() {
  if (!currentUser) return;
  if (uploadTimer) clearTimeout(uploadTimer);
  uploadTimer = setTimeout(() => {
    uploadTimer = null;
    uploadState();
  }, DEBOUNCE_MS);
}

async function pullAndMerge() {
  if (!currentUser || !window.GDAppCloud) return;
  syncing = true;
  updateButton();
  try {
    const snap = await getDoc(backupRef(currentUser.uid));
    if (!snap.exists()) {
      await uploadState();
      return;
    }
    const data = snap.data();
    if (!data || typeof data.dataJson !== 'string') {
      await uploadState();
      return;
    }
    const res = window.GDAppCloud.mergeCloudPayload(data.dataJson);
    lastSyncedAt = Date.now();
    window.GDAppCloud.setCloudWarning(null);
    if (res && res.needsUpload) {
      await uploadState();
    }
  } catch (err) {
    window.GDAppCloud.setCloudWarning(`Cloud restore failed: ${err && err.message ? err.message : 'offline or denied'}`);
  } finally {
    syncing = false;
    updateButton();
  }
}

window.__GD_ON_PERSIST__ = (state, opts) => {
  scheduleUpload();
  if (!opts || opts.syncTimer !== false) {
    scheduleTimerUpload();
  }
};

const btn = authBtn();
if (btn) {
  btn.addEventListener('click', async () => {
    if (!currentUser) {
      try {
        await signInWithPopup(auth, provider);
      } catch (err) {
        if (err && (err.code === 'auth/popup-closed-by-user' || err.code === 'auth/cancelled-popup-request')) {
          return;
        }
        if (window.GDAppCloud) {
          window.GDAppCloud.setCloudWarning(`Sign in failed: ${err && err.message ? err.message : 'check Firebase Auth settings'}`);
        }
      }
      return;
    }
    const ok = window.confirm(`Sign out of ${currentUser.email || 'your account'}? Your data stays saved locally and in the cloud.`);
    if (!ok) return;
    if (uploadTimer) {
      clearTimeout(uploadTimer);
      uploadTimer = null;
    }
    stopTimerListener();
    await signOut(auth).catch(() => {});
  });
}

onAuthStateChanged(auth, (user) => {
  currentUser = user || null;
  if (!currentUser) {
    lastSyncedAt = null;
    if (uploadTimer) {
      clearTimeout(uploadTimer);
      uploadTimer = null;
    }
    stopTimerListener();
    updateButton();
    return;
  }
  updateButton();
  pullAndMerge();
  startTimerListener(currentUser.uid);
});

window.addEventListener('online', () => {
  if (currentUser) pullAndMerge();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && currentUser) pullAndMerge();
});

updateButton();
