import fs from "fs";
import path from "path";
import os from "os";
import ini from "ini";
import lz4js from "lz4js";

interface FirefoxTab {
  entries: { url: string; title?: string }[];
  index: number; // 1-based index of active entry
}

interface FirefoxWindow {
  tabs: FirefoxTab[];
  selected?: number; // 1-based index of the active tab in this window
  isPrivate?: boolean;
}

interface FirefoxSession {
  windows: FirefoxWindow[];
  selectedWindow?: number; // 1-based index of the focused window
}

/** macOS reports Firefox's process name in lowercase, unlike Chrome's and Safari's. */
export function isFirefox(appName: string): boolean {
  return appName.toLowerCase() === "firefox";
}

/**
 * Whether to try Firefox's session store when no browser was read directly.
 *
 * Only when the app in use is unknown, because detection failed or Raycast itself was
 * in front. With any other app in front, Firefox's tab would be an unrelated page.
 */
export function shouldTryFirefoxSession(frontmostApp: string | null): boolean {
  return !frontmostApp || frontmostApp === "Raycast";
}

/**
 * Resolve candidate profile directories from profiles.ini, best guess first.
 *
 * `[Install<hash>]` sections point at the profile Firefox is actually using and are
 * the most reliable signal, so they take precedence over `Profile*.Default=1` — a
 * profile can be flagged default yet never have been launched, in which case it has
 * no session store at all.
 */
export function getProfileCandidates(firefoxDir: string): string[] {
  const profilesIniPath = path.join(firefoxDir, "profiles.ini");

  if (!fs.existsSync(profilesIniPath)) {
    console.log("Firefox profiles.ini not found");
    return [];
  }

  const profilesData = ini.parse(fs.readFileSync(profilesIniPath, "utf-8"));
  const resolve = (p: string, isRelative: unknown) =>
    isRelative === "1" || isRelative === 1 ? path.join(firefoxDir, p) : p;

  const preferred: string[] = [];
  const fallback: string[] = [];

  for (const key in profilesData) {
    const section = profilesData[key];

    if (key.startsWith("Install") && section.Default) {
      const resolved = path.isAbsolute(section.Default)
        ? section.Default
        : path.join(firefoxDir, section.Default);
      preferred.unshift(resolved);
    } else if (key.startsWith("Profile") && section.Path) {
      const resolved = resolve(section.Path, section.IsRelative);
      if (section.Default === "1" || section.Default === 1) {
        preferred.push(resolved);
      } else {
        fallback.push(resolved);
      }
    }
  }

  return [...preferred, ...fallback];
}

/**
 * Locate the most recently written session store among the candidate profiles.
 *
 * A crash can leave a stale store behind in another profile, so the first one found
 * isn't necessarily the one in use. Ties keep the order of `getProfileCandidates`.
 */
export function findRecoveryFile(firefoxDir: string): string | null {
  const stores = getProfileCandidates(firefoxDir)
    .filter(Boolean)
    .map((profile) =>
      path.join(profile, "sessionstore-backups", "recovery.jsonlz4"),
    )
    .filter((file) => fs.existsSync(file))
    .map((file) => ({ file, modified: fs.statSync(file).mtimeMs }));

  stores.sort((a, b) => b.modified - a.modified);
  return stores[0]?.file ?? null;
}

/**
 * Decode a Mozilla `jsonlz4` file.
 *
 * The layout is an 8-byte `mozLz40\0` magic, a little-endian uint32 giving the
 * decompressed size, then a raw LZ4 *block*. It is not an LZ4 *frame*, so it has to
 * be decoded with `decompressBlock` into a correctly sized buffer rather than with
 * the frame-level `decompress`.
 */
export function readSessionStore(recoveryPath: string): FirefoxSession | null {
  const fileBuffer = fs.readFileSync(recoveryPath);

  if (fileBuffer.subarray(0, 8).toString("utf8") !== "mozLz40\0") {
    console.log("Invalid magic header in recovery.jsonlz4");
    return null;
  }

  const decompressedSize = fileBuffer.readUInt32LE(8);
  const compressed = fileBuffer.subarray(12);
  const decompressed = new Uint8Array(decompressedSize);

  lz4js.decompressBlock(compressed, decompressed, 0, compressed.length, 0);

  return JSON.parse(Buffer.from(decompressed).toString("utf8"));
}

/**
 * The focused window, or null if there is none or it is private.
 *
 * `selectedWindow` is 1-based; the first window is used when it is absent. Firefox
 * does not write private windows to the session store, so the private check is a
 * safeguard: a fork that did must not leak those URLs into a public reading log.
 */
function getFocusedWindow(session: FirefoxSession): FirefoxWindow | null {
  const index = (session.selectedWindow || 1) - 1;
  const window = session.windows[index] ?? session.windows[0];
  return window && !window.isPrivate ? window : null;
}

/**
 * Collect the current URL of every open tab in the focused window.
 *
 * Other windows are left out because the window commands promise "all open tabs in
 * the active window". Closed tabs (`_closedTabs`) are ignored.
 */
export function extractTabUrls(session: FirefoxSession): string[] {
  const urls: string[] = [];

  for (const tab of getFocusedWindow(session)?.tabs ?? []) {
    // tab.entries is history for that tab; tab.index is the current position (1-based).
    const entry = tab.entries?.[(tab.index || 1) - 1];
    if (entry?.url) urls.push(entry.url);
  }

  return urls;
}

export function getFirefoxTabs(): string[] {
  try {
    const firefoxDir = path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "Firefox",
    );

    const recoveryPath = findRecoveryFile(firefoxDir);
    if (!recoveryPath) {
      console.log("recovery.jsonlz4 not found in any Firefox profile");
      return [];
    }

    const session = readSessionStore(recoveryPath);
    if (!session) return [];

    return extractTabUrls(session);
  } catch (e) {
    console.error("Error reading Firefox session:", e);
    return [];
  }
}

/**
 * The URL of the currently-focused tab within a session.
 *
 * `window.selected` (1-based) is the active tab within the focused window.
 * Private windows are never returned.
 */
export function getActiveTabUrl(session: FirefoxSession): string | null {
  const window = getFocusedWindow(session);
  if (!window) return null;

  const tab = window.tabs[(window.selected || 1) - 1];
  const entry = tab?.entries?.[(tab.index || 1) - 1];
  return entry?.url ?? null;
}

/**
 * The active tab's URL, read from the on-disk session store.
 *
 * Firefox exposes no AppleScript API for reading the active tab, so the session
 * store is the only way to get it without a browser add-on. It is flushed to disk
 * periodically (~every 15s and on navigation), so a tab opened in the last few
 * seconds may not appear yet — this is the best available for Firefox.
 */
export function getFirefoxActiveUrl(): string | null {
  try {
    const firefoxDir = path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "Firefox",
    );

    const recoveryPath = findRecoveryFile(firefoxDir);
    if (!recoveryPath) return null;

    const session = readSessionStore(recoveryPath);
    if (!session) return null;

    return getActiveTabUrl(session);
  } catch (e) {
    console.error("Error reading Firefox active tab:", e);
    return null;
  }
}
