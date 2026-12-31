import { pool } from "./db.js";
import { isMailerConfigured, sendMail } from "./mailer.js";
import { getSiteConfig } from "./siteConfig.js";

// The email the gym sends a member whose payment failed or whose renewal is
// overdue. Nothing goes out on its own: somebody on the membership page reads
// the draft, changes what they like, and sends it. When each member was last
// sent one is kept here, by the email they pay under.

export const PAYMENT_EMAIL_SUBJECT_MAX = 200;
export const PAYMENT_EMAIL_BODY_MAX = 5000;

/**
 * The draft the page starts from. `{name}` stands for the member's first name,
 * filled in on the page so the same draft serves everybody.
 */
export function paymentEmailDraft(config = getSiteConfig()) {
  const shortName = config.gymShortName || config.gymName;
  const where = config.accountPortalUrl || config.websiteUrl;
  return {
    subject: `Your ${shortName} membership payment didn't go through`,
    body: [
      "Hi {name},",
      "",
      `Your latest membership payment at ${shortName} didn't go through, so your membership is past due. ` +
        "Most often this means the card on file has expired or been replaced.",
      "",
      "To keep your membership going, please sign in and update your payment details here:",
      where,
      "",
      "If you have already taken care of it, or you meant to stop your membership, just reply to this email and let us know.",
      "",
      "Thank you,",
      config.gymName,
    ].join("\n"),
  };
}

/** When each member was last sent a payment email, by member email. */
export async function loadPaymentEmailDates() {
  const { rows } = await pool.query("SELECT email, sent_at FROM member_payment_emails");
  return new Map(rows.map((row) => [row.email, new Date(row.sent_at).toISOString()]));
}

/** Whether this server can send the email at all. */
export function canSendPaymentEmail() {
  return isMailerConfigured();
}

/** Send one, then record when. Resolves to the time recorded. */
export async function sendPaymentEmail({ email, subject, body, sentBy }) {
  const config = getSiteConfig();
  await sendMail({ to: email, subject, text: body, replyTo: config.replyTo });
  const { rows } = await pool.query(
    `INSERT INTO member_payment_emails (email, sent_at, sent_by)
     VALUES ($1, now(), $2)
     ON CONFLICT (email) DO UPDATE SET sent_at = EXCLUDED.sent_at, sent_by = EXCLUDED.sent_by
     RETURNING sent_at`,
    [email, sentBy]
  );
  return new Date(rows[0].sent_at).toISOString();
}
