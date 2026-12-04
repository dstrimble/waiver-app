import PDFDocument from "pdfkit";
import { rankReviewRows } from "./rankReview.js";

const MARGIN = 36;
const INK = "#111111";
const MUTED = "#555555";
const RULE = "#cccccc";
const BAND = "#f3f3f3";
const PAD = 4;
const SIZE = 9;

const timeZone = () => process.env.DISPLAY_TIMEZONE || "America/New_York";

function formatDay(value) {
  if (!value) return "-";
  // A bare day ("2026-11-27") is already a day on the gym's calendar.
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day) return `${Number(day[2])}/${Number(day[3])}/${day[1]}`;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString("en-US", { timeZone: timeZone() });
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

/**
 * The columns and rows of the printed sheet: the same ones the page shows.
 * A cell is { text, note? }; the note prints small under the text.
 */
export function rankReviewTable(event, { withRanks }) {
  const withAnswers = event.signups.some((s) => s.answers.length);
  const columns = [
    { label: "Signed up", weight: 2.4 },
    { label: "On", weight: 1.3 },
    ...(withAnswers ? [{ label: "Sign-up form", weight: 2.1 }] : []),
    ...(withRanks
      ? [
          { label: "In MatIQ", weight: 2.1 },
          { label: "Rank now", weight: 1.5 },
          { label: "Rank since", weight: 1.3 },
          { label: "Classes since", weight: 0.9 },
          { label: "Last 30 days", weight: 0.8 },
          { label: "Last 90 days", weight: 0.8 },
          { label: "Last class", weight: 1.3 },
        ]
      : []),
  ];

  const rows = rankReviewRows(event).map(({ signup, member }) => [
      {
        text: `${signup.name || "-"}${signup.quantity > 1 ? ` (${signup.quantity} places)` : ""}`,
        note: signup.email || "",
      },
      { text: formatDay(signup.signedUpAt) },
      ...(withAnswers
        ? [{ text: signup.answers.map((a) => (a.label ? `${a.label}: ${a.value}` : a.value)).join("; ") || "-" }]
        : []),
      ...(withRanks
        ? member
          ? [
              { text: member.name, note: matchNote(signup) },
              { text: rankLabel(member) },
              { text: member.rankSince ? formatDay(member.rankSince) : "Not recorded" },
              { text: String(member.classesSinceRank ?? "-") },
              { text: String(member.classes30Days ?? "-") },
              { text: String(member.classes90Days ?? "-") },
              { text: member.lastClass ? formatDay(member.lastClass) : "No check-ins" },
            ]
          : [{ text: "Not found" }, ...Array.from({ length: 6 }, () => ({ text: "-" }))]
        : []),
  ]);

  return { columns, rows };
}

function cellHeight(doc, cell, width) {
  let height = doc.font("Helvetica").fontSize(SIZE).heightOfString(cell.text, { width });
  if (cell.note) height += doc.fontSize(SIZE - 2).heightOfString(cell.note, { width });
  return height;
}

/**
 * One rank review as a landscape sheet to print: who signed up and, when
 * MatIQ answered, their rank and attendance. Resolves to a Buffer.
 */
export function renderRankReviewPdf(
  event,
  { withRanks = true, gymName = "Gravitas Mixed Martial Arts", generatedAt = new Date() } = {}
) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "LETTER",
      layout: "landscape",
      margin: MARGIN,
      info: { Title: `${event.product} - sign-ups`, Author: gymName },
    });

    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    try {
      const { columns, rows } = rankReviewTable(event, { withRanks });
      const tableWidth = doc.page.width - MARGIN * 2;
      const totalWeight = columns.reduce((sum, c) => sum + c.weight, 0);
      let left = MARGIN;
      for (const column of columns) {
        column.x = left;
        column.width = (tableWidth * column.weight) / totalWeight;
        left += column.width;
      }
      const bottom = doc.page.height - MARGIN;

      const printed = generatedAt.toLocaleString("en-US", {
        timeZone: timeZone(),
        dateStyle: "long",
        timeStyle: "short",
      });
      doc.font("Helvetica-Bold").fontSize(16).fillColor(INK).text(event.product, MARGIN, MARGIN);
      doc
        .font("Helvetica")
        .fontSize(10)
        .fillColor(MUTED)
        .text(
          [
            gymName,
            `${event.places} signed up`,
            ...(withRanks ? [`${event.found} of ${event.signups.length} found in MatIQ`] : []),
            `Printed ${printed}`,
          ].join("  |  ")
        );
      if (!withRanks) {
        doc.text("Ranks and attendance are missing: MatIQ was not available.");
      }
      doc.moveDown(0.8);

      const header = () => {
        const height =
          Math.max(
            ...columns.map((c) =>
              doc.font("Helvetica-Bold").fontSize(SIZE).heightOfString(c.label, { width: c.width - PAD * 2 })
            )
          ) +
          PAD * 2;
        const top = doc.y;
        doc.rect(MARGIN, top, tableWidth, height).fill(BAND);
        doc.font("Helvetica-Bold").fontSize(SIZE).fillColor(INK);
        for (const c of columns) {
          doc.text(c.label, c.x + PAD, top + PAD, { width: c.width - PAD * 2 });
        }
        doc.y = top + height;
      };

      header();
      for (const row of rows) {
        const height =
          Math.max(...row.map((cell, i) => cellHeight(doc, cell, columns[i].width - PAD * 2))) + PAD * 2;
        if (doc.y + height > bottom) {
          doc.addPage();
          doc.y = MARGIN;
          header();
        }
        const top = doc.y;
        row.forEach((cell, i) => {
          const c = columns[i];
          const width = c.width - PAD * 2;
          doc.font("Helvetica").fontSize(SIZE).fillColor(INK).text(cell.text, c.x + PAD, top + PAD, { width });
          if (cell.note) {
            doc.fontSize(SIZE - 2).fillColor(MUTED).text(cell.note, c.x + PAD, doc.y, { width });
          }
        });
        doc
          .moveTo(MARGIN, top + height)
          .lineTo(MARGIN + tableWidth, top + height)
          .strokeColor(RULE)
          .lineWidth(0.5)
          .stroke();
        doc.y = top + height;
      }

      if (!rows.length) {
        doc.font("Helvetica").fontSize(10).fillColor(MUTED).text("Nobody has signed up.", MARGIN, doc.y + 8);
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

export function rankReviewPdfFilename(event, generatedAt = new Date()) {
  const slug =
    String(event.product || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "rank-review";
  return `${slug}-sign-ups-${generatedAt.toISOString().slice(0, 10)}.pdf`;
}
