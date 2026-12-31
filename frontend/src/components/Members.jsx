import { useEffect, useRef, useState } from "react";
import { MembersOverTime, StackedColumns, StatTiles, monthLabel } from "./Charts.jsx";

const SALES_SERIES = [
  { key: "memberships", label: "Memberships", color: "var(--viz-1)" },
  { key: "retail", label: "Retail", color: "var(--viz-2)" },
  { key: "events", label: "Events", color: "var(--viz-4)" },
];

// Each cell carries its column name, which the phone card layout shows beside
// the value once the header row is hidden.
const MEMBER_COLUMNS = ["Name", "Email", "Plan", "Add Child", "Member since", "Paying", "Coupon", "Last charged", "Notes"];
const NOTE_MAX_LENGTH = 2000;

function formatDate(value) {
  if (!value) return "-";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleDateString();
}

const dollars = (n) => `$${Math.round(n).toLocaleString()}`;
const cents = (n) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
const compactDollars = (n) => (n >= 1000 ? `$${Math.round(n / 100) / 10}k` : `$${n}`);

function paying(row) {
  const parts = [];
  if (row.monthlyAmount || !row.annualAmount) parts.push(`${cents(row.monthlyAmount)}/mo`);
  if (row.annualAmount) parts.push(`${cents(row.annualAmount)}/yr`);
  return parts.join(" + ");
}

/** The coupon as the gym named it, with the code typed at checkout when that says more. */
function couponLabel(coupon) {
  if (!coupon.name) return coupon.code;
  const same = coupon.name.toLowerCase() === coupon.code.toLowerCase();
  return coupon.code && !same ? `${coupon.name} (${coupon.code})` : coupon.name;
}

/**
 * When they last paid, with a warning under it if the payment after that has
 * not come through, a way to email them about it, and when that was last done.
 */
function LastCharged({ member, onEmail }) {
  let warning = null;
  if (member.paymentFailedAt) warning = `Payment failed ${formatDate(member.paymentFailedAt)}`;
  else if (member.renewalOverdue) warning = "Renewal overdue";
  // One box, so the phone card layout sets it beside its label as a whole.
  return (
    <div>
      {formatDate(member.lastChargedAt)}
      {warning ? <span className="member-payment-warning">{warning}</span> : null}
      {warning && onEmail ? (
        <button type="button" className="member-payment-email" onClick={onEmail}>
          {member.paymentEmailSentAt ? "Email them again" : "Email them"}
        </button>
      ) : null}
      {warning && member.paymentEmailSentAt ? (
        <span className="member-payment-emailed">Emailed {formatDate(member.paymentEmailSentAt)}</span>
      ) : null}
    </div>
  );
}

const firstName = (member) => (member.name || "").trim().split(/\s+/)[0] || "there";

/**
 * The email about a failed or overdue payment, to read over and change before
 * it goes. Nothing is sent until Send is pressed.
 */
function PaymentEmailForm({ member, draft, onSend, onClose }) {
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(() => draft.body.replaceAll("{name}", firstName(member)));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const form = useRef(null);

  // The table scrolls inside its card, so the form may open out of sight.
  useEffect(() => {
    form.current?.scrollIntoView?.({ block: "nearest" });
  }, []);

  async function send(event) {
    event.preventDefault();
    setSending(true);
    setError("");
    try {
      await onSend(member.email, { subject, body });
      onClose();
    } catch (err) {
      setError(err.message || "The email could not be sent.");
      setSending(false);
    }
  }

  return (
    <form className="member-email-form" ref={form} onSubmit={send} aria-label={`Email ${member.name || member.email}`}>
      <p className="member-email-to">
        To <strong>{member.name || member.email}</strong>
        {member.name ? ` (${member.email})` : ""}, from the gym's address.
        {member.paymentEmailSentAt ? ` Last emailed ${formatDate(member.paymentEmailSentAt)}.` : ""}
      </p>
      <label>
        Subject
        <input type="text" value={subject} maxLength={200} required onChange={(e) => setSubject(e.target.value)} />
      </label>
      <label>
        Message
        <textarea rows={11} value={body} maxLength={5000} required onChange={(e) => setBody(e.target.value)} />
      </label>
      {error ? <p className="error">{error}</p> : null}
      <div className="member-email-actions">
        <button type="submit" className="viz-toggle member-email-send" disabled={sending}>
          {sending ? "Sending..." : "Send email"}
        </button>
        <button type="button" className="viz-toggle" onClick={onClose} disabled={sending}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// What each column sorts by. Text sorts as text, the rest as numbers.
const SORT_VALUE = {
  Name: (m) => m.name || m.email,
  Email: (m) => m.email,
  Plan: (m) => m.plans.join(", "),
  "Add Child": (m) => (m.addChild ? 1 : 0),
  "Member since": (m) => Date.parse(m.memberSince) || null,
  // A year paid up front counts as a twelfth of it a month.
  Paying: (m) => m.monthlyAmount + m.annualAmount / 12,
  Coupon: (m) => (m.coupons || []).map(couponLabel).join(", "),
  "Last charged": (m) => Date.parse(m.lastChargedAt) || null,
  Notes: (m) => m.note || "",
};

/** Members in the order asked for. A row with nothing in that column goes last either way. */
function sortMembers(members, { column, descending }) {
  const value = SORT_VALUE[column];
  const blank = (v) => v === "" || v === null;
  return [...members].sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    if (blank(x) || blank(y)) return blank(x) - blank(y);
    const order = typeof x === "string" ? x.localeCompare(y, undefined, { sensitivity: "base" }) : x - y;
    return descending ? -order : order;
  });
}

