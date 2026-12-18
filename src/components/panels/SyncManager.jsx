import React, { useEffect, useState } from "react";
import { create } from "zustand";
import { useSanctuaryStore, flattenOrder } from "../../store/sanctuaryStore";
import { persistGet, persistSet } from "../../utils/persistentStorage";
import { walnutifyParchmentSlides } from "../../utils/parchmentTextMigration";
import {
  serializeSongs,
  serializeLibrary,
  validateSetlist,
  validateLibrary,
  hasDamagedText,
  applySetlist,
  placeSongs,
  decideSetlist,
  planLibrary,
  applyLibraryPlan,
  hashOf,
  nameKey,
  buildSetlistFile,
  buildLibraryFile,
} from "../../utils/setlistSync";
import styles from "./SyncManager.module.css";

// One-time: recolour saved Golden Parchment songs from the old near-black default to walnut.
async function walnutifyParchmentOnce() {
  const KEY = "sanctuary-parchment-walnut-v1";
  try {
    if (await persistGet(KEY)) return;
    if (useSanctuaryStore.getState().serviceOrder.length === 0) return;
    useSanctuaryStore.setState((state) => ({
      serviceOrder: state.serviceOrder.map((item) =>
        item.kind === "song"
          ? { ...item, slides: walnutifyParchmentSlides(item.slides) }
          : item,
      ),
      songLibrary: state.songLibrary.map((song) => ({
        ...song,
        slides: walnutifyParchmentSlides(song.slides),
      })),
    }));
    await persistSet(KEY, true);
  } catch (_) {}
}

// One-time: songs saved before dim defaulted to 0 keep their old dim (e.g. 20%).
// Zero it once so every song starts undimmed; the Dim slider still works after.
async function resetLegacyDimOnce() {
  const KEY = "sanctuary-dim-reset-v1";
  try {
    if (await persistGet(KEY)) return;
    if (useSanctuaryStore.getState().serviceOrder.length === 0) return;
    const zeroDim = (slides) =>
      slides?.map((s) => (s.bgOverlayOpacity ? { ...s, bgOverlayOpacity: 0 } : s));
    useSanctuaryStore.setState((state) => ({
      serviceOrder: state.serviceOrder.map((item) =>
        item.kind === "song" ? { ...item, slides: zeroDim(item.slides) } : item,
      ),
      songLibrary: state.songLibrary.map((song) => ({
        ...song,
        slides: zeroDim(song.slides),
      })),
    }));
    await persistSet(KEY, true);
  } catch (_) {}
}

// ─── Cloud sync engine ────────────────────────────────────────────────────────
// Only the worship song list and the song library sync. Countdown, logo, PDFs, the pre-service
// rotation and every other item stay on each computer. The decisions live in
// src/utils/setlistSync.js (tested); network calls go through the main process (electron/gistApi.js).
// Nothing here ever deletes a library song, and a list is never replaced without a backup first.

const SYNC_KEY = "declare-setlist-sync";
const POLL_MS = 60 * 1000;
const EDIT_DELAY_MS = 4000;
const QUIET_MS = 10 * 1000; // never load a new list right after the user touched this one
const MIN_GAP_MS = 15 * 1000; // focus/online checks are rate limited

export const useSyncStore = create(() => ({
  status: "idle", // idle | syncing | offline | error | no-token | token | conflict | deferred
  message: "",
  lastSync: null,
  conflict: null, // { cloud, cloudMeta, localCount } while the two lists differ
  dialogOpen: false,
}));

const setStatus = (status, message = "", extra = {}) =>
  useSyncStore.setState({ status, message, ...extra });

async function loadSyncState() {
  const saved = (await persistGet(SYNC_KEY)) || {};
  return {
    deviceId: saved.deviceId || crypto.randomUUID(),
    etag: saved.etag || null,
    cloud: saved.cloud || null,
    base: saved.base || null,
    libBase: saved.libBase || {},
    libHash: saved.libHash || null,
  };
}
const saveSyncState = (st) => persistSet(SYNC_KEY, st);

