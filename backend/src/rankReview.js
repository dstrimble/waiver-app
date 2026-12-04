// Who signed up for each rank review on Squarespace, with the rank they hold
// now and how much they have trained, from MatIQ.
//
// A rank review is any product with "Rank Review" in its name - the same rule
// the sales chart uses for events. Each differently named product is its own
// review ("Rank Review - December"), listed newest first.
import { findMembers } from "./memberMatch.js";

const RANK_REVIEW = /rank review/i;

// MatIQ's belts, lowest first.
const BELTS = ["white", "blue", "purple", "brown", "black"];
const NO_RANK = BELTS.length * 100;
const UNKNOWN = NO_RANK + 1;
const COUNTS = { no: 0, zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };

/** A member's place in the rank order: belt first, then stripes or degrees. */
function rankOrder(member) {
  const belt = BELTS.indexOf(String(member.belt || "").toLowerCase());
  return belt < 0 ? NO_RANK : belt * 100 + (member.beltTips || 0);
}

/**
 * The rank somebody typed on the sign-up form, as a place in the rank order,
 * or null when the form did not ask or the answer names no belt.
 *
 * The answer is free text: "Blue belt. 4 tips", "Purple 0", "Blue one tip",
 * "White belt no tips", "Jennifer - blue 1 tips". Only a question about belt
 * or rank is read, so a student called Brown is not taken for a brown belt.
 */
export function formRankOrder(answers = []) {
  for (const answer of answers) {
    if (!/belt|rank/i.test(answer.label || "")) continue;
    const text = String(answer.value || "").toLowerCase();
    const belt = BELTS.findIndex((colour) => new RegExp(`\\b${colour}\\b`).test(text));
    if (belt < 0) continue;
    const digit = /\b(\d)\b/.exec(text);
    const word = /\b(no|zero|one|two|three|four|five|six)\b/.exec(text);
    return belt * 100 + (digit ? Number(digit[1]) : word ? COUNTS[word[1]] : 0);
  }
  return null;
}

/** The rank typed on the form as { belt, beltTips }, tips held to what the belt carries; or null. */
export function formRank(answers = []) {
  const order = formRankOrder(answers);
  if (order == null) return null;
  const belt = BELTS[Math.floor(order / 100)];
  return { belt, beltTips: Math.min(order % 100, belt === "black" ? 6 : 4) };
}

/** Lowest rank first; then people with no rank on file; by name within a rank. */
function byRank(a, b) {
  return rankOrder(a) - rankOrder(b) || a.name.localeCompare(b.name);
}

/**
 * Where a sign-up sorts: by the rank on its form; failing that by its
 * lowest-ranked member in MatIQ; and last when neither gives a rank.
 */
function signupOrder(signup) {
  if (signup.formRankOrder != null) return signup.formRankOrder;
  return signup.members.length ? rankOrder(signup.members[0]) : UNKNOWN;
}

// A step can be taken back from the page for this long. It is for the slip
// noticed while working down the list, not for changing last month's review.
const UNDO_HOURS = 24;

/** The step the page last gave them, if it is recent: { at, from } - from is null for no rank. */
function recentStep(row, now) {
  const step = row.review_step;
  const at = step ? new Date(step.at).getTime() : NaN;
  if (Number.isNaN(at) || now - at > UNDO_HOURS * 3600 * 1000) return null;
  return {
    at: step.at,
    from: step.from?.belt ? { belt: step.from.belt, beltTips: step.from.belt_tips ?? 0 } : null,
  };
}

function toMember(row, now = Date.now()) {
  return {
    // MatIQ's key for them: what a tip is sent against.
    member: row.member || null,
    name: row.name || "",
    belt: row.belt || null,
    beltTips: row.belt_tips ?? null,
    rankOrder: rankOrder({ belt: row.belt, beltTips: row.belt_tips }),
    rankSince: row.rank_since || null,
    classesSinceRank: row.classes_since_rank ?? null,
    classes30Days: row.classes_30_days ?? 0,
    classes90Days: row.classes_90_days ?? 0,
    classesTotal: row.classes_total ?? 0,
    lastClass: row.last_class || null,
    // Set when the page stepped them up lately, so the page can offer to undo it.
    undo: recentStep(row, now),
  };
}

/**
 * One row for each person a sign-up may be for, in rank order: the rank on the
 * sign-up form when there is one, the member's rank in MatIQ otherwise.
 * The page sorts its rows the same way, from the same two numbers.
 */
export function rankReviewRows(event) {
  const rows = event.signups.flatMap((signup) =>
    (signup.members.length ? signup.members : [null]).map((member, index) => ({ signup, member, index }))
  );
  const order = (row) => row.signup.formRankOrder ?? row.member?.rankOrder ?? UNKNOWN;
  // The sort is stable, so rows of the same rank keep the sign-ups' name order.
  return rows.sort((a, b) => order(a) - order(b));
}

export function buildRankReview(orders, roster = []) {
  const byProduct = new Map();
  for (const order of orders) {
    // A refunded sign-up is somebody who is not coming.
    if (order.paymentState !== "PAID") continue;
    for (const item of order.items) {
      if (!RANK_REVIEW.test(item.product || "")) continue;
      const { members, matchedBy } = findMembers(order, item, roster);
      const signups = byProduct.get(item.product) || [];
      signups.push({
        id: `${order.id}:${signups.length}`,
        name: order.name,
        email: order.email,
        signedUpAt: order.createdOn,
        quantity: item.quantity,
        paid: item.paid,
        answers: item.answers || [],
        formRankOrder: formRankOrder(item.answers),
        // What a first rank in MatIQ is worked out from, for somebody with none there.
        formRank: formRank(item.answers),
        matchedBy,
        members: members.map((m) => toMember(m)).sort(byRank),
      });
      byProduct.set(item.product, signups);
    }
  }

  const events = [...byProduct].map(([product, signups]) => {
    // The order the review runs in: white belts up to black belts.
    signups.sort(
      (a, b) =>
        signupOrder(a) - signupOrder(b) || (a.name || a.email).localeCompare(b.name || b.email)
    );
    const dates = signups.map((s) => s.signedUpAt).sort();
    return {
      product,
      firstSignupAt: dates[0],
      lastSignupAt: dates[dates.length - 1],
      places: signups.reduce((n, s) => n + s.quantity, 0),
      found: signups.filter((s) => s.members.length).length,
      signups,
    };
  });
  events.sort((a, b) => b.lastSignupAt.localeCompare(a.lastSignupAt));
  return events;
}