function share(part, whole) {
  return whole ? `${Math.round((part / whole) * 100)}% of sales` : "";
}

/**
 * The gym's own note beside a member. It saves when the box is left, so there
 * is no button to remember; the line under it says where the note stands.
 */
function MemberNote({ member, onSave }) {
  const [saved, setSaved] = useState(member.note || "");
  const [value, setValue] = useState(saved);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const saving = useRef(false);

  // A refresh can bring a note somebody else wrote. It is shown unless this
  // box holds something not yet saved.
  useEffect(() => {
    const fresh = member.note || "";
    setSaved((previous) => {
      setValue((current) => (current.trim() === previous ? fresh : current));
      return fresh;
    });
  }, [member.note]);

  async function save() {
    const note = value.trim();
    if (saving.current) return;
    if (note === saved) {
      setValue(note);
      return;
    }
    saving.current = true;
    setStatus("saving");
    setError("");
    try {
      await onSave(member.email, note);
      setSaved(note);
      // Left alone if they have gone on typing while it saved.
      setValue((current) => (current.trim() === note ? note : current));
      setStatus("saved");
    } catch (err) {
      setError(err.message || "Could not save the note.");
      setStatus("error");
    } finally {
      saving.current = false;
    }
  }

  return (
    <div className="member-note">
      <textarea
        rows={1}
        maxLength={NOTE_MAX_LENGTH}
        value={value}
        placeholder="Add a note"
        aria-label={`Notes for ${member.name || member.email}`}
        onChange={(event) => {
          setValue(event.target.value);
          if (status !== "saving") setStatus("");
        }}
        onBlur={save}
      />
      <span className={`member-note-status${status === "error" ? " is-error" : ""}`} role="status">
        {status === "saving" ? "Saving..." : null}
        {status === "saved" ? "Saved" : null}
        {status === "error" ? `${error} ` : null}
        {status === "error" ? (
          <button type="button" className="member-note-retry" onClick={save}>
            Try again
          </button>
        ) : null}
      </span>
    </div>
  );
}

