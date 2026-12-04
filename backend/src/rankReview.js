// Who signed up for each rank review on Squarespace, with the rank they hold
// now and how much they have trained, from MatTracker.
//
// A rank review is any product with "Rank Review" in its name - the same rule
// the sales chart uses for events. Each differently named product is its own
// review ("Rank Review - December"), listed newest first.
const RANK_REVIEW = /rank review/i;

// MatTracker's belts, lowest first.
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

/** Lowest rank first; then people with no rank on file; by name within a rank. */
function byRank(a, b) {
  return rankOrder(a) - rankOrder(b) || a.name.localeCompare(b.name);
}

/**
 * Where a sign-up sorts: by the rank on its form; failing that by its
 * lowest-ranked member in MatTracker; and last when neither gives a rank.
 */
function signupOrder(signup) {
  if (signup.formRankOrder != null) return signup.formRankOrder;
  return signup.members.length ? rankOrder(signup.members[0]) : UNKNOWN;
}

function nameKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function toMember(row) {
  return {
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
  };
}

/**
 * One row for each person a sign-up may be for, in rank order: the rank on the
 * sign-up form when there is one, the member's rank in MatTracker otherwise.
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

/**
 * The MatTracker members one sign-up is for, and how they were found.
 *
 * Squarespace knows who paid, not who is being reviewed - a parent pays for a
 * child. So: a name typed into the product's form wins; otherwise everyone
 * under the buyer's email is shown, the buyer and any children on their
 * waiver; and an email MatTracker has never seen falls back to the buyer's
 * name. More than one member back means "one of these", not all of them.
 */
function findMembers(order, item, roster) {
  const answered = new Set((item.answers || []).map((a) => nameKey(a.value)).filter(Boolean));
  const household = order.email
    ? roster.filter((m) => m.email === order.email || m.guardian_email === order.email)
    : [];

  const namedOnForm = roster.filter((m) => answered.has(nameKey(m.name)));
  const namedInHousehold = namedOnForm.filter((m) => household.includes(m));
  if (namedInHousehold.length) return { members: namedInHousehold, matchedBy: "form" };
  if (namedOnForm.length === 1) return { members: namedOnForm, matchedBy: "form" };
  if (household.length) return { members: household, matchedBy: "email" };

  const buyer = nameKey(order.name);
  const sameName = buyer ? roster.filter((m) => nameKey(m.name) === buyer) : [];
  if (sameName.length) return { members: sameName, matchedBy: "name" };
  return { members: [], matchedBy: null };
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
        matchedBy,
        members: members.map(toMember).sort(byRank),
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
