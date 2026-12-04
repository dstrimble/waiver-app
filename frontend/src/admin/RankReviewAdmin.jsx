import { useEffect, useState } from "react";
import { adminAwardTip, adminGetRankReview, adminGetRankReviewPdf, adminUndoRank } from "../api.js";
import RankReviewSection from "../components/RankReview.jsx";

/** Rank review page: Squarespace sign-ups beside rank and attendance from MatIQ. */
export default function RankReviewAdmin({ auth }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function load(refresh = false) {
    setLoading(true);
    setError("");
    try {
      setData(await adminGetRankReview(auth, { refresh }));
    } catch (err) {
      setError(err.message || "Failed to load rank review sign-ups.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, [auth]);

  // Saved as a file, so it can be printed later from wherever downloads go.
  async function downloadPdf(product) {
    const { blob, filename } = await adminGetRankReviewPdf(auth, product);
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // The new rank goes to MatIQ; then the page is read again so every row for
  // that person shows it. A refusal ("their rank has changed") also means the
  // page is out of date, so it is read again before the reason is shown.
  // Somebody with a rank moves a step up from it; somebody with none in MatIQ
  // is given `to`, worked out from their sign-up form.
  async function awardTip(member, to) {
    const rank = member.belt
      ? { member: member.member, belt: member.belt, beltTips: member.beltTips || 0 }
      : { member: member.member, belt: null, to };
    try {
      await adminAwardTip(auth, rank);
    } finally {
      await load();
    }
  }

  async function undoRank(member) {
    try {
      await adminUndoRank(auth, { member: member.member, belt: member.belt, beltTips: member.beltTips || 0 });
    } finally {
      await load();
    }
  }

  return (
    <RankReviewSection
      data={data}
      loading={loading}
      error={error}
      onRefresh={() => load(true)}
      onDownloadPdf={downloadPdf}
      onAwardTip={awardTip}
      onUndoRank={undoRank}
    />
  );
}