// The look new songs get when the cloud copy has no theme (e.g. a custom image). This computer's own theme.
function themeFallback() {
  const state = useSanctuaryStore.getState();
  if (state.activeThemeProps) return state.activeThemeProps;
  const song = state.serviceOrder.find(
    (i) => i.kind === "song" && i.slides?.some((s) => s.type === "lyrics"),
  );
  const s = song?.slides?.find((sl) => sl.type === "lyrics");
  return s
    ? {
        bgImageUrl: s.bgImageUrl || null,
        bgGradient: s.bgGradient || null,
        bgColor: s.bgColor || "#050813",
        textColor: s.textColor || "#ffffff",
        bgOverlayOpacity: s.bgOverlayOpacity ?? 0,
        fontSize: s.fontSize || 100,
        fontId: s.fontId || "montserrat",
        smartMediaId: s.smartMediaId || null,
      }
    : {};
}

function localSnapshot() {
  const { serviceOrder, songLibrary } = useSanctuaryStore.getState();
  const songs = serializeSongs(serviceOrder);
  const library = serializeLibrary(songLibrary);
  return { songs, hash: hashOf(songs), count: songs.length, library, libHash: hashOf(library) };
}

// Changes made by startup loading and by sync itself are not the user editing the list.
let ignoreEdits = 0;
const quietly = (fn) => {
  ignoreEdits++;
  try {
    return fn();
  } finally {
    ignoreEdits--;
  }
};

let busy = false;
let again = false;
let started = false;
let lastEditAt = 0;
let lastCheckAt = 0;
let editTimer = null;
let quietTimer = null;

function fail(res) {
  const code = res.code;
  if (code === "no-token") setStatus("no-token", res.message);
  else if (code === "token") setStatus("token", res.message);
  else if (code === "offline" || code === "rate") setStatus("offline", res.message);
  else setStatus("error", res.message || "Sync problem");
}

// Replace the song items with the cloud list. A backup is saved first; if that fails nothing changes.
async function applyCloudList(cloudSetlist, st) {
  const api = window.sanctuary;
  if (hasDamagedText(cloudSetlist.songs)) throw new Error("The cloud list has damaged characters, so it was not loaded.");
  const state = useSanctuaryStore.getState();
  const localSongItems = state.serviceOrder.filter((i) => i.kind === "song");
  if (localSongItems.length) {
    const b = await api.setlistBackup({ kind: "songs", payload: localSongItems });
    if (!b.ok) throw new Error("Could not save a backup first, so your list was left unchanged.");
  }
  await api.setlistBackupServiceFile();
  const result = applySetlist(state.serviceOrder, state.songLibrary, cloudSetlist.songs, themeFallback());
  quietly(() => {
    useSanctuaryStore.setState({ serviceOrder: result.serviceOrder, songLibrary: result.songLibrary });
    const all = flattenOrder(result.serviceOrder);
    const active = useSanctuaryStore.getState().activeSlideId;
    if (!all.find((s) => s.id === active)) {
      useSanctuaryStore.setState({ activeSlideId: all[0]?.id || null });
    }
  });
  st.base = { rev: cloudSetlist.rev, hash: hashOf(serializeSongs(result.serviceOrder)) };
}

