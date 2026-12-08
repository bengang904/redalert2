"use strict";

const EDITIONS = Object.freeze({
    redalert2: {
        label: "Command & Conquer: Red Alert 2",
        stateUrl: "state/RA2.bin.zst",
        savePrefix: "redalert2",
    },
    redalert2yurisrevenge: {
        label: "Command & Conquer: Red Alert 2 — Yuri's Revenge",
        stateUrl: "state/RA2YR.bin.zst",
        savePrefix: "redalert2-yurisrevenge",
    },
});
// Yuri's Revenge is the default. Add ?redalert2 to the URL to load the
// original Red Alert 2 campaign instead (for example, /?redalert2).
const URL_PARAMS = new URLSearchParams(window.location.search);
const EDITION_KEY = URL_PARAMS.has("redalert2")
    ? "redalert2"
    : "redalert2yurisrevenge";
const EDITION = EDITIONS[EDITION_KEY];
const STATE_URL = EDITION.stateUrl;
const BOOT_GRACE_MS = 10 * 1000;

// Only startup-critical files are fetched early. Disk parts stay on-demand.
let earlyStatePromise = null;
let earlyStateBuffer = null;

function warmStartupAsset(url) {
    // Populate HTTP cache so V86's later XHR/fetch is a memory/disk hit.
    return fetch(url, { cache: "force-cache", credentials: "same-origin", priority: "high" })
        .then(function (r) { return r.ok ? r.arrayBuffer() : null; })
        .catch(function () { return null; });
}

function startEarlyStateFetch() {
    if (earlyStatePromise) return earlyStatePromise;
    earlyStatePromise = fetchWithProgress(STATE_URL).then(function (buffer) {
        earlyStateBuffer = buffer;
        return buffer;
    }).catch(function (error) {
        earlyStatePromise = null;
        earlyStateBuffer = null;
        throw error;
    });
    return earlyStatePromise;
}

function startEarlyFirmwareWarm() {
    // Parallel with state: BIOS + VGA BIOS + WASM (exact URLs V86 will request).
    warmStartupAsset("bios/seabios.bin");
    warmStartupAsset("bios/vgabios.bin");
    warmStartupAsset("v86.wasm");
}

const SAMPLE_INTERVAL = 1000;
const GAME_W = 800;
const GAME_H = 600;

const DB_NAME = EDITION.savePrefix;
const DB_VERSION = 1;
const DB_STORE = "saves";
const MANUAL_STATE_KEY = "manual-state-v1";
const OBSOLETE_SAVE_KEYS = [
    "autosave",
    "persistent-session-v1",
    "disk-overlay-v1",
    "disk-overlay-v2",
    "disk-overlay-v3",
    "disk-overlay-v4",
    "disk-overlay-v5",
    "disk-overlay-v6",
    "disk-overlay-v7",
];
const EXPAND_ICON_PATH = "M4 4h6v2H6v4H4V4Zm10 0h6v6h-2V6h-4V4ZM4 14h2v4h4v2H4v-6Zm14 0h2v6h-6v-2h4v-4Z";
const COMPRESS_ICON_PATH = "M8 4h2v6H4V8h4V4Zm6 0h2v4h4v2h-6V4ZM4 14h6v6H8v-4H4v-2Zm10 0h6v2h-4v4h-2v-6Z";
const SOUND_ON_ICON_PATH = "M4 9v6h4l5 4V5L8 9H4Zm11.5-.5a5 5 0 0 1 0 7l-1.4-1.4a3 3 0 0 0 0-4.2l1.4-1.4Zm2.8-2.8a9 9 0 0 1 0 12.6l-1.4-1.4a7 7 0 0 0 0-9.8l1.4-1.4Z";
const SOUND_OFF_ICON_PATH = "M4 9v6h4l5 4V5L8 9H4Zm11.2 1.2 1.4-1.4 2.1 2.1 2.1-2.1 1.4 1.4-2.1 2.1 2.1 2.1-1.4 1.4-2.1-2.1-2.1 2.1-1.4-1.4 2.1-2.1-2.1-2.1Z";

