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

/** Where and with what a rank is sent: MatIQ's /api/rank/tip, on a token of its own. */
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

const BELTS = ["white", "blue", "purple", "brown", "black"];

/** Four tips to a belt; a black belt carries up to six degrees. */
export function tipsMax(belt) {
  return String(belt || "").toLowerCase() === "black" ? 6 : 4;
}

/** A belt and a count of tips that the belt can carry. */
export function isRank(rank) {
  return (
    Boolean(rank) &&
    BELTS.includes(rank.belt) &&
    Number.isInteger(rank.beltTips) &&
    rank.beltTips >= 0 &&
    rank.beltTips <= tipsMax(rank.belt)
  );
}

/**
 * The rank one step up: another tip, or from a full belt the next colour with
 * none. Null from the top, a black belt with every degree.
 */
export function nextRank({ belt, beltTips }) {
  if (beltTips < tipsMax(belt)) return { belt, beltTips: beltTips + 1 };
  const next = BELTS[BELTS.indexOf(belt) + 1];
  return next ? { belt: next, beltTips: 0 } : null;
}

const wire = (rank) => (rank ? { belt: rank.belt, belt_tips: rank.beltTips } : null);

/**
 * One rank change sent to MatIQ. Resolves to { ok, status, rank?, error? }:
 * status is what MatIQ said ("awarded", "undone"), or on a refusal
 * "rank_changed" / "at_most" / "nothing_to_undo" with the rank as MatIQ has
 * it, or "failed".
 */
async function sendRank(path, payload) {
  const config = getRankConfig();
  if (!config.enabled) return { ok: false, status: "off", error: "Changing ranks is not set up." };

  let res;
  let body = {};
  try {
    res = await fetch(new URL(path, config.url).href, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    body = await res.json().catch(() => ({}));
  } catch (err) {
    console.error("Failed to send a rank to MatIQ:", err);
    return { ok: false, status: "failed", error: "Could not reach MatIQ. Nothing was changed as far as we know; refresh to check." };
  }

  const rank = "belt" in body
    ? { member: body.member, name: body.name, belt: body.belt, beltTips: body.belt_tips, rankSince: body.rank_since || null }
    : null;
  // Either way the roster we are holding may now be out of date.
  if (res.ok || res.status === 409) cache = null;
  if (res.ok) return { ok: true, status: body.status, rank };
  if (res.status === 409) return { ok: false, status: body.status || "rank_changed", rank };
  if (res.status === 404 && body.detail === "No member by that name") {
    return { ok: false, status: "failed", error: "MatIQ has no member by that name." };
  }
  console.error(`MatIQ refused a rank change: HTTP ${res.status}`, body);
  return { ok: false, status: "failed", error: "MatIQ did not accept the change." };
}

/**
 * Move one member one step up in MatIQ, or give somebody with no rank there
 * their first.
 *
 * `from` is the rank the page was showing, null for none; `to` is the rank to
 * give. MatIQ changes it only while they still hold `from`, so a second click
 * or a stale page changes nothing.
 */
export function awardRank({ member, from, to, awardedBy }) {
  return sendRank("/api/rank/tip", { member, from: wire(from), to: wire(to), awarded_by: awardedBy || "" });
}

/**
 * Take back the last step this page gave a member. `from` is the rank they
 * hold now, the one the step gave; MatIQ puts back exactly what they had, and
 * only while they still hold `from`.
 */
export function undoRank({ member, from }) {
  return sendRank("/api/rank/undo", { member, from: wire(from) });
}

export function resetRosterCache() {
  cache = null;
}