export async function runSync(reason = "poll") {
  const api = window.sanctuary;
  if (!api?.setlistFetch) return;
  if (busy) {
    again = true;
    return;
  }
  busy = true;
  lastCheckAt = Date.now();
  const prevStatus = useSyncStore.getState().status;
  if (prevStatus !== "conflict" && prevStatus !== "deferred") setStatus("syncing");
  try {
    const st = await loadSyncState();
    const snap = localSnapshot();
    const setlistChanged = !st.base || snap.hash !== st.base.hash;
    const libraryChanged = st.libHash !== snap.libHash;
    const pending = prevStatus === "conflict" || prevStatus === "deferred";
    const full = reason === "startup" || reason === "manual" || setlistChanged || libraryChanged || pending || !st.etag;

    const res = await api.setlistFetch({ etag: full ? null : st.etag });
    if (!res.ok) return fail(res);
    if (res.status === "notModified") {
      setStatus("idle", "", { lastSync: new Date() });
      return;
    }

    const cloudSetlist = res.status === "ok" ? res.setlist : null;
    if (cloudSetlist && !validateSetlist(cloudSetlist).ok) {
      return setStatus("error", "The cloud setlist looked damaged, so nothing was changed.");
    }
    st.etag = res.etag || null;
    const cloudMeta = cloudSetlist
      ? { rev: cloudSetlist.rev, hash: hashOf(cloudSetlist.songs), count: cloudSetlist.songs.length }
      : null;

    // 1) Library: add-only.
    let libraryFile = null;
    let libBaseAfterPush = null;
    const cloudLibrary = res.status === "ok" ? res.library : null;
    if (!cloudLibrary || validateLibrary(cloudLibrary).ok) {
      const plan = planLibrary({ local: snap.library, cloud: cloudLibrary?.songs || [], base: st.libBase });
      if (plan.replaceLocal.length) {
        const replaced = new Set(plan.replaceLocal.map((s) => nameKey(s.name)));
        const b = await api.setlistBackup({
          kind: "library",
          payload: snap.library.filter((s) => replaced.has(nameKey(s.name))),
        });
        if (!b.ok) throw new Error("Could not save a backup first, so your songs were left unchanged.");
      }
      if (plan.addToLocal.length || plan.replaceLocal.length) {
        quietly(() =>
          useSanctuaryStore.setState((state) => ({
            songLibrary: applyLibraryPlan(state.songLibrary, plan, themeFallback()),
          })),
        );
      }
      if (plan.pushNeeded) {
        libraryFile = buildLibraryFile(plan.merged);
        libBaseAfterPush = plan.newBase; // only remembered once the save succeeds
      } else {
        st.libBase = plan.newBase;
      }
    }

    // 2) Song list.
    const isLive = useSyncLive();
    let decision = decideSetlist({
      cloud: cloudMeta,
      local: { hash: snap.hash, count: snap.count },
      base: st.base,
      isLive,
    });
    // Damaged text is never loaded from, or saved to, the cloud.
    const cloudDamaged = Boolean(cloudSetlist) && hasDamagedText(cloudSetlist.songs);
    const localDamaged = hasDamagedText(snap.songs);
    if (cloudDamaged) {
      decision =
        !localDamaged && snap.count > 0
          ? { action: "push", reason: "repairing a damaged cloud copy from this computer" }
          : { action: "none", reason: "damaged cloud list, nothing changed" };
    } else if (localDamaged && decision.action === "push") {
      decision = { action: "none", reason: "damaged characters on this computer, not saved" };
    }
    let setlistFile = null;
    let expectRev;
    let message = "";
    let finalStatus = "idle";

    if (decision.action === "push") {
      setlistFile = buildSetlistFile(snap.songs, (cloudMeta?.rev || 0) + 1, st.deviceId);
      expectRev = cloudMeta?.rev;
    } else if (decision.action === "pull") {
      const sinceEdit = Date.now() - lastEditAt;
      if (sinceEdit < QUIET_MS) {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => runSync("quiet"), QUIET_MS - sinceEdit + 500);
        finalStatus = "deferred";
        message = "A newer list is ready and will load in a moment.";
      } else {
        await applyCloudList(cloudSetlist, st);
      }
    } else if (decision.action === "adopt") {
      st.base = { rev: cloudMeta.rev, hash: snap.hash };
    } else if (decision.action === "conflict") {
      finalStatus = "conflict";
      useSyncStore.setState({
        conflict: { cloud: cloudSetlist, cloudMeta, localCount: snap.count },
        dialogOpen: !isLive,
      });
    } else if (decision.action === "deferred") {
      finalStatus = "deferred";
      message = "A newer list is ready. It will load when you go off live.";
    } else if (/empty/.test(decision.reason)) {
      message = "Your list is empty, so it was not saved over the cloud list.";
    } else if (/damaged/.test(decision.reason)) {
      message = "Some lyrics contain damaged characters, so nothing was changed. Retype that character.";
    }

    // 3) Save to the cloud (list and/or library) in one write.
    if (setlistFile || libraryFile) {
      const r = await api.setlistPush({
        setlist: setlistFile || undefined,
        library: libraryFile || undefined,
        expectRev,
      });
      if (!r.ok) {
        await saveSyncState(st);
        return fail(r);
      }
      if (r.stale) {
        again = true; // someone else saved first; decide again with their list
        st.etag = null;
      } else {
        if (setlistFile) st.base = { rev: setlistFile.rev, hash: snap.hash };
        if (libraryFile && libBaseAfterPush) st.libBase = libBaseAfterPush;
        st.etag = null;
      }
    }

    st.libHash = hashOf(serializeLibrary(useSanctuaryStore.getState().songLibrary));
    await saveSyncState(st);
    if (finalStatus === "conflict" || finalStatus === "deferred") setStatus(finalStatus, message);
    else setStatus("idle", message, { lastSync: new Date(), conflict: null });
  } catch (e) {
    setStatus("error", e?.message || "Sync problem");
  } finally {
    busy = false;
    if (again) {
      again = false;
      setTimeout(() => runSync("again"), 1500);
    }
  }
}

