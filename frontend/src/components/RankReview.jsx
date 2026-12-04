import { useState } from "react";
import { StatTiles } from "./Charts.jsx";

function formatDate(value) {
  if (!value) return "-";
  // A bare day ("2026-11-27") is a day on the gym's calendar, not midnight UTC,
  // which would show as the evening before.
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const d = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleDateString();
}

/** "Blue, 2 stripes" - a black belt carries degrees instead. */
export function rankLabel(member) {
  if (!member.belt) return "No rank on file";
  const belt = member.belt.charAt(0).toUpperCase() + member.belt.slice(1);
  const marks = member.beltTips || 0;
  if (!marks) return belt;
  const unit = member.belt === "black" ? "degree" : "stripe";
  return `${belt}, ${marks} ${unit}${marks === 1 ? "" : "s"}`;
}

/** How a sign-up was tied to a MatIQ member, when it was not simply their own email. */
function matchNote(signup) {
  if (signup.matchedBy === "close") {
    return signup.members.length > 1
      ? `One of ${signup.members.length} people with a similar name; check which`
      : "Similar name, different email; check it is them";
  }
  if (signup.members.length > 1) {
    return signup.matchedBy === "email"
      ? `One of ${signup.members.length} people on this email`
      : `One of ${signup.members.length} people with this name`;
  }
  if (signup.matchedBy === "name") return "Matched by name; the email differs";
  if (signup.matchedBy === "form") return "Named on the sign-up form";
  return "";
}

function answersText(signup) {
  return signup.answers.map((a) => (a.label ? `${a.label}: ${a.value}` : a.value)).join("; ") || "-";
}

const tipsMax = (belt) => (belt === "black" ? 6 : 4);

/** What one more tip would make them: "Blue, 3 stripes". */
function nextRankLabel(member) {
  return rankLabel({ belt: member.belt, beltTips: (member.beltTips || 0) + 1 });
}

/** The button that gives one member one more tip, or why there is none. */
function AwardTip({ member, busy, onAward }) {
  if (!member.belt) return <span className="rank-review-note">No rank in MatIQ</span>;
  const unit = member.belt === "black" ? "degree" : "tip";
  if ((member.beltTips || 0) >= tipsMax(member.belt)) {
    return <span className="rank-review-note">Has every {unit}</span>;
  }
  return (
    <button
      type="button"
      className="viz-toggle"
      disabled={busy}
      onClick={() => onAward(member)}
      aria-label={`Add a ${unit} for ${member.name}`}
    >
      {busy ? "Sending..." : `+1 ${unit}`}
    </button>
  );
}

