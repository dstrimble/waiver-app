// Finding the MatIQ member a Squarespace sign-up is for.
//
// The two systems were filled in by the same people at different times, so
// the same person is rarely written the same way twice: a work email on one
// and a personal one on the other, "Mike" and "Michael", a middle name, a
// typo. Matching starts strict and loosens a step at a time, and a loose
// match is only taken when it points at very few people.

/**
 * Lower case, no accents, apostrophes dropped, other punctuation as spaces:
 * "José  O'Neil-Smith" -> "jose oneil smith", the same as "Jose ONeil Smith".
 */
export function nameKey(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/['\u2018\u2019`\u00b4]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * An address as its owner would recognise it: Gmail ignores dots and
 * everything after a plus, and a plus tag is the same mailbox anywhere.
 */
export function emailKey(value) {
  const email = String(value || "").trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at < 1) return email;
  let local = email.slice(0, at).replace(/\+.*$/, "");
  let domain = email.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") local = local.replace(/\./g, "");
  return `${local}@${domain}`;
}

const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv"]);

// Short names people go by. Each line is one person's possible first names.
const NICKNAMES = [
  "alexander alex xander",
  "alexandra alex lexi sandra",
  "andrew andy drew",
  "anthony tony",
  "benjamin ben benny",
  "bradley brad",
  "catherine katherine kathryn cathy kathy kate katie kat",
  "charles charlie chuck",
  "christian chris",
  "christopher chris topher",
  "christina christine chris chrissy tina",
  "daniel dan danny",
  "david dave davey",
  "deborah debra deb debbie",
  "douglas doug",
  "edward ed eddie ted",
  "elizabeth liz lizzie beth betsy eliza",
  "emily em emmy",
  "francisco frank paco",
  "frederick fred freddy",
  "gabriel gabe",
  "gregory greg",
  "isabella isabel izzy bella",
  "jacob jake",
  "james jim jimmy jamie",
  "jennifer jen jenn jenny",
  "jessica jess jessie",
  "john jon johnny jack",
  "jonathan jon jonny",
  "joseph joe joey",
  "joshua josh",
  "kenneth ken kenny",
  "kimberly kim",
  "lawrence larry",
  "leonard leo lenny",
  "margaret maggie meg peggy",
  "matthew matt matty",
  "michael mike mikey mick",
  "nathan nathaniel nate nat",
  "nicholas nick nicky nico",
  "patricia pat patty trish tricia",
  "patrick pat paddy",
  "peter pete",
  "philip phillip phil",
  "rebecca becca becky",
  "richard rich rick ricky dick",
  "robert rob bob bobby robbie",
  "ronald ron ronnie",
  "samantha sam sammy",
  "samuel sam sammy",
  "stephanie steph",
  "stephen steven steve stevie",
  "susan sue susie suzy",
  "theodore theo ted teddy",
  "thomas tom tommy",
  "timothy tim timmy",
  "victoria vicky tori",
  "vincent vince vinny",
  "william will bill billy liam willy",
  "zachary zach zack",
].map((line) => new Set(line.split(" ")));

/** One letter added, dropped, changed, or two neighbours swapped. */
function oneTypoApart(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  const rest = (s, n) => s.slice(i + n);
  return (
    rest(a, 1) === rest(b, 1) || // changed
    rest(a, 1) === rest(b, 0) || // extra letter in a
    rest(a, 0) === rest(b, 1) || // extra letter in b
    (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(a, 2) === rest(b, 2)) // swapped
  );
}

/** 2 the same, 3 a short form of the other, 4 a typo apart, 0 different. */
function firstNames(a, b) {
  if (a === b) return 2;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length === 1) return long.startsWith(short) ? 3 : 0;
  if (short.length >= 3 && long.startsWith(short)) return 3;
  if (NICKNAMES.some((names) => names.has(a) && names.has(b))) return 3;
  return short.length >= 4 && oneTypoApart(a, b) ? 4 : 0;
}

function lastNames(a, b) {
  if (a === b) return 2;
  return Math.min(a.length, b.length) >= 5 && oneTypoApart(a, b) ? 4 : 0;
}

/**
 * How alike two names are, as keys: 1 identical, 2 the same but for middle
 * names or a second surname, 3 a nickname or initial, 4 a typo, 0 not alike.
 */
