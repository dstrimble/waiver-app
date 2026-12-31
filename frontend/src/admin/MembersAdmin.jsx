import { useEffect, useState } from "react";
import { adminGetMembers, adminSaveMemberNote, adminSendPaymentEmail } from "../api.js";
import MembersSection from "../components/Members.jsx";

/** Membership page: members and sales from Squarespace, with the gym's own note beside each member. */
export default function MembersAdmin({ auth }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function load(refresh = false) {
    setLoading(true);
    setError("");
    try {
      setData(await adminGetMembers(auth, { refresh }));
    } catch (err) {
      setError(err.message || "Failed to load Squarespace data.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, [auth]);

  // Change one member in the loaded list, so the page shows it without a reload.
  function patchMember(email, changes) {
    setData((current) =>
      current?.members
        ? {
            ...current,
            members: {
              ...current.members,
              current: current.members.current.map((m) => (m.email === email ? { ...m, ...changes } : m)),
            },
          }
        : current
    );
  }

  async function saveNote(email, note) {
    await adminSaveMemberNote(auth, email, note);
    patchMember(email, { note });
  }

  async function sendPaymentEmail(email, message) {
    const { sentAt } = await adminSendPaymentEmail(auth, email, message);
    patchMember(email, { paymentEmailSentAt: sentAt });
  }

  return (
    <MembersSection
      data={data}
      loading={loading}
      error={error}
      onRefresh={() => load(true)}
      onSaveNote={saveNote}
      onSendPaymentEmail={sendPaymentEmail}
    />
  );
}
