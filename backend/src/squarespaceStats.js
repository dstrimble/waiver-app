import { getOrders, isSquarespaceConfigured } from "./squarespace.js";
import { buildMemberStats } from "./memberStats.js";
import { loadMemberNotes } from "./memberNotes.js";
import { canSendPaymentEmail, loadPaymentEmailDates, paymentEmailDraft } from "./memberPaymentEmails.js";
import { buildSalesStats } from "./salesStats.js";
import { buildConversionStats, loadWaiverSigners } from "./conversionStats.js";
import { getRankConfig, getRoster } from "./matTrackerRoster.js";
import { buildRankReview } from "./rankReview.js";

// Both views read the same cached order pull, so opening one page after the
// other costs no extra Squarespace requests.

/** Members and sales, for the membership page. */
export async function getMembersAndSales({ refresh = false } = {}) {
  if (!isSquarespaceConfigured()) return { configured: false };
  const [{ orders, failedOrders, fetchedAt }, notes, emailed] = await Promise.all([
    getOrders({ refresh }),
    loadMemberNotes(),
    loadPaymentEmailDates(),
  ]);
  const members = buildMemberStats(orders, { failedOrders });
  return {
    configured: true,
    fetchedAt: new Date(fetchedAt).toISOString(),
    // Notes are the gym's own, read fresh each time rather than cached with the orders.
    members: {
      ...members,
      current: members.current.map((member) => ({
        ...member,
        note: notes.get(member.email) || "",
        paymentEmailSentAt: emailed.get(member.email) || null,
      })),
    },
    // The draft a payment email starts from, or null when this server cannot send mail.
    paymentEmail: canSendPaymentEmail() ? paymentEmailDraft() : null,
    sales: buildSalesStats(orders),
  };
}

/**
 * Whether a member's payment is failed or overdue right now, going by the
 * orders already loaded: who the payment email may be sent to.
 */
export async function isPaymentOverdue(email) {
  if (!isSquarespaceConfigured()) return false;
  const { orders, failedOrders } = await getOrders();
  const member = buildMemberStats(orders, { failedOrders }).current.find((m) => m.email === email);
  return Boolean(member && (member.paymentFailedAt || member.renewalOverdue));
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
