// Spotify Popout Resizer - restore-on-create + full-geometry reapply + safer save logic
// - Restores full geometry (left/top/width/height) immediately on create.
// - Reapplies full geometry on short retries to beat late page-driven moves.
// - Blocks saving transient sizes/positions until window/tab stabilizes.

const DEFAULT_GEOMETRY = { left: 1382, top: 946, width: 545, height: 94 };
const SAVE_DEBOUNCE_MS = 700;
const SAVE_BLOCK_MS = 2000; // block saves for this long after creation/restore
const REAPPLY_RETRIES_MS = [25, 75, 200, 500, 1000]; // reapply full geometry at these offsets

const creationTimes = new Map();      // windowId -> timestamp (ms)
const confirmedMiniPlayers = new Set(); // windowIds confirmed as Spotify MiniPlayer
const saveTimers = {};                // windowId -> timeoutId
const lastBounds = {};                // windowId -> last known bounds

// Seed default geometry only if nothing has been saved yet
function seedDefaultGeometry() {
  chrome.storage.local.get('spotify_geometry', (store) => {
    if (store && store.spotify_geometry) return;
    chrome.storage.local.set({ spotify_geometry: DEFAULT_GEOMETRY }, () => {
      if (chrome.runtime.lastError) {
        console.warn('[spotify-resizer] failed to seed default geometry:', chrome.runtime.lastError.message);
      } else {
        console.log('[spotify-resizer] seeded default spotify_geometry:', DEFAULT_GEOMETRY);
      }
    });
  });
}
seedDefaultGeometry();
chrome.runtime.onStartup.addListener(seedDefaultGeometry);

function nowTs() { return new Date().toISOString(); }

function safeChromeGetWindow(windowId, opts = {}) {
  return new Promise((resolve, reject) => {
    try {
      chrome.windows.get(windowId, opts, (w) => {
        if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
        else resolve(w);
      });
    } catch (e) {
      reject(e);
    }
  });
}

function safeChromeTabsQuery(query) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.query(query, (tabs) => resolve(tabs || []));
    } catch (e) {
      resolve([]);
    }
  });
}

async function logWindowInfo(label, windowId) {
  try {
    const w = await safeChromeGetWindow(windowId, { populate: true });
    const bounds = { left: w.left, top: w.top, width: w.width, height: w.height, state: w.state };
    const tabs = (w.tabs || []).slice(0, 6).map(t => ({ id: t.id, title: t.title, url: t.url }));
    console.log(`[spotify-resizer ${nowTs()}] ${label} window ${windowId} bounds:`, bounds, 'tabs:', tabs);
    lastBounds[windowId] = bounds;
    return { w, bounds, tabs };
  } catch (e) {
    console.warn(`[spotify-resizer ${nowTs()}] logWindowInfo error for ${windowId}:`, e && e.message);
    return null;
  }
}

function safeExecuteScript(tabId, func) {
  return new Promise((resolve) => {
    try {
      if (!chrome.scripting?.executeScript) {
        resolve(null);
        return;
      }

      chrome.scripting.executeScript(
        {
          target: { tabId },
          func
        },
        (results) => {
          const error = chrome.runtime.lastError;

          if (error) {
            console.debug(
              '[spotify-resizer] executeScript skipped:',
              error.message
            );
            resolve(null);
            return;
          }

          resolve(results?.[0]?.result ?? null);
        }
      );
    } catch (error) {
      console.debug(
        '[spotify-resizer] executeScript exception:',
        error?.message || error
      );
      resolve(null);
    }
  });
}

async function tabIsSpotifyMiniPlayer(tab) {
  try {
    if (!tab?.id || !tab.url) return false;

    if (!tab.url.startsWith('https://open.spotify.com/')) {
      return false;
    }

    const title = await safeExecuteScript(
      tab.id,
      () => document?.title || null
    );

    const resolved = title || tab.title || null;
    return String(resolved).trim() === 'Spotify MiniPlayer';
  } catch {
    return false;
  }
}