function EventTable({ event, withRanks, onAwardTip }) {
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState(null);

  async function award(member) {
    const next = nextRankLabel(member);
    if (!window.confirm(`Give ${member.name} one more? They become ${next} in MatIQ.`)) return;
    setBusy(member.member);
    setNotice(null);
    try {
      await onAwardTip(member);
      setNotice({ text: `${member.name} is now ${next} in MatIQ.` });
    } catch (err) {
      setNotice({ error: true, text: `${member.name}: ${err.message || "The tip was not added."}` });
    } finally {
      setBusy("");
    }
  }

  const withAnswers = event.signups.some((s) => s.answers.length);
  const columns = [
    "Signed up",
    "On",
    ...(withAnswers ? ["Sign-up form"] : []),
    ...(withRanks
      ? ["In MatIQ", "Rank now", "Rank since", "Classes since", "Last 30 days", "Last 90 days", "Last class"]
      : []),
    ...(withRanks && onAwardTip ? ["Promote"] : []),
  ];

  // A sign-up whose email covers a family gets a row for each of them. Rows go
  // in rank order - the rank on the sign-up form, else the one in MatIQ -
  // by the numbers the backend worked out; the PDF sorts the same way.
  const order = (row) => row.signup.formRankOrder ?? row.member?.rankOrder ?? Infinity;
  const rows = event.signups
    .flatMap((signup) =>
      (signup.members.length ? signup.members : [null]).map((member, index) => ({ signup, member, index }))
    )
    .sort((a, b) => order(a) - order(b));

  return (
    <>
    {notice ? (
      <p className={notice.error ? "error" : "rank-review-notice"} role="status">
        {notice.text}
      </p>
    ) : null}
    <div className="viz-table-wrap members-table-wrap">
      <table className="viz-table" role="table">
        <thead role="rowgroup">
          <tr role="row">
            {columns.map((c) => (
              <th key={c} scope="col" role="columnheader">{c}</th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {rows.map(({ signup, member, index }) => {
            const note = member ? matchNote(signup) : "";
            const cells = [
              // One element, so the phone layout keeps each note under its name.
              <span>
                {signup.name || "-"}
                {signup.quantity > 1 ? ` (${signup.quantity} places)` : ""}
                {signup.email ? <span className="rank-review-note">{signup.email}</span> : null}
              </span>,
              formatDate(signup.signedUpAt),
              ...(withAnswers ? [answersText(signup)] : []),
              ...(withRanks
                ? member
                  ? [
                      <span>
                        {member.name}
                        {note ? <span className="rank-review-note">{note}</span> : null}
                      </span>,
                      rankLabel(member),
                      member.rankSince ? formatDate(member.rankSince) : "Not recorded",
                      member.classesSinceRank ?? "-",
                      member.classes30Days,
                      member.classes90Days,
                      member.lastClass ? formatDate(member.lastClass) : "No check-ins",
                    ]
                  : ["Not found", "-", "-", "-", "-", "-", "-"]
                : []),
              ...(withRanks && onAwardTip
                ? [member ? <AwardTip member={member} busy={busy === member.member} onAward={award} /> : "-"]
                : []),
            ];
            return (
              <tr key={`${signup.id}:${index}`} role="row">
                {cells.map((value, i) => (
                  <td key={columns[i]} role="cell" data-label={columns[i]}>
                    {value}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    </>
  );
}

/**
 * Who signed up for each rank review on Squarespace, beside the rank and
 * attendance MatIQ has for them. Sign-ups are still listed when
 * MatIQ is not connected or not answering; the page says which.
 */
export default function RankReviewSection({ data, loading, error, onRefresh, onDownloadPdf, onAwardTip }) {
  const [picked, setPicked] = useState("");
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState("");

  async function downloadPdf(product) {
    setPdfBusy(true);
    setPdfError("");
    try {
      await onDownloadPdf(product);
    } catch (err) {
      setPdfError(err.message || "Could not create the PDF.");
    } finally {
      setPdfBusy(false);
    }
  }

  let body = null;
  if (!data) {
    if (loading) body = <p className="empty-state">Loading rank review sign-ups from Squarespace...</p>;
  } else if (!data.configured) {
    body = (
      <p className="empty-state">
        Squarespace is not connected. Set <code>SQUARESPACE_API_KEY</code> on the backend to see
        rank review sign-ups here.
      </p>
    );
  } else if (!data.events.length) {
    body = (
      <p className="empty-state">
        Nobody has signed up for a rank review. A sign-up is a paid Squarespace order for a
        product with "Rank Review" in its name.
      </p>
    );
  } else {
    const event = data.events.find((e) => e.product === picked) || data.events[0];
    const withRanks = data.matTracker.configured && !data.matTracker.error;
    body = (
      <>
        {data.events.length > 1 ? (
          <label className="rank-review-pick">
            Rank review
            <select value={event.product} onChange={(e) => setPicked(e.target.value)}>
              {data.events.map((e) => (
                <option key={e.product} value={e.product}>
                  {e.product} ({e.places} signed up, last {formatDate(e.lastSignupAt)})
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {data.matTracker.error ? <p className="error">{data.matTracker.error}</p> : null}
        {!data.matTracker.configured ? (
          <p className="empty-state">
            MatIQ is not connected, so ranks and attendance are missing. Set{" "}
            <code>SPARTRACKER_ROSTER_TOKEN</code> on the backend to add them.
          </p>
        ) : null}

        <StatTiles
          tiles={[
            { label: "Signed up", value: event.places },
            ...(withRanks
              ? [
                  {
                    label: "Found in MatIQ",
                    value: event.found,
                    note: `of ${event.signups.length} sign-up${event.signups.length === 1 ? "" : "s"}`,
                  },
                ]
              : []),
            { label: "Latest sign-up", display: formatDate(event.lastSignupAt) },
          ]}
        />

        <section className="viz-card">
          <header className="viz-head">
            <div>
              <h3>{event.product}</h3>
              <p className="viz-sub">
                Paid sign-ups from Squarespace.
                {withRanks
                  ? " Rank and classes are from MatIQ, found by the email on the order or, failing that, by name; classes are door check-ins, one per class."
                  : ""}
              </p>
            </div>
            {onDownloadPdf ? (
              <button
                type="button"
                className="viz-toggle"
                onClick={() => downloadPdf(event.product)}
                disabled={pdfBusy}
              >
                {pdfBusy ? "Creating PDF..." : "Download PDF"}
              </button>
            ) : null}
          </header>
          {pdfError ? <p className="error">{pdfError}</p> : null}
          <EventTable
            event={event}
            withRanks={withRanks}
            onAwardTip={data.matTracker.canAwardTips ? onAwardTip : undefined}
          />
        </section>
      </>
    );
  }

  return (
    <section className="viz-dashboard rank-review" aria-label="Rank review">
      <div className="squarespace-head">
        <h2>Sign-ups</h2>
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
