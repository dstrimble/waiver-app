// Read-only client for MatIQ's roster: each member's rank and how often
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
    // MatIQ's address is already known from where waivers are sent.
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
  if (!res.ok) throw new Error(`MatIQ returned HTTP ${res.status}`);
  const body = await res.json();
  return Array.isArray(body?.members) ? body.members : [];
}

let cache = null;

/**
 * The roster, or why there is none. Never throws: sign-ups are still worth
 * showing when MatIQ is down or not connected.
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
    console.error("Failed to load the MatIQ roster:", err);
    return { configured: true, members: [], error: "Could not load ranks and attendance from MatIQ." };
  }
}

/** Where and with what a tip is sent: MatIQ's /api/rank/tip, on a token of its own. */
export function getRankConfig() {
  const token = String(process.env.SPARTRACKER_RANK_TOKEN || "").trim();
  let url = String(process.env.SPARTRACKER_RANK_URL || "").trim();
  if (!url) {
    try {
      url = new URL("/api/rank/tip", getRosterConfig().url).href;
    } catch {
      url = "";
    }
  }
  return { url, token, enabled: Boolean(url && token) };
}

/** Four tips to a belt; a black belt carries up to six degrees. */
export function tipsMax(belt) {
  return String(belt || "").toLowerCase() === "black" ? 6 : 4;
}

/**
 * Give one member one more tip in MatIQ.
 *
 * MatIQ adds it only to the rank named here - the one the page was showing -
 * so a second click or a stale page changes nothing. Resolves to
 * { ok, status, rank?, error? }: status is "awarded", or "rank_changed" /
 * "at_most" with the rank as MatIQ has it, or "failed".
 */
export async function awardTip({ member, belt, beltTips, awardedBy }) {
  const config = getRankConfig();
  if (!config.enabled) return { ok: false, status: "off", error: "Awarding tips is not set up." };

  let res;
  let body = {};
  try {
    res = await fetch(config.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ member, from: { belt, belt_tips: beltTips }, awarded_by: awardedBy || "" }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    body = await res.json().catch(() => ({}));
  } catch (err) {
    console.error("Failed to send a tip to MatIQ:", err);
    return { ok: false, status: "failed", error: "Could not reach MatIQ. Nothing was changed as far as we know; refresh to check." };
  }

  const rank = body.belt
    ? { member: body.member, name: body.name, belt: body.belt, beltTips: body.belt_tips, rankSince: body.rank_since || null }
    : null;
  // Either way the roster we are holding may now be out of date.
  if (res.ok || res.status === 409) cache = null;
  if (res.ok) return { ok: true, status: "awarded", rank };
  if (res.status === 409) return { ok: false, status: body.status || "rank_changed", rank };
  if (res.status === 404) return { ok: false, status: "failed", error: "MatIQ has no member by that name." };
  console.error(`MatIQ refused a tip: HTTP ${res.status}`, body);
  return { ok: false, status: "failed", error: "MatIQ did not accept the tip." };
}

export function resetRosterCache() {
  cache = null;
}