const useSyncLive = () => useSanctuaryStore.getState().isLive;

async function resolveConflict(choice) {
  const api = window.sanctuary;
  const { conflict } = useSyncStore.getState();
  if (!conflict || busy) return;
  busy = true;
  setStatus("syncing");
  try {
    const st = await loadSyncState();
    if (choice === "cloud") {
      await applyCloudList(conflict.cloud, st);
    } else {
      const snap = localSnapshot();
      const file = buildSetlistFile(snap.songs, conflict.cloudMeta.rev + 1, st.deviceId);
      const r = await api.setlistPush({ setlist: file, force: true });
      if (!r.ok) return fail(r);
      st.base = { rev: file.rev, hash: snap.hash };
    }
    st.etag = null;
    st.libHash = hashOf(serializeLibrary(useSanctuaryStore.getState().songLibrary));
    await saveSyncState(st);
    useSyncStore.setState({ conflict: null, dialogOpen: false });
    setStatus("idle", "", { lastSync: new Date() });
  } catch (e) {
    setStatus("error", e?.message || "Sync problem");
  } finally {
    busy = false;
  }
}

function startSyncEngine() {
  if (started || typeof window.sanctuary === "undefined") return;
  started = true;

  // A few seconds after the last edit, save it.
  useSanctuaryStore.subscribe((s, prev) => {
    if (!ignoreEdits && (s.serviceOrder !== prev.serviceOrder || s.songLibrary !== prev.songLibrary)) {
      lastEditAt = Date.now();
      clearTimeout(editTimer);
      editTimer = setTimeout(() => runSync("edit"), EDIT_DELAY_MS);
    }
    if (prev.isLive && !s.isLive) runSync("live-ended");
  });

  setInterval(() => runSync("poll"), POLL_MS);
  const quickCheck = (reason) => {
    if (Date.now() - lastCheckAt > MIN_GAP_MS) runSync(reason);
  };
  window.addEventListener("focus", () => quickCheck("focus"));
  window.addEventListener("online", () => quickCheck("online"));
}

// Test-only window into the app's state (the automated end-to-end test sets DECLARE_E2E=1).
if (typeof window !== 'undefined' && window.sanctuary?.isTestRun?.()) {
  window.__declare = { store: useSanctuaryStore, sync: useSyncStore, runSync: (r) => runSync(r) };
}

