import { pool } from "./db.js";

// Notes the gym keeps beside each member on the membership page. Squarespace
// has nowhere to put them, so they live here, keyed by the email the member
// pays under: a note follows that account through refreshes, and is still
// there if they lapse and come back.

export const NOTE_MAX_LENGTH = 2000;

export function noteEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** Every saved note, by member email. */
export async function loadMemberNotes() {
  const { rows } = await pool.query("SELECT email, note FROM member_notes");
  return new Map(rows.map((row) => [row.email, row.note]));
}

/** Save the note for one member. An empty note clears it. */
export async function saveMemberNote({ email, note, updatedBy }) {
  if (!note) {
    await pool.query("DELETE FROM member_notes WHERE email = $1", [email]);
    return;
  }
  await pool.query(
    `INSERT INTO member_notes (email, note, updated_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (email)
     DO UPDATE SET note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [email, note, updatedBy]
  );
}