// Restore full geometry immediately and schedule full reapply attempts.
// Also update creationTimes to block immediate saves after restore.
async function restoreFromStorageToWindow(windowId) {
  try {
    chrome.storage.local.get('spotify_geometry', async (store) => {
      const geom = (store && store.spotify_geometry) ? store.spotify_geometry : DEFAULT_GEOMETRY;

      await logWindowInfo('restore-before', windowId);

      // Ensure this window actually contains a Spotify MiniPlayer popout (DOM title check)
      try {
        const tabs = await safeChromeTabsQuery({ windowId });
        // require exactly one tab and that tab's DOM title equals Spotify MiniPlayer
        if (!tabs || tabs.length !== 1) {
          console.debug('[spotify-resizer] restore skipped (window does not have exactly one tab):', windowId, tabs && tabs.length);
          return;
        }
        const candidate = tabs[0];
        const isMini = await tabIsSpotifyMiniPlayer(candidate);
        if (!isMini) {
          console.debug('[spotify-resizer] restore skipped (tab title not Spotify MiniPlayer) window:', windowId);
          return;
        }
        confirmedMiniPlayers.add(windowId);
      } catch (e) {
        console.warn('[spotify-resizer] error verifying tab title before restore:', e && e.message);
        return;
      }

      // Primary apply full geometry
      try {
        chrome.windows.update(windowId, {
          left: geom.left,
          top: geom.top,
          width: geom.width,
          height: geom.height
        }, async () => {
          await logWindowInfo('restore-after', windowId);
          console.log(`[spotify-resizer ${nowTs()}] restore-from-storage applied for window ${windowId} usedGeom:`, geom);
        });
      } catch (e) {
        console.warn('[spotify-resizer] windows.update failed in restoreFromStorageToWindow:', e && e.message);
      }

      // Mark as just-restored so saves are blocked briefly
      try { creationTimes.set(windowId, Date.now()); } catch (e) {}

      // Schedule full-geometry reapply retries (to beat late moves)
      for (const ms of REAPPLY_RETRIES_MS) {
        setTimeout(async () => {
          try {
            // Confirm window exists
            await safeChromeGetWindow(windowId, {});
            chrome.windows.update(windowId, {
              left: geom.left,
              top: geom.top,
              width: geom.width,
              height: geom.height
            }, async () => {
              console.log(`[spotify-resizer ${nowTs()}] re-applied full geom after ${ms}ms for window ${windowId}`);
              await logWindowInfo(`reapply-after-${ms}ms`, windowId);
            });
          } catch (e) {
            // window may have been closed or update failed; ignore
          }
        }, ms);
      }
    });
  } catch (e) {
    console.warn('[spotify-resizer] restoreFromStorageToWindow error:', e && e.message);
  }
}

// Debounced, safeguarded save
async function scheduleSaveGeometry(windowId) {
  try {
    if (saveTimers[windowId]) clearTimeout(saveTimers[windowId]);
  } catch (e) {}

  saveTimers[windowId] = setTimeout(async () => {
    try {
      // Block if recently created/restored
      const createdAt = creationTimes.get(windowId);
      if (createdAt && (Date.now() - createdAt) < SAVE_BLOCK_MS) {
        console.debug('[spotify-resizer] skipping save (recently created/restored) for window', windowId);
        delete saveTimers[windowId];
        return;
      }

      const tabs = await safeChromeTabsQuery({ windowId });
      if (!tabs || tabs.length === 0) return;
      // require exactly one tab and verify its DOM title equals Spotify MiniPlayer
      if (tabs.length !== 1) {
        console.debug('[spotify-resizer] skipping save (window not single-tab) for window', windowId);
        return;
      }
      const onlyTab = tabs[0];
      if (onlyTab.status && onlyTab.status !== 'complete') {
        console.debug('[spotify-resizer] skipping save (tab not complete) for window', windowId, 'status:', onlyTab.status);
        return;
      }
      const isMini = await tabIsSpotifyMiniPlayer(onlyTab);
      if (!isMini) {
        console.debug('[spotify-resizer] skipping save (tab DOM title not Spotify MiniPlayer) for window', windowId);
        return;
      }

      const win = await safeChromeGetWindow(windowId, {});
      const geom = { left: win.left, top: win.top, width: win.width, height: win.height };

      if (geom.width < 120 || geom.height < 30 || geom.width > 2000 || geom.height > 1400) {
        console.warn('[spotify-resizer] ignoring invalid geometry for save:', geom);
        return;
      }

      chrome.storage.local.set({ spotify_geometry: geom }, () => {
        if (chrome.runtime.lastError) {
          console.warn('[spotify-resizer] storage set failed:', chrome.runtime.lastError.message);
        } else {
          console.log('[spotify-resizer] Saved Spotify popout geometry:', geom);
        }
      });
    } catch (e) {
      console.warn('[spotify-resizer] scheduleSaveGeometry error:', e && e.message);
    } finally {
      delete saveTimers[windowId];
    }
  }, SAVE_DEBOUNCE_MS);
}

function applyStoredGeomToWindow(windowId, reason) {
  chrome.storage.local.get('spotify_geometry', (store) => {
    const geom = (store && store.spotify_geometry) ? store.spotify_geometry : DEFAULT_GEOMETRY;
    chrome.windows.update(windowId, {
      left: geom.left,
      top: geom.top,
      width: geom.width,
      height: geom.height
    }, () => {
      try { creationTimes.set(windowId, Date.now()); } catch (e) {}
      console.log(`[spotify-resizer ${nowTs()}] ${reason} re-applied full geom for window ${windowId} geom:`, geom);
    });
    // Schedule additional retries to beat any late Spotify-driven resize
    for (const ms of REAPPLY_RETRIES_MS) {
      setTimeout(() => {
        try {
          chrome.windows.update(windowId, {
            left: geom.left,
            top: geom.top,
            width: geom.width,
            height: geom.height
          }, () => {
            console.log(`[spotify-resizer ${nowTs()}] ${reason} retry+${ms}ms re-applied full geom for window ${windowId}`);
          });
        } catch (e) {}
      }, ms);
    }
  });
}