export function nameTier(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const words = (key) => key.split(" ").filter((w, i, all) => !(i > 0 && SUFFIXES.has(w) && all.length > 2));
  const [x, y] = [words(a), words(b)];
  if (x.length < 2 || y.length < 2) return 0;

  const [fewer, more] = x.length <= y.length ? [x, y] : [y, x];
  if (fewer.every((w) => more.includes(w))) return 2;

  const first = firstNames(x[0], y[0]);
  const last = lastNames(x[x.length - 1], y[y.length - 1]);
  if (!first || !last) return 0;
  // A nickname and a typo together is a different person more often than not.
  return first + last > 6 ? 0 : Math.max(first, last);
}

/** The names a member may be written under: what they are called, and the account's own name. */
function memberKeys(member) {
  return [...new Set([nameKey(member.name), nameKey(String(member.member || "").replace(/_/g, " "))])].filter(Boolean);
}

/** The best tier at which any of the names fits the member; 0 when none does. */
function memberTier(member, names) {
  let best = 0;
  for (const key of memberKeys(member)) {
    for (const name of names) {
      const tier = nameTier(key, name);
      if (tier && (!best || tier < best)) best = tier;
    }
  }
  return best;
}

/** Members fitting any of the names, only the closest fits: { members, tier }. */
function closest(roster, names) {
  let tier = 0;
  let members = [];
  for (const member of roster) {
    const t = memberTier(member, names);
    if (!t || (tier && t > tier)) continue;
    if (t < tier || !tier) members = [];
    tier = t;
    members.push(member);
  }
  return { members, tier };
}

// A loose match is a guess. Past this many people it is no help to anybody.
const MAX_GUESSES = 3;

/**
 * The MatIQ members one sign-up is for, and how they were found.
 *
 * Squarespace knows who paid, not who is being reviewed - a parent pays for a
 * child. So, in order:
 *
 *  1. a name typed on the sign-up form, when MatIQ has exactly that name;
 *  2. everyone under the buyer's email - the buyer and any children on their
 *     waiver - narrowed to whoever the form mentions, even by first name;
 *  3. a name on the form that is close to one in MatIQ;
 *  4. the buyer's own name, exact and then close.
 *
 * matchedBy says which: "form", "email", "name", or "close" for a name that
 * was only close, which the page asks somebody to check. More than one member
 * back means "one of these", not all of them.
 */
export function findMembers(order, item, roster) {
  const answers = (item.answers || []).map((a) => nameKey(a.value)).filter(Boolean);
  const buyer = nameKey(order.name);
  const email = emailKey(order.email);
  const household = email
    ? roster.filter((m) => emailKey(m.email) === email || emailKey(m.guardian_email) === email)
    : [];

  // "Jennifer - blue 1 tip" under a buyer called Smith is Jennifer Smith.
  const buyerLast = buyer.split(" ").pop();
  const firstNamesOnForm = [...new Set(answers.flatMap((a) => a.split(" ")).filter((w) => w.length >= 3))];
  const formNames = [...answers, ...(buyerLast ? firstNamesOnForm.map((w) => `${w} ${buyerLast}`) : [])];

  const exactOnForm = roster.filter((m) => memberTier(m, formNames) === 1);
  const exactInHousehold = exactOnForm.filter((m) => household.includes(m));
  if (exactInHousehold.length) return { members: exactInHousehold, matchedBy: "form" };
  if (exactOnForm.length === 1) return { members: exactOnForm, matchedBy: "form" };

  if (household.length) {
    if (household.length > 1) {
      const named = closest(household, formNames).members;
      if (named.length === 1) return { members: named, matchedBy: "form" };
      const mentioned = household.filter((m) =>
        memberKeys(m).some((key) => firstNamesOnForm.includes(key.split(" ")[0]))
      );
      if (mentioned.length === 1) return { members: mentioned, matchedBy: "form" };
    }
    return { members: household, matchedBy: "email" };
  }

  const closeOnForm = closest(roster, formNames);
  if (closeOnForm.members.length === 1) return { members: closeOnForm.members, matchedBy: "close" };

  const byBuyer = closest(roster, buyer ? [buyer] : []);
  if (byBuyer.tier === 1) return { members: byBuyer.members, matchedBy: "name" };
  if (byBuyer.members.length && byBuyer.members.length <= MAX_GUESSES) {
    return { members: byBuyer.members, matchedBy: "close" };
  }
  if (closeOnForm.members.length && closeOnForm.members.length <= MAX_GUESSES) {
    return { members: closeOnForm.members, matchedBy: "close" };
  }
  return { members: [], matchedBy: null };
}
