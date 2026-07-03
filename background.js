// Service worker: owns the on/off state and swaps the toolbar icon to match —
// the green CSS3 shield when the inspector is on, grey when off.
//
// We switch between pre-rendered PNGs with setIcon({path}) rather than drawing on
// an OffscreenCanvas at runtime: path-based icons are reliable in the service
// worker, where worker-canvas text rendering can fail silently.

function iconPaths(on) {
  const p = on ? "icons/icon-on-" : "icons/icon-";
  return { 16: `${p}16.png`, 32: `${p}32.png`, 48: `${p}48.png`, 128: `${p}128.png` };
}

// Swap the icon for one tab (state is per-tab). A missing tab just throws — ignore.
async function setIconState(tabId, on) {
  try {
    await chrome.action.setIcon({ tabId, path: iconPaths(on) });
  } catch (e) {
    /* tab closed or not scriptable */
  }
}

// Tell the active tab to flip state, then swap its icon to match.
async function toggle(tab) {
  if (!tab || !tab.id) return;
  // Ignore pages we can't inject into (chrome://, the web store, etc.)
  if (!/^https?:|^file:/.test(tab.url || "")) return;

  let response;
  try {
    response = await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE" });
  } catch (e) {
    // Content script not present (e.g. tab loaded before install). Inject it, then retry.
    try {
      await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["content.css"] });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
      response = await chrome.tabs.sendMessage(tab.id, { type: "TOGGLE" });
    } catch (err) {
      console.warn("Quick CSS: cannot inject into this page.", err);
      return;
    }
  }
  if (response) await setIconState(tab.id, response.on);
}

chrome.action.onClicked.addListener(toggle);

// The content script toggles itself on the Right Alt + I shortcut and reports the
// new state here so the toolbar icon stays in sync.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === "STATE" && sender.tab) setIconState(sender.tab.id, msg.on);
});

// Reset to the grey icon when a tab navigates away (the inspector resets on reload).
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") setIconState(tabId, false);
});