// Events
chrome.windows.onCreated.addListener((win) => {
  try { creationTimes.set(win.id, Date.now()); } catch (e) {}
  console.log(`[spotify-resizer ${nowTs()}] onCreated window ${win && win.id}`);
  // Always restore immediately (even if tab is about:blank)
  restoreFromStorageToWindow(win.id);
});

chrome.windows.onBoundsChanged.addListener(async (winOrId) => {
  const windowId = (typeof winOrId === 'object' && winOrId.id) ? winOrId.id : winOrId;

  // If this is a confirmed MiniPlayer within the stabilization window, immediately
  // push geometry back inline (bare update, no retries, no cascade) to counter Spotify's startup resize.
  const createdAt = creationTimes.get(windowId);
  if (confirmedMiniPlayers.has(windowId) && createdAt && (Date.now() - createdAt) < SAVE_BLOCK_MS) {
    chrome.storage.local.get('spotify_geometry', (store) => {
      const geom = (store && store.spotify_geometry) ? store.spotify_geometry : DEFAULT_GEOMETRY;
      chrome.windows.update(windowId, { left: geom.left, top: geom.top, width: geom.width, height: geom.height }, () => {
        console.debug(`[spotify-resizer ${nowTs()}] onBoundsChanged counter-force applied for window ${windowId}`);
      });
    });
    return;
  }

  try {
    const prev = lastBounds[windowId] || null;
    const currWin = await safeChromeGetWindow(windowId, { populate: true });
    const currBounds = { left: currWin.left, top: currWin.top, width: currWin.width, height: currWin.height, state: currWin.state };
    const tabs = (currWin.tabs || []).slice(0, 6).map(t => ({ id: t.id, title: t.title, url: t.url }));
    console.log(`[spotify-resizer ${nowTs()}] onBoundsChanged window ${windowId} prev:`, prev, 'curr:', currBounds, 'tabs:', tabs);
    lastBounds[windowId] = currBounds;
    scheduleSaveGeometry(windowId);
  } catch (e) {
    console.warn(`[spotify-resizer ${nowTs()}] onBoundsChanged handler error for ${windowId}:`, e && e.message);
  }
});

chrome.windows.onRemoved.addListener((windowId) => {
  if (creationTimes.has(windowId)) creationTimes.delete(windowId);
  confirmedMiniPlayers.delete(windowId);
  if (saveTimers[windowId]) { try { clearTimeout(saveTimers[windowId]); } catch (e) {} delete saveTimers[windowId]; }
  if (lastBounds[windowId]) delete lastBounds[windowId];
  console.log(`[spotify-resizer ${nowTs()}] window removed ${windowId}`);
});

// Tab events: watch for title change to 'Spotify MiniPlayer' (the reliable signal the player has loaded)
// and also guard status:complete events with a DOM title check.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  try {
    if (changeInfo.status || changeInfo.url || changeInfo.title) {
      console.log(`[spotify-resizer ${nowTs()}] tab.onUpdated id:${tabId} status:${changeInfo.status || ''} url:${changeInfo.url || ''} title:${changeInfo.title || ''} windowId:${tab.windowId}`);

      // Title changed to exactly 'Spotify MiniPlayer' — this is the definitive load signal
      if (changeInfo.title === 'Spotify MiniPlayer' && tab.windowId) {
        console.log(`[spotify-resizer ${nowTs()}] MiniPlayer title detected on tab ${tabId}, restoring geometry for window ${tab.windowId}`);
        confirmedMiniPlayers.add(tab.windowId);
        applyStoredGeomToWindow(tab.windowId, 'title-detected');
        return;
      }

      if (changeInfo.status === 'complete' && tab.windowId) {
        // Only reapply if the tab's current DOM title is already 'Spotify MiniPlayer'
        setTimeout(async () => {
          try {
            const isMini = await tabIsSpotifyMiniPlayer(tab);
            if (!isMini) return;
            confirmedMiniPlayers.add(tab.windowId);
            applyStoredGeomToWindow(tab.windowId, 'tab-complete');
          } catch (e) {}
        }, 250);
      }
    }
  } catch (e) {}
});

chrome.tabs.onCreated.addListener((tab) => {
  console.log(`[spotify-resizer ${nowTs()}] tab.onCreated id:${tab.id} url:${tab.url} windowId:${tab.windowId}`);
});
chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  console.log(`[spotify-resizer ${nowTs()}] tab.onRemoved id:${tabId} windowId:${removeInfo.windowId}`);
});

chrome.runtime.onInstalled.addListener(seedDefaultGeometry);
