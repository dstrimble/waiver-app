// Read-only client for MatTracker's roster: each member's rank and how often
// they train. The rank review page puts it beside Squarespace sign-ups.
//
// This is a different token from the one that sends waivers. That one may only
// create members; this one may only read the roster. Either can be set without
// the other, and the page works without this one - it just has no ranks.

const CACHE_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 15_000;

export function getRosterConfig() {
  const token = String(process.env.SPARTRACKER_ROSTER_TOKEN || "").trim();
  let url = String(process.env.SPARTRACKER_ROSTER_URL || "").trim();
  if (!url) {
    // MatTracker's address is already known from where waivers are sent.
    try {
      url = new URL("/api/roster", String(process.env.SPARTRACKER_WAIVER_URL || "").trim()).href;
    } catch {
      url = "";
    }
  }
  return { url, token, enabled: Boolean(url && token) };
}

async function fetchRoster(config) {
  const res = await fetch(config.url, {
    headers: { Authorization: `Bearer ${config.token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`MatTracker returned HTTP ${res.status}`);
  const body = await res.json();
  return Array.isArray(body?.members) ? body.members : [];
}

let cache = null;

/**
 * The roster, or why there is none. Never throws: sign-ups are still worth
 * showing when MatTracker is down or not connected.
 *
 * @returns {Promise<{configured: boolean, members: object[], fetchedAt?: string, error?: string}>}
 */
export async function getRoster({ refresh = false } = {}) {
  const config = getRosterConfig();
  if (!config.enabled) return { configured: false, members: [] };
  if (!refresh && cache && Date.now() - cache.fetchedAt < CACHE_MS) {
    return { configured: true, members: cache.members, fetchedAt: new Date(cache.fetchedAt).toISOString() };
  }
  try {
    cache = { members: await fetchRoster(config), fetchedAt: Date.now() };
    return { configured: true, members: cache.members, fetchedAt: new Date(cache.fetchedAt).toISOString() };
  } catch (err) {
    console.error("Failed to load the MatTracker roster:", err);
    return { configured: true, members: [], error: "Could not load ranks and attendance from MatTracker." };
  }
}

export function resetRosterCache() {
  cache = null;
}