let emulator = null;
let initialStateReady = false;
let startedOnce = false;
let exiting = false;
let pollingStarted = false;
let sampleTimer = null;
let resChangeTimeout = null;
let sawGameUI = false;
let desktopSamples = 0;
let navAutoHideTimer = null;
let stateModalMode = null;
let stateOperationBusy = false;
let audioUnlockInFlight = null;
let audioPacketCount = 0;
let audioEnabled = true;

const loader = document.getElementById("loader");
const loaderBar = document.getElementById("loader_bar");
const loaderText = document.getElementById("loader_text");
const startButton = document.getElementById("start_game_button");
const screenContainer = document.getElementById("screen_container");
const gameEdition = document.getElementById("game-edition");
const bottomNav = document.getElementById("lw-bottom-nav");
const menuButton = document.getElementById("lw-menu-button");
const fullscreenButton = document.getElementById("lw-fullscreen-button");
const fullscreenPath = document.getElementById("lw-fullscreen-path");
const audioButton = document.getElementById("lw-audio-button");
const audioPath = document.getElementById("lw-audio-path");
const saveStateButton = document.getElementById("lw-save-state-button");
const loadStateButton = document.getElementById("lw-load-state-button");
const backButton = document.getElementById("lw-back-button");
const stateModalOverlay = document.getElementById("state-modal-overlay");
const stateModalTitle = document.getElementById("state-modal-title");
const stateModalDescription = document.getElementById("state-modal-description");
const stateModalClose = document.getElementById("state-modal-close");
const stateSaveActions = document.getElementById("state-save-actions");
const stateLoadActions = document.getElementById("state-load-actions");
const saveToBrowserButton = document.getElementById("state-save-browser");
const exportStateButton = document.getElementById("state-export-file");
const loadBrowserButton = document.getElementById("state-load-browser");
const importFileInput = document.getElementById("state-import-file");
const browserStateDetails = document.getElementById("state-browser-details");
const stateProgress = document.getElementById("state-progress");
const stateStatus = document.getElementById("state-status");
const stateToast = document.getElementById("state-toast");

function setLoaderProgress(frac, text) {
    frac = Math.max(0, Math.min(1, frac));
    if (loaderBar) {
        loaderBar.classList.remove("indeterminate");
        loaderBar.style.width = Math.round(frac * 100) + "%";
    }
    if (text !== undefined && loaderText) loaderText.textContent = text;
}

function hideLoader() {
    if (loader) {
        loader.classList.add("hidden");
        loader.setAttribute("aria-hidden", "true");
    }
}

function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function idbOpen() {
    return new Promise(function (resolve, reject) {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = function () {
            if (!request.result.objectStoreNames.contains(DB_STORE)) {
                request.result.createObjectStore(DB_STORE);
            }
        };
        request.onsuccess = function () { resolve(request.result); };
        request.onerror = function () { reject(request.error); };
    });
}

async function idbPut(key, value) {
    const db = await idbOpen();
    return new Promise(function (resolve, reject) {
        const transaction = db.transaction(DB_STORE, "readwrite");
        transaction.objectStore(DB_STORE).put(value, key);
        transaction.oncomplete = function () { db.close(); resolve(); };
        transaction.onerror = function () { db.close(); reject(transaction.error); };
        transaction.onabort = function () { db.close(); reject(transaction.error); };
    });
}

async function idbGet(key) {
    const db = await idbOpen();
    return new Promise(function (resolve, reject) {
        const transaction = db.transaction(DB_STORE, "readonly");
        const request = transaction.objectStore(DB_STORE).get(key);
        request.onsuccess = function () { resolve(request.result || null); };
        request.onerror = function () { reject(request.error); };
        transaction.oncomplete = function () { db.close(); };
        transaction.onabort = function () { db.close(); };
    });
}

async function idbDelete(key) {
    const db = await idbOpen();
    return new Promise(function (resolve, reject) {
        const transaction = db.transaction(DB_STORE, "readwrite");
        transaction.objectStore(DB_STORE).delete(key);
        transaction.oncomplete = function () { db.close(); resolve(); };
        transaction.onerror = function () { db.close(); reject(transaction.error); };
        transaction.onabort = function () { db.close(); reject(transaction.error); };
    });
}

async function cleanupAutomaticSaves() {
    try {
        await Promise.all(OBSOLETE_SAVE_KEYS.map(idbDelete));
        console.info("Removed obsolete automatic disk/session saves.");
    } catch (error) {
        console.warn("Could not remove an obsolete automatic save:", error);
    }
}

