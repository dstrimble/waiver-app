import { useEffect, useState } from "react";
import { adminGetRankReview } from "../api.js";
import RankReviewSection from "../components/RankReview.jsx";

/** Rank review page: Squarespace sign-ups beside rank and attendance from MatTracker. */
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

  return <RankReviewSection data={data} loading={loading} error={error} onRefresh={() => load(true)} />;
}
