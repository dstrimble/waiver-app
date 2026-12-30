import { getOrders, isSquarespaceConfigured } from "./squarespace.js";
import { buildMemberStats } from "./memberStats.js";
import { loadMemberNotes } from "./memberNotes.js";
import { buildSalesStats } from "./salesStats.js";
import { buildConversionStats, loadWaiverSigners } from "./conversionStats.js";
import { getRankConfig, getRoster } from "./matTrackerRoster.js";
import { buildRankReview } from "./rankReview.js";

// Both views read the same cached order pull, so opening one page after the
// other costs no extra Squarespace requests.

/** Members and sales, for the membership page. */
export async function getMembersAndSales({ refresh = false } = {}) {
  if (!isSquarespaceConfigured()) return { configured: false };
  const [{ orders, failedOrders, fetchedAt }, notes] = await Promise.all([
    getOrders({ refresh }),
    loadMemberNotes(),
  ]);
  const members = buildMemberStats(orders, { failedOrders });
  return {
    configured: true,
    fetchedAt: new Date(fetchedAt).toISOString(),
    // Notes are the gym's own, read fresh each time rather than cached with the orders.
    members: {
      ...members,
      current: members.current.map((member) => ({ ...member, note: notes.get(member.email) || "" })),
    },
    sales: buildSalesStats(orders),
  };
}

/** How many waiver signers became members, for the waiver page. No member list. */
export async function getConversion({ refresh = false } = {}) {
  if (!isSquarespaceConfigured()) return { configured: false };
  const [{ orders, fetchedAt }, signers] = await Promise.all([
    getOrders({ refresh }),
    loadWaiverSigners(),
  ]);
  return {
    configured: true,
    fetchedAt: new Date(fetchedAt).toISOString(),
    conversion: buildConversionStats(signers, orders),
  };
}

/** Rank review sign-ups with each person's rank and attendance, for the rank review page. */
export async function getRankReview({ refresh = false } = {}) {
  if (!isSquarespaceConfigured()) return { configured: false };
  const [{ orders, fetchedAt }, roster] = await Promise.all([
    getOrders({ refresh }),
    getRoster({ refresh }),
  ]);
  return {
    configured: true,
    fetchedAt: new Date(fetchedAt).toISOString(),
    matTracker: {
      configured: roster.configured,
      fetchedAt: roster.fetchedAt,
      error: roster.error,
      canAwardTips: roster.configured && getRankConfig().enabled,
    },
    events: buildRankReview(orders, roster.members),
  };
}