// ─── Update notification banner ───────────────────────────────────────────────

export function UpdateBanner() {
  const [state, setState] = useState(null);

  useEffect(() => {
    if (typeof window.sanctuary === "undefined") return;
    window.sanctuary.onUpdateAvailable(() => setState("available"));
    window.sanctuary.onUpdateReady(() => setState("ready"));
  }, []);

  if (!state) return null;

  return (
    <div className={styles.updateBanner}>
      {state === "available" && <span>⬇ Downloading update…</span>}
      {state === "ready" && (
        <>
          <span>✓ Update ready</span>
          <button
            className={styles.installBtn}
            onClick={() => window.sanctuary?.installUpdate()}
          >
            Restart to update
          </button>
        </>
      )}
    </div>
  );
}

// ─── Sync settings modal ──────────────────────────────────────────────────────

const formatBackupName = (name) => {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(name);
  return m ? `${m[1]} ${m[2]}:${m[3]}` : name;
};

export function SyncSettings({ onClose }) {
  const [token, setToken] = useState("");
  const [status, setStatus2] = useState("");
  const [loading, setLoading] = useState(false);
  const [tokenSet, setTokenSet] = useState(false);
  const [backups, setBackups] = useState([]);
  const [confirmRestore, setConfirmRestore] = useState(null);

  const loadBackups = async () => {
    const r = await window.sanctuary.setlistListBackups();
    if (r?.ok) setBackups(r.backups.filter((b) => b.name.endsWith("-songs.json")));
  };

  useEffect(() => {
    if (typeof window.sanctuary === "undefined") return;
    window.sanctuary.getConfig().then((cfg) => setTokenSet(cfg.githubToken === "***set***"));
    loadBackups();
  }, []);

  const handleSave = async () => {
    if (!token && !tokenSet) {
      setStatus2("Please enter your GitHub token");
      return;
    }
    setLoading(true);
    try {
      await window.sanctuary.setConfig({ githubToken: token || "***set***" });
      setTokenSet(true);
      setToken("");
      const r = await window.sanctuary.setlistCheck();
      if (r.ok) {
        setStatus2(
          `✓ Connected as ${r.login}. ${r.hasGist ? "Found your synced setlist." : "No synced setlist yet. It is created on the first save."}`,
        );
        runSync("manual");
      } else {
        setStatus2(r.message || "Could not connect");
      }
    } catch (e) {
      setStatus2("Error: " + e.message);
    }
    setLoading(false);
  };

  const restore = async (name) => {
    const r = await window.sanctuary.setlistReadBackup(name);
    const items = r?.data;
    const valid =
      r?.ok && Array.isArray(items) && items.length > 0 &&
      items.every((i) => i && i.kind === "song" && typeof i.id === "string" && Array.isArray(i.slides));
    if (!valid) {
      setStatus2("That backup could not be read, so nothing was changed.");
      setConfirmRestore(null);
      return;
    }
    const current = useSanctuaryStore.getState().serviceOrder.filter((i) => i.kind === "song");
    if (current.length) await window.sanctuary.setlistBackup({ kind: "songs", payload: current });
    useSanctuaryStore.setState((state) => ({ serviceOrder: placeSongs(state.serviceOrder, items) }));
    setConfirmRestore(null);
    setStatus2("✓ Restored. It will sync to your other computer in a moment.");
    loadBackups();
  };

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>Sync Settings</span>
          <button className={styles.closeBtn} onClick={onClose}>
            ×
          </button>
        </div>

        <div className={styles.modalBody}>
          <div className={styles.section}>
            <div className={styles.sectionTitle}>GitHub Token</div>
            <div className={styles.sectionDesc}>
              Used to sync your worship song list between home and church. Generate a token at
              GitHub → Settings → Developer Settings → Personal Access Tokens → Tokens (classic).
              Check <strong>gist</strong> scope only. On a second computer, paste the same token
              and it finds your synced list by itself.
            </div>
            <div className={styles.tokenRow}>
              <input
                className={styles.tokenInput}
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder={tokenSet ? "Token already saved" : "ghp_xxxxxxxxxxxx"}
                style={{ color: "#ffffff", WebkitTextSecurity: "disc" }}
              />
              <button className={styles.saveTokenBtn} onClick={handleSave} disabled={loading}>
                {loading ? "Checking…" : tokenSet && !token ? "Test" : "Save"}
              </button>
            </div>
            {status && <div className={styles.statusMsg}>{status}</div>}
          </div>

          <div className={styles.section}>
            <div className={styles.sectionTitle}>How it works</div>
            <div className={styles.sectionDesc}>
              Your <strong>song list</strong> and <strong>song library</strong> sync automatically.
              Change songs at home and they appear here when Declare opens, or within about a minute
              if it is already open. Your <strong>countdown, logo, PDFs and rotation</strong> stay on
              each computer. Sync only ever adds songs to your library, and it never deletes one.
              Before it replaces your list, it saves a backup.
            </div>
          </div>

          <div className={styles.section}>
            <div className={styles.sectionTitle}>Restore a previous list</div>
            {backups.length === 0 ? (
              <div className={styles.sectionDesc}>
                No backups yet. One is saved automatically before sync replaces your list.
              </div>
            ) : (
              <div className={styles.backupList}>
                {backups.slice(0, 8).map((b) => (
                  <div key={b.name} className={styles.backupRow}>
                    <span>
                      {formatBackupName(b.name)} · {b.songs ?? "?"} song{b.songs === 1 ? "" : "s"}
                    </span>
                    {confirmRestore === b.name ? (
                      <span className={styles.backupBtns}>
                        <button className={styles.dialogBtn} onClick={() => setConfirmRestore(null)}>
                          Cancel
                        </button>
                        <button className={`${styles.dialogBtn} ${styles.primary}`} onClick={() => restore(b.name)}>
                          Replace my songs
                        </button>
                      </span>
                    ) : (
                      <button className={styles.dialogBtn} onClick={() => setConfirmRestore(b.name)}>
                        Restore
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Conflict dialog (in-app: native dialogs leave inputs unfocusable in Electron) ───

function ConflictDialog() {
  const conflict = useSyncStore((s) => s.conflict);
  const open = useSyncStore((s) => s.dialogOpen);
  const isLive = useSanctuaryStore((s) => s.isLive);
  if (!conflict || !open || isLive) return null;
  const when = conflict.cloud?.updatedAt
    ? new Date(conflict.cloud.updatedAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "";
  return (
    <div className={styles.overlay}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>Your song lists are different</span>
        </div>
        <div className={styles.modalBody}>
          <div className={styles.sectionDesc}>
            <strong>This computer</strong> has {conflict.localCount} song{conflict.localCount === 1 ? "" : "s"} in the list.
            <br />
            <strong>The cloud</strong> has {conflict.cloudMeta.count} song{conflict.cloudMeta.count === 1 ? "" : "s"}
            {when ? `, saved ${when}` : ""}.
            <br />
            <br />
            Whichever you don't pick is backed up first, so nothing is lost.
          </div>
          <div className={styles.dialogBtns}>
            <button className={styles.dialogBtn} onClick={() => useSyncStore.setState({ dialogOpen: false })}>
              Decide later
            </button>
            <button className={styles.dialogBtn} onClick={() => resolveConflict("mine")}>
              Keep this computer's list
            </button>
            <button className={`${styles.dialogBtn} ${styles.primary}`} onClick={() => resolveConflict("cloud")}>
              Use the cloud list
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Rotation image helpers (module-level — use store directly) ──────────────

async function fetchBuiltinAsDataUrl(file) {
  const resp = await fetch(`backgrounds/${file}`);
  const blob = await resp.blob();
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(e.target.result);
    reader.readAsDataURL(blob);
  });
}

async function hydrateRotationImages(imagesMap) {
  // imagesMap: { [rotationItemId]: [{ id, dataUrl }] }
  useSanctuaryStore.setState((state) => ({
    serviceOrder: state.serviceOrder.map((item) => {
      if (item.kind !== "rotation") return item;
      const saved = imagesMap[item.id];
      if (!saved?.length) return item;
      return {
        ...item,
        images: item.images.map((img) => {
          const match = saved.find((s) => s.id === img.id);
          return match?.dataUrl ? { ...img, dataUrl: match.dataUrl } : img;
        }),
      };
    }),
  }));
}

async function refetchBuiltinRotationImages() {
  const state = useSanctuaryStore.getState();
  for (const item of state.serviceOrder) {
    if (item.kind !== "rotation") continue;
    for (const img of item.images || []) {
      if (img.source === "builtin" && img.file && !img.dataUrl) {
        try {
          const dataUrl = await fetchBuiltinAsDataUrl(img.file);
          useSanctuaryStore.setState((s) => ({
            serviceOrder: s.serviceOrder.map((i) =>
              i.id !== item.id
                ? i
                : {
                    ...i,
                    images: i.images.map((im) =>
                      im.id !== img.id ? im : { ...im, dataUrl },
                    ),
                  },
            ),
          }));
        } catch (_) {}
      }
    }
  }
}

// ─── Sync status (used in TopBar) ─────────────────────────────────────────────

const loadServiceData = (data) => {
  if (!data?.serviceOrder) return;
  const currentState = useSanctuaryStore.getState();

  // Merge saved song library with built-in defaults
  let mergedLibrary = currentState.songLibrary;
  if (data.songLibrary && data.songLibrary.length > 0) {
    const builtInNames = new Set(mergedLibrary.map((s) => s.name.toLowerCase()));
    const userSongs = data.songLibrary.filter((s) => !builtInNames.has(s.name.toLowerCase()));
    mergedLibrary = [...mergedLibrary, ...userSongs];
  }

  useSanctuaryStore.setState({
    serviceOrder: data.serviceOrder,
    songLibrary: mergedLibrary,
  });
};

// Load what is saved on this computer. The cloud is only consulted afterwards, by the sync engine.
async function loadLocalOnStartup() {
  try {
    const local = await window.sanctuary.loadService();
    if (local?.ok && local.data) {
      loadServiceData(local.data);
      const rotResult = await window.sanctuary.loadRotationImages();
      if (rotResult.ok && rotResult.data) {
        await hydrateRotationImages(rotResult.data);
      } else {
        await refetchBuiltinRotationImages();
      }
    } else {
      // service.json missing or corrupt — recover songs from the dedicated backup
      const libResult = await window.sanctuary.loadSongLibrary();
      if (libResult?.ok && libResult.data) {
        const current = useSanctuaryStore.getState();
        const builtInNames = new Set(current.songLibrary.map((s) => s.name.toLowerCase()));
        const recovered = libResult.data.filter((s) => !builtInNames.has(s.name.toLowerCase()));
        if (recovered.length > 0) {
          useSanctuaryStore.setState((s) => ({ songLibrary: [...s.songLibrary, ...recovered] }));
        }
      }
    }
  } catch (_) {}
}

const STATUS_LABELS = {
  idle: "✓ Synced",
  syncing: "⟳ Syncing…",
  offline: "○ Offline",
  error: "⚠ Sync problem",
  "no-token": "☁ Set up sync",
  token: "⚠ Token problem",
  conflict: "⚠ Lists differ",
  deferred: "● New list ready",
};

export function SyncButton() {
  const { serviceOrder, checklist, songLibrary } = useSanctuaryStore();
  const status = useSyncStore((s) => s.status);
  const message = useSyncStore((s) => s.message);
  const lastSync = useSyncStore((s) => s.lastSync);
  const [showSettings, setShowSettings] = useState(false);

  // Load what is saved here, then start syncing.
  useEffect(() => {
    if (typeof window.sanctuary === "undefined") return;
    (async () => {
      // Loading what is saved here is not the user editing the list.
      ignoreEdits++;
      try {
        await loadLocalOnStartup();
        await resetLegacyDimOnce();
        await walnutifyParchmentOnce();
      } finally {
        ignoreEdits--;
      }
      startSyncEngine();
      runSync("startup");
    })();
  }, []);

  // Auto-save locally on every change with a short debounce
  const saveTimerRef = React.useRef(null);
  useEffect(() => {
    if (typeof window.sanctuary === "undefined") return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => autoSaveLocal(), 2000);
    return () => clearTimeout(saveTimerRef.current);
  }, [serviceOrder, checklist, songLibrary]);

  // Also save on window close
  useEffect(() => {
    if (typeof window.sanctuary === "undefined") return;
    const handleUnload = () => {
      window.sanctuary.saveService(getServiceData()).catch(() => {});
    };
    window.addEventListener("beforeunload", handleUnload);
    return () => window.removeEventListener("beforeunload", handleUnload);
  }, [serviceOrder, checklist, songLibrary]);

  // Strip rotation image dataUrls — saved separately in rotation-images.json
  const getServiceData = () => ({
    serviceOrder: serviceOrder.map((item) => {
      if (item.kind !== "rotation") return item;
      return {
        ...item,
        images: item.images.map(({ dataUrl, ...rest }) => rest),
      };
    }),
    songLibrary,
    savedAt: new Date().toISOString(),
    version: "1.0",
  });

  const getRotationImages = () => {
    const result = {};
    serviceOrder.forEach((item) => {
      if (item.kind !== "rotation" || !item.images?.length) return;
      const withData = item.images.filter((img) => img.dataUrl);
      if (withData.length)
        result[item.id] = withData.map(({ id, dataUrl }) => ({ id, dataUrl }));
    });
    return result;
  };

  const autoSaveLocal = () => {
    window.sanctuary.saveService(getServiceData()).catch(() => {});
    window.sanctuary.saveSongLibrary(JSON.stringify(songLibrary)).catch(() => {});
    const rotImages = getRotationImages();
    if (Object.keys(rotImages).length > 0) {
      window.sanctuary.saveRotationImages(JSON.stringify(rotImages)).catch(() => {});
    }
  };

  const handleClick = () => {
    if (typeof window.sanctuary === "undefined") return;
    if (status === "no-token" || status === "token") setShowSettings(true);
    else if (status === "conflict") useSyncStore.setState({ dialogOpen: true });
    else runSync("manual");
  };

  const label =
    status === "idle" && lastSync
      ? `✓ Synced ${lastSync.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
      : STATUS_LABELS[status];
  const tone =
    status === "idle" ? styles.done
    : status === "syncing" ? styles.pushing
    : status === "offline" ? styles.muted
    : status === "deferred" ? styles.pushing
    : status === "no-token" ? ""
    : styles.error;
  const title =
    message ||
    (status === "idle"
      ? "Your song list and library sync automatically. Click to check now."
      : status === "offline"
        ? "No internet. Your songs are safe here and will sync when you're back online."
        : "Click for details");

  return (
    <>
      <div className={styles.syncGroup}>
        <button className={`${styles.syncBtn} ${tone}`} onClick={handleClick} title={title}>
          {label}
        </button>
        <button
          className={styles.syncMenuBtn}
          onClick={() => setShowSettings(true)}
          title="Sync settings"
        >
          ⚙
        </button>
      </div>
      {showSettings && <SyncSettings onClose={() => setShowSettings(false)} />}
      <ConflictDialog />
    </>
  );
}