function MembersPanel({ members, paymentEmail, onSaveNote, onSendPaymentEmail }) {
  const thisMonth = members.timeline[members.timeline.length - 1];
  // Who an email is being written to, by the email they pay under.
  const [emailing, setEmailing] = useState(null);
  const emailingMember = members.current.find((m) => m.email === emailing);
  const canEmail = Boolean(paymentEmail && onSendPaymentEmail);
  // Longest since a charge first, which puts anybody overdue at the top.
  const [sort, setSort] = useState({ column: "Last charged", descending: false });
  const rows = sortMembers(members.current, sort);
  // A second click on the same header turns the order round.
  const sortBy = (column) =>
    setSort((current) => ({ column, descending: current.column === column && !current.descending }));
  return (
    <>
      <StatTiles
        tiles={[
          {
            label: "Current members",
            value: members.totals.members,
            note: members.totals.coaches
              ? `${members.totals.coaches} coach${members.totals.coaches === 1 ? "" : "es"} on the coach discount not counted`
              : undefined,
          },
          { label: "Children added", value: members.totals.children, note: "Add Child, counted apart" },
          {
            label: "Joined this month",
            value: thisMonth?.joined ?? 0,
            note: `${thisMonth?.left ?? 0} left`,
          },
          {
            label: "Monthly membership revenue",
            display: dollars(members.totals.monthlyRevenue),
            note: "What current members pay a month; annual plans spread over 12",
          },
        ]}
      />

      <MembersOverTime
        timeline={members.timeline}
        subtitle="From Squarespace charges - a member counts until a renewal is a week overdue. Coaches are left out."
      />

      <section className="viz-card">
        <header className="viz-head">
          <div>
            <h3>Current members</h3>
            <p className="viz-sub">
              {members.current.length} paying accounts, not counting coaches. Add Child is shown
              apart from the plan. Coupon is the one they signed up with. Red under Last charged means the payment after it failed or is overdue; you can email them about it from there. Click a column heading to sort by it. Notes are yours: they save when you leave the box.
            </p>
          </div>
        </header>
        {canEmail && emailingMember ? (
          <PaymentEmailForm
            key={emailingMember.email}
            member={emailingMember}
            draft={paymentEmail}
            onSend={onSendPaymentEmail}
            onClose={() => setEmailing(null)}
          />
        ) : null}
        {members.current.length ? (
          <div className="viz-table-wrap members-table-wrap">
            <table className="viz-table" role="table">
              <thead role="rowgroup">
                <tr role="row">
                  {MEMBER_COLUMNS.map((c) => (
                    <th
                      key={c}
                      scope="col"
                      role="columnheader"
                      aria-sort={sort.column === c ? (sort.descending ? "descending" : "ascending") : undefined}
                    >
                      <button type="button" className="viz-sort" onClick={() => sortBy(c)}>
                        {c}
                        <span aria-hidden="true">{sort.column === c ? (sort.descending ? " ▼" : " ▲") : ""}</span>
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody role="rowgroup">
                {rows.map((row) => (
                  <tr key={row.email} role="row">
                    {[
                      row.name || "-",
                      row.email,
                      row.plans.join(", ") || "-",
                      row.addChild ? "Yes" : "-",
                      formatDate(row.memberSince),
                      paying(row),
                      (row.coupons || []).map(couponLabel).join(", ") || "-",
                      <LastCharged member={row} onEmail={canEmail ? () => setEmailing(row.email) : null} />,
                      <MemberNote member={row} onSave={onSaveNote} />,
                    ].map((value, index) => (
                      <td key={MEMBER_COLUMNS[index]} role="cell" data-label={MEMBER_COLUMNS[index]}>
                        {value}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="empty-state">No current members found.</p>
        )}
      </section>
    </>
  );
}

function SalesPanel({ sales }) {
  const [range, setRange] = useState(12);
  const months = range ? sales.months.slice(-range) : sales.months;
  const buckets = months.map((m) => ({
    label: `${monthLabel(m.month)}${m.partial ? " (to date)" : ""}`,
    counts: m,
  }));
  const year = sales.totals.last12;

  return (
    <>
      <StatTiles
        tiles={[
          { label: "Sales this month", display: dollars(sales.totals.thisMonth), note: "To date" },
          { label: "Last 12 months", display: dollars(year.total) },
          { label: "Memberships, 12 months", display: dollars(year.memberships), note: share(year.memberships, year.total) },
          { label: "Retail, 12 months", display: dollars(year.retail), note: share(year.retail, year.total) },
          { label: "Events, 12 months", display: dollars(year.events), note: share(year.events, year.total) },
        ]}
      />

      <StackedColumns
        title="Sales by month"
        subtitle="After discounts, before tax and shipping. Refunded orders are left out."
        series={SALES_SERIES}
        buckets={buckets}
        format={cents}
        tickFormat={compactDollars}
        actions={
          <div className="viz-segmented" role="group" aria-label="Sales range">
            {[
              { months: 12, label: "12 months" },
              { months: 0, label: "All time" },
            ].map((option) => (
              <button
                key={option.label}
                type="button"
                className={range === option.months ? "is-active" : ""}
                onClick={() => setRange(option.months)}
              >
                {option.label}
              </button>
            ))}
          </div>
        }
      />
    </>
  );
}

/**
 * Members and sales from Squarespace orders. Membership is inferred from
 * charges - Squarespace has no "is a member" flag - so the copy says so rather
 * than presenting the numbers as exact.
 */
export default function MembersSection({ data, loading, error, onRefresh, onSaveNote, onSendPaymentEmail }) {
  let body = null;
  if (!data) {
    if (loading) body = <p className="empty-state">Loading members and sales from Squarespace...</p>;
  } else if (!data.configured) {
    body = (
      <p className="empty-state">
        Squarespace is not connected. Set <code>SQUARESPACE_API_KEY</code> on the backend to see
        members and sales here.
      </p>
    );
  } else {
    body = (
      <>
        <MembersPanel
          members={data.members}
          paymentEmail={data.paymentEmail}
          onSaveNote={onSaveNote}
          onSendPaymentEmail={onSendPaymentEmail}
        />
        <h2 className="squarespace-subhead">Sales</h2>
        <SalesPanel sales={data.sales} />
      </>
    );
  }

  return (
    <section className="viz-dashboard" aria-label="Members and sales">
      <div className="squarespace-head">
        <h2>Members</h2>
        {data?.fetchedAt ? (
          <span className="viz-sub">From Squarespace, {new Date(data.fetchedAt).toLocaleString()}</span>
        ) : null}
        {data?.configured !== false ? (
          <button type="button" className="viz-toggle" onClick={onRefresh} disabled={loading}>
            {loading ? "Loading..." : "Refresh"}
          </button>
        ) : null}
      </div>
      {error ? <p className="error">{error}</p> : null}
      {body}
    </section>
  );
}