async function requestPersistentStorage() {
    if (!navigator.storage || !navigator.storage.persist) return;
    try {
        const alreadyPersistent = navigator.storage.persisted
            ? await navigator.storage.persisted()
            : false;
        const granted = alreadyPersistent || await navigator.storage.persist();
        console.info("Persistent browser storage:", granted ? "granted" : "best effort");
    } catch (error) {
        console.warn("Persistent storage request failed:", error);
    }
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return "Unknown size";
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return value.toFixed(unit === 0 ? 0 : 1) + " " + units[unit];
}

function normalizeStateBuffer(state) {
    if (state instanceof ArrayBuffer) return state;
    if (ArrayBuffer.isView(state)) {
        return state.buffer.slice(state.byteOffset, state.byteOffset + state.byteLength);
    }
    throw new Error("The emulator returned an invalid state file.");
}

function stateFileName() {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "");
    return EDITION.savePrefix + "-state-" + stamp + ".bin";
}

function downloadState(buffer) {
    const url = URL.createObjectURL(new Blob([buffer], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = stateFileName();
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
}

function showToast(message) {
    stateToast.textContent = message;
    stateToast.classList.add("visible");
    setTimeout(function () { stateToast.classList.remove("visible"); }, 2600);
}

function setStateBusy(busy, message) {
    stateOperationBusy = busy;
    stateProgress.classList.toggle("hidden", !busy);
    stateModalClose.disabled = busy;
    saveToBrowserButton.disabled = busy;
    exportStateButton.disabled = busy;
    if (stateModalMode === "load") {
        loadBrowserButton.disabled = busy || loadBrowserButton.dataset.available !== "true";
        importFileInput.disabled = busy;
    }
    if (message !== undefined) stateStatus.textContent = message;
}

async function refreshBrowserStateDetails() {
    browserStateDetails.textContent = "Checking browser save...";
    loadBrowserButton.dataset.available = "false";
    loadBrowserButton.disabled = true;
    try {
        const record = await idbGet(MANUAL_STATE_KEY);
        if (!record || record.format !== 1 || !record.state) {
            browserStateDetails.textContent = "No browser save has been created yet.";
            return null;
        }
        const size = record.state.byteLength || 0;
        browserStateDetails.textContent = "Saved " + new Date(record.savedAt).toLocaleString() +
            " - " + formatBytes(size);
        loadBrowserButton.dataset.available = "true";
        loadBrowserButton.disabled = stateOperationBusy;
        return record;
    } catch (error) {
        browserStateDetails.textContent = "Browser storage could not be read.";
        console.error("browser state read error:", error);
        return null;
    }
}

function openStateModal(mode) {
    if (!emulator || !startedOnce || stateOperationBusy) return;
    stateModalMode = mode;
    importFileInput.value = "";
    stateStatus.textContent = "";
    stateProgress.classList.add("hidden");
    stateSaveActions.classList.toggle("hidden", mode !== "save");
    stateLoadActions.classList.toggle("hidden", mode !== "load");
    stateModalTitle.textContent = mode === "save" ? "Save State" : "Load State";
    stateModalDescription.textContent = mode === "save"
        ? "Capture the complete running game. Save it in this browser or export a backup file."
        : "Resume a browser save or import a previously exported " + EDITION.label + " state file.";
    stateModalOverlay.classList.remove("hidden");
    stateModalOverlay.setAttribute("aria-hidden", "false");
    clearNavAutoHideTimer();
    if (document.pointerLockElement && document.exitPointerLock) document.exitPointerLock();
    if (mode === "load") void refreshBrowserStateDetails();
    setTimeout(function () { stateModalClose.focus(); }, 0);
}

function closeStateModal() {
    if (stateOperationBusy) return;
    stateModalMode = null;
    stateModalOverlay.classList.add("hidden");
    stateModalOverlay.setAttribute("aria-hidden", "true");
    showBottomNav();
}

async function captureCurrentState() {
    if (!emulator || !startedOnce) throw new Error("The game is not ready yet.");
    const wasRunning = emulator.is_running();
    if (wasRunning) await emulator.stop();
    try {
        return normalizeStateBuffer(await emulator.save_state());
    } finally {
        if (wasRunning && emulator && !emulator.is_running()) await emulator.run();
    }
}

async function saveStateToBrowser() {
    setStateBusy(true, "Capturing the complete game state...");
    try {
        const state = await captureCurrentState();
        stateStatus.textContent = "Writing " + formatBytes(state.byteLength) + " to browser storage...";
        await idbPut(MANUAL_STATE_KEY, {
            format: 1,
            savedAt: Date.now(),
            state: state,
        });
        await requestPersistentStorage();
        stateStatus.textContent = "Saved successfully in this browser.";
        showToast("Game state saved");
    } catch (error) {
        console.error("manual browser save error:", error);
        stateStatus.textContent = "Save failed: " + (error.message || error);
    } finally {
        setStateBusy(false);
    }
}

async function exportCurrentState() {
    setStateBusy(true, "Capturing the complete game state...");
    try {
        const state = await captureCurrentState();
        stateStatus.textContent = "Preparing " + formatBytes(state.byteLength) + " for download...";
        downloadState(state);
        stateStatus.textContent = "State file exported successfully.";
        showToast("State file exported");
    } catch (error) {
        console.error("state export error:", error);
        stateStatus.textContent = "Export failed: " + (error.message || error);
    } finally {
        setStateBusy(false);
    }
}

async function restoreStateBuffer(buffer, sourceName) {
    setStateBusy(true, "Loading " + sourceName + "...");
    let stopped = false;
    try {
        if (emulator.is_running()) {
            await emulator.stop();
            stopped = true;
        }
        await emulator.restore_state(normalizeStateBuffer(buffer));
        emulator.run();
        sawGameUI = true;
        desktopSamples = 0;
        void resumeWebAudio();
        setStateBusy(false, "State loaded successfully.");
        closeStateModal();
        showToast("Game state loaded");
    } catch (error) {
        console.error("manual state load error:", error);
        if (stopped && emulator && !emulator.is_running()) emulator.run();
        stateStatus.textContent = "Load failed: " + (error.message || error);
        setStateBusy(false);
    }
}

async function loadBrowserState() {
    setStateBusy(true, "Reading browser save...");
    try {
        const record = await idbGet(MANUAL_STATE_KEY);
        if (!record || record.format !== 1 || !record.state) {
            throw new Error("No browser save is available.");
        }
        setStateBusy(false);
        await restoreStateBuffer(record.state, "browser save");
    } catch (error) {
        console.error("browser state load error:", error);
        stateStatus.textContent = "Load failed: " + (error.message || error);
        setStateBusy(false);
    }
}

function readAudioPreference() {
    // Audio is enabled by default. Ignore stale mute preferences left by
    // earlier builds, which could otherwise keep the mixer silent invisibly.
    return true;
}

function saveAudioPreference() {
    try {
        localStorage.setItem(EDITION.savePrefix + "-audio", audioEnabled ? "on" : "off");
    } catch (error) {
        console.debug("Could not store the audio preference:", error);
    }
}

function updateAudioButton() {
    audioPath.setAttribute("d", audioEnabled ? SOUND_ON_ICON_PATH : SOUND_OFF_ICON_PATH);
    const label = audioEnabled ? "Mute audio" : "Play audio";
    audioButton.setAttribute("title", label);
    audioButton.setAttribute("aria-label", label);
    audioButton.setAttribute("aria-pressed", audioEnabled ? "true" : "false");
}

function applyAudioPreference() {
    const mixer = emulator && emulator.speaker_adapter
        ? emulator.speaker_adapter.mixer
        : null;
    if (mixer && typeof mixer.set_volume === "function") {
        mixer.set_volume(audioEnabled ? 1 : 0);
    }
}

function toggleAudio() {
    audioEnabled = !audioEnabled;
    saveAudioPreference();
    updateAudioButton();
    applyAudioPreference();
    if (audioEnabled) void resumeWebAudio();
    showToast(audioEnabled ? "Audio on" : "Audio muted");
}

function getAudioContext() {
    return emulator && emulator.speaker_adapter
        ? emulator.speaker_adapter.audio_context
        : null;
}

function resumeWebAudio() {
    const context = getAudioContext();
    if (!context || context.state === "closed") return;

    // Call resume synchronously from the trusted user-gesture handler.
    // Do not wait on an older in-flight promise: every gesture gets its own
    // resume attempt, which is important in browsers with strict autoplay rules.
    try {
        const result = context.resume();
        if (result && typeof result.catch === "function") {
            result.catch(function (error) {
                console.warn("Web Audio resume failed:", error);
            });
        }
    } catch (error) {
        console.warn("Web Audio resume failed:", error);
    }

    // Ensure the mixer is not left at zero by an earlier saved mute setting.
    const mixer = emulator && emulator.speaker_adapter
        ? emulator.speaker_adapter.mixer
        : null;
    if (mixer && typeof mixer.set_volume === "function") mixer.set_volume(1);

    // The non-Worklet DAC implementation needs a pump after it is enabled.
    const dac = emulator && emulator.speaker_adapter
        ? emulator.speaker_adapter.dac
        : null;
    if (dac && typeof dac.pump === "function") {
        try { dac.pump(); } catch (error) {
            console.debug("DAC pump deferred:", error);
        }
    }
}

async function fetchWithProgress(url) {
    // Prefer the browser HTTP cache so a reload can reuse a previously
    // downloaded state image when the server permits caching.
    const response = await fetch(url, { cache: "force-cache", priority: "high" });
    if (!response.ok) throw new Error("HTTP " + response.status);

    const total = Number(response.headers.get("content-length")) || 0;
    const reader = response.body.getReader();
    let loaded = 0;
    let output = null;
    const chunks = [];

    // When Content-Length is available, write directly into one destination
    // buffer. This avoids retaining every network chunk and then copying the
    // entire state again through Blob.arrayBuffer().
    if (total > 0 && Number.isSafeInteger(total) && total <= 0x7fffffff) {
        try { output = new Uint8Array(total); } catch (_) { output = null; }
    }

    if (!total && loaderBar) loaderBar.classList.add("indeterminate");
    else if (loaderBar) loaderBar.classList.remove("indeterminate");

    while (true) {
        const result = await reader.read();
        if (result.done) break;

        const chunk = result.value;
        if (output && loaded + chunk.length <= output.length) {
            output.set(chunk, loaded);
        } else {
            if (output) {
                // Content-Length was inaccurate; preserve all received bytes.
                chunks.push(output.subarray(0, loaded));
                output = null;
            }
            chunks.push(chunk);
        }

        loaded += chunk.length;
        if (total) {
            const percent = Math.min(100, Math.floor(100 * loaded / total));
            setLoaderProgress(0.15 + 0.85 * Math.min(1, loaded / total), "Loading game... " + percent + "%");
        }
    }

    if (loaderBar) loaderBar.classList.remove("indeterminate");
    setLoaderProgress(1, "Restoring game...");

    if (output && loaded === output.length) return output.buffer;
    if (output) chunks.push(output.subarray(0, loaded));

    // Fallback for servers that omit Content-Length or report it incorrectly.
    const finalBuffer = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
        finalBuffer.set(chunk, offset);
        offset += chunk.length;
    }
    return finalBuffer.buffer;
}

async function restoreInitialState() {
    try {
        setLoaderProgress(0.05, "Loading game...");
        // Prefer the download that started at page load so state transfer
        // overlaps BIOS / WASM / disk warm-up instead of starting late.
        const stateData = earlyStateBuffer
            ? earlyStateBuffer
            : await (earlyStatePromise || startEarlyStateFetch());
        setLoaderProgress(0.92, "Restoring game...");
        await emulator.restore_state(stateData);
        earlyStateBuffer = null; // allow GC of the large buffer
        sawGameUI = false;
        desktopSamples = 0;
        initialStateReady = true;
        setLoaderProgress(1, "Ready");
        if (loader) loader.classList.add("ready");
        if (startButton) {
            startButton.disabled = true;
            startButton.classList.add("hidden");
        }
        void emulator.run();
        void requestPersistentStorage();
    } catch (error) {
        console.error("initial state restore failed:", error);
        if (loaderText) loaderText.textContent = "Failed to load the game. Refresh to try again.";
    }
}

function onDownloadProgress(event) {
    const fileCount = Number(event && event.file_count) || 1;
    const fileIndex = Math.max(0, Number(event && event.file_index) || 0);
    const fileTotal = Number(event && event.total) || 0;
    const fileLoaded = Math.max(0, Number(event && event.loaded) || 0);
    const fraction = Math.max(0, Math.min(1, (fileIndex + (fileTotal ? fileLoaded / fileTotal : 0)) / fileCount));
    if (!fileTotal && loaderBar) loaderBar.classList.add("indeterminate");
    else if (loaderBar) loaderBar.classList.remove("indeterminate");
    setLoaderProgress(0.15 * fraction, "Loading " + ((event && event.file_name) || "resources") + "...");
}

function analyzeStrip() {
    const canvas = document.querySelector("#screen_container canvas");
    if (!canvas || !canvas.width || !canvas.height) return null;
    let context;
    try { context = canvas.getContext("2d"); } catch (error) { return null; }
    if (!context) return null;

    const stripHeight = Math.max(8, Math.round(canvas.height * 0.06));
    let image;
    try {
        image = context.getImageData(0, canvas.height - stripHeight, canvas.width, stripHeight);
    } catch (error) {
        return null;
    }

    const pixels = image.data;
    const colors = new Set();
    let gray = 0;
    let taskbarBlue = 0;
    for (let index = 0; index < pixels.length; index += 4) {
        const red = pixels[index];
        const green = pixels[index + 1];
        const blue = pixels[index + 2];
        colors.add(((red >> 3) << 10) | ((green >> 3) << 5) | (blue >> 3));
        if (Math.abs(red - green) < 14 && Math.abs(green - blue) < 14 && red >= 150 && red <= 235) gray++;
        if (blue >= 85 && blue > red * 1.35 && blue > green * 1.08) taskbarBlue++;
    }
    const pixelCount = pixels.length / 4;
    return {
        distinct: colors.size,
        grayFrac: gray / pixelCount,
        taskbarBlueFrac: taskbarBlue / pixelCount,
    };
}

function isDesktopLike(sample) {
    // Both editions return to the customized Windows desktop after exiting.
    // Detect the classic gray or saturated blue taskbar in its bottom strip.
    return sample !== null && (sample.grayFrac > 0.55 || sample.taskbarBlueFrac > 0.55);
}

function onGameExit() {
    if (exiting) return;
    exiting = true;
    // External navigation has been removed; stay on the local game page.
}

function onScreenSetSize(size) {
    if (exiting || !pollingStarted || !emulator || !emulator.is_running()) return;
    if (size[0] !== GAME_W || size[1] !== GAME_H) {
        if (resChangeTimeout) return;
        resChangeTimeout = setTimeout(function () {
            resChangeTimeout = null;
            if (!exiting && sawGameUI && isDesktopLike(analyzeStrip())) onGameExit();
        }, 500);
    } else if (resChangeTimeout) {
        clearTimeout(resChangeTimeout);
        resChangeTimeout = null;
    }
}

function sampleScreen() {
    if (exiting || !emulator || !emulator.is_running() || stateModalMode) return;
    const sample = analyzeStrip();
    if (!sample) return;
    if (sample.distinct > 150) {
        sawGameUI = true;
        desktopSamples = 0;
    }
    desktopSamples = isDesktopLike(sample) ? desktopSamples + 1 : 0;
    if (sawGameUI && desktopSamples >= 2) onGameExit();
}

function startBootGate() {
    setTimeout(function () {
        pollingStarted = true;
        sampleTimer = setInterval(sampleScreen, SAMPLE_INTERVAL);
    }, BOOT_GRACE_MS);
}

function clearNavAutoHideTimer() {
    if (navAutoHideTimer !== null) {
        clearTimeout(navAutoHideTimer);
        navAutoHideTimer = null;
    }
}

function startNavAutoHideTimer() {
    clearNavAutoHideTimer();
    if (exiting || stateModalMode) return;
    navAutoHideTimer = setTimeout(hideBottomNav, 4500);
}

function showBottomNav() {
    if (exiting || !bottomNav || !menuButton) return;
    bottomNav.classList.remove("lw-hidden");
    menuButton.classList.remove("lw-visible");
    menuButton.setAttribute("aria-hidden", "true");
    startNavAutoHideTimer();
}

function hideBottomNav() {
    clearNavAutoHideTimer();
    if (exiting || stateModalMode || !bottomNav || !menuButton) return;
    bottomNav.classList.add("lw-hidden");
    menuButton.classList.add("lw-visible");
    menuButton.setAttribute("aria-hidden", "false");
}

function isFullscreenActive() {
    return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
}

function updateFullscreenButton() {
    const active = isFullscreenActive();
    fullscreenPath.setAttribute("d", active ? COMPRESS_ICON_PATH : EXPAND_ICON_PATH);
    fullscreenButton.setAttribute("title", active ? "Exit fullscreen" : "Enter fullscreen");
    fullscreenButton.setAttribute("aria-label", active ? "Exit fullscreen" : "Enter fullscreen");
}

async function toggleFullscreen() {
    showBottomNav();
    try {
        if (isFullscreenActive()) {
            const exit = document.exitFullscreen || document.webkitExitFullscreen;
            if (exit) await exit.call(document);
        } else {
            const request = document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen;
            if (request) await request.call(document.documentElement);
        }
    } catch (error) {
        console.warn("fullscreen request failed:", error);
    }
    updateFullscreenButton();
}

function installNavigation() {
    bottomNav.addEventListener("mousemove", startNavAutoHideTimer, { passive: true });
    bottomNav.addEventListener("touchstart", startNavAutoHideTimer, { passive: true });
    bottomNav.addEventListener("click", startNavAutoHideTimer);
    menuButton.addEventListener("click", showBottomNav);
    fullscreenButton.addEventListener("click", function (event) {
        event.preventDefault();
        void toggleFullscreen();
    });
    audioButton.addEventListener("click", toggleAudio);
    saveStateButton.addEventListener("click", function () { openStateModal("save"); });
    loadStateButton.addEventListener("click", function () { openStateModal("load"); });
    backButton.addEventListener("click", function (event) {
        event.preventDefault();
        onGameExit();
    });

    document.addEventListener("fullscreenchange", function () {
        updateFullscreenButton();
        showBottomNav();
        setTimeout(function () { window.dispatchEvent(new Event("resize")); }, 80);
    });
    document.addEventListener("webkitfullscreenchange", updateFullscreenButton);
    updateFullscreenButton();
    updateAudioButton();
}

function installStateModal() {
    stateModalClose.addEventListener("click", closeStateModal);
    stateModalOverlay.addEventListener("click", function (event) {
        if (event.target === stateModalOverlay) closeStateModal();
    });
    saveToBrowserButton.addEventListener("click", function () { void saveStateToBrowser(); });
    exportStateButton.addEventListener("click", function () { void exportCurrentState(); });
    loadBrowserButton.addEventListener("click", function () { void loadBrowserState(); });
    importFileInput.addEventListener("change", async function () {
        const selectedImportFile = importFileInput.files && importFileInput.files[0]
            ? importFileInput.files[0]
            : null;
        if (!selectedImportFile || stateOperationBusy) return;
        try {
            setStateBusy(true, "Reading " + selectedImportFile.name + "...");
            const buffer = await selectedImportFile.arrayBuffer();
            setStateBusy(false);
            await restoreStateBuffer(buffer, selectedImportFile.name);
        } catch (error) {
            console.error("state import error:", error);
            stateStatus.textContent = "Import failed: " + (error.message || error);
            setStateBusy(false);
        } finally {
            importFileInput.value = "";
        }
    });

    document.addEventListener("keydown", function (event) {
        if (event.key !== "Escape" && event.key !== "Esc") return;
        if (stateModalMode) closeStateModal();
        else showBottomNav();
    }, true);
}

function startEmulator() {
    emulator = new V86({
        memory_size: 256 * 1024 * 1024,
        vga_memory_size: 16 * 1024 * 1024,
        bios: { url: "bios/seabios.bin" },
        vga_bios: { url: "bios/vgabios.bin" },
        wasm_path: "v86.wasm",
        screen_container: screenContainer,
        hda: {
            url: "./system/REDALERT2.img.zst",
            async: true,
            size: 2280652800,
            fixed_chunk_size: 1024 * 1024,
            use_parts: true,
        },
        acpi: false,
        disable_jit: false, // keep JIT on for host FPS
        // Guest networking disabled to prevent all external network requests.
        preserve_mac_from_state_image: false,
        mac_address_translation: false, // no net device; skip translation work
        preserve_fixed_proportions: true,
        boot_order: 0x213,
        disable_speaker: false,
        autostart: false,
    });
    applyAudioPreference();

    emulator.add_listener("download-progress", onDownloadProgress);
    emulator.add_listener("download-error", function (event) {
        console.error("download error:", event);
        if (loaderText) loaderText.textContent = "Download error - refresh to retry.";
    });
    emulator.add_listener("cpu-exception", function () { console.error("CPU exception"); });
    emulator.add_listener("emulator-loaded", restoreInitialState);
    emulator.add_listener("emulator-started", function () {
        if (startedOnce) return;
        startedOnce = true;
        sawGameUI = false;
        desktopSamples = 0;
        setLoaderProgress(1, "Ready");
        setTimeout(hideLoader, 120);
        startBootGate();
        applyAudioPreference();
        void resumeWebAudio();
        // Prefer a low-latency, non-smoothed canvas path when the browser allows it.
        try {
            const canvas = screenContainer && screenContainer.querySelector("canvas");
            if (canvas) {
                canvas.style.imageRendering = "pixelated";
                const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
                if (ctx) ctx.imageSmoothingEnabled = false;
            }
        } catch (_) {}
    });
    emulator.add_listener("screen-set-size", onScreenSetSize);
    emulator.add_listener("dac-enable", function () {
        console.info("Guest audio DAC enabled.");
    });
    emulator.add_listener("dac-disable", function () {
        console.info("Guest audio DAC disabled.");
    });
    emulator.add_listener("dac-send-data", function () {
        audioPacketCount++;
        if (audioPacketCount === 1) console.info("Guest Sound Blaster audio stream detected.");
    });
}

// Start the state download immediately so it overlaps V86 init / BIOS / WASM.
// Disk image parts are NOT prefetched — they load only when the guest reads them.
try {
    startEarlyStateFetch();
    startEarlyFirmwareWarm();
} catch (error) {
    console.warn("early startup fetch failed to start:", error);
}

document.addEventListener("DOMContentLoaded", function () {
    // Cache assets that were actually requested (state, bios, on-demand disk parts).
    if ("serviceWorker" in navigator) {
        navigator.serviceWorker.register("./sw.js").catch(function (err) {
            console.warn("Service worker registration failed:", err);
        });
    }

    try {
        startEarlyStateFetch();
        startEarlyFirmwareWarm();
    } catch (_) {}

    const editionSelector = document.getElementById("edition-selector");
    document.title = EDITION.label + " — Browser Edition";
    if (editionSelector) editionSelector.classList.add("hidden");
    // Navigation and save/load controls were intentionally removed from the UI.
    // Do not initialize handlers for elements that no longer exist.
    void cleanupAutomaticSaves();

    if (startButton) startButton.addEventListener("click", function () {
        if (!initialStateReady || !emulator) return;
        startButton.disabled = true;
        startButton.classList.add("hidden");
        if (loader) loader.classList.remove("ready");
        if (loaderText) loaderText.textContent = "Starting " + EDITION.label + "...";
        void emulator.run();
        void resumeWebAudio();
        void requestPersistentStorage();
    }, { once: true });

    if (loaderText && loaderText.textContent && loaderText.textContent.indexOf("Loading") === 0) {
        // Early state fetch is already updating the bar; leave it alone.
    } else {
        setLoaderProgress(0, "Preparing " + EDITION.label + "...");
    }
    startEmulator();

    // Browsers may suspend Web Audio until a trusted user gesture occurs.
    // Unlock on every page interaction, not only on the game's first start.
    function unlockAudioFromGesture() {
        audioEnabled = true;
        applyAudioPreference();
        resumeWebAudio();
    }
    ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "click", "keydown"].forEach(function (eventName) {
        document.addEventListener(eventName, unlockAudioFromGesture, { capture: true, passive: true });
    });
    document.addEventListener("visibilitychange", function () {
        if (!document.hidden) unlockAudioFromGesture();
    });

    screenContainer.addEventListener("mousedown", function () {
        void resumeWebAudio();
        const canvas = screenContainer.querySelector("canvas");
        if (canvas && canvas.requestPointerLock) {
            try { canvas.requestPointerLock(); } catch (error) { }
        }
    });
});
