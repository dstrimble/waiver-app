import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import RankReviewSection, { rankLabel } from "./RankReview.jsx";

const PAT = {
  name: "Pat Lee",
  belt: "blue",
  beltTips: 2,
  rankSince: "2026-06-01T10:00:00-05:00",
  classesSinceRank: 40,
  classes30Days: 9,
  classes90Days: 25,
  classesTotal: 80,
  lastClass: "2026-11-27",
};

function signup(name, extra = {}) {
  return {
    id: `o-${name}`,
    name,
    email: `${name.split(" ")[0].toLowerCase()}@example.com`,
    signedUpAt: "2026-11-20T15:00:00Z",
    quantity: 1,
    paid: 40,
    answers: [],
    matchedBy: null,
    members: [],
    ...extra,
  };
}

const DATA = {
  configured: true,
  fetchedAt: "2026-11-29T12:00:00Z",
  matTracker: { configured: true },
  events: [
    {
      product: "Rank Review - December",
      firstSignupAt: "2026-11-20T15:00:00Z",
      lastSignupAt: "2026-11-20T15:00:00Z",
      places: 3,
      found: 2,
      signups: [
        signup("Pat Lee", { matchedBy: "email", members: [PAT] }),
        signup("Ann Roe", {
          matchedBy: "email",
          members: [
            { ...PAT, name: "Ann Roe", belt: null, beltTips: null, rankSince: null, classesSinceRank: null, lastClass: null },
            { ...PAT, name: "Max Roe", belt: "white", beltTips: 1 },
          ],
        }),
        signup("New Person"),
      ],
    },
    {
      product: "Rank Review - June",
      firstSignupAt: "2026-06-01T15:00:00Z",
      lastSignupAt: "2026-06-02T15:00:00Z",
      places: 1,
      found: 0,
      signups: [signup("Sam Hill")],
    },
  ],
};

const show = (data) => render(<RankReviewSection data={data} loading={false} error="" onRefresh={() => {}} />);
const cellsOf = (row) => within(row).getAllByRole("cell").map((c) => c.textContent);

describe("RankReviewSection", () => {
  it("lists each sign-up with the rank and classes MatTracker has", () => {
    show(DATA);

    const cells = cellsOf(screen.getByRole("row", { name: /^pat lee/i }));
    expect(cells[0]).toBe("Pat Leepat@example.com");
    expect(cells.slice(2, 4)).toEqual(["Pat Lee", "Blue, 2 stripes"]);
    expect(cells.slice(5, 8)).toEqual(["40", "9", "25"]);
    expect(cells[8]).toBe(new Date(2026, 10, 27).toLocaleDateString());
  });

  it("gives a family on one email a row each, and says the rank is one of theirs", () => {
    show(DATA);

    const rows = screen.getAllByRole("row", { name: /^ann roe/i });
    expect(rows).toHaveLength(2);
    expect(cellsOf(rows[0]).slice(3, 6)).toEqual(["No rank on file", "Not recorded", "-"]);
    expect(cellsOf(rows[0])[8]).toBe("No check-ins");
    expect(cellsOf(rows[1])[2]).toBe("Max RoeOne of 2 people on this email");
    expect(cellsOf(rows[1])[3]).toBe("White, 1 stripe");
  });

  it("says when a sign-up is nobody MatTracker knows", () => {
    show(DATA);

    expect(cellsOf(screen.getByRole("row", { name: /^new person/i }))[2]).toBe("Not found");
    expect(screen.getByText("Found in MatTracker").previousSibling).toHaveTextContent("2");
  });

  it("switches between reviews, newest first", () => {
    show(DATA);
    expect(screen.queryByRole("row", { name: /^sam hill/i })).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("combobox", { name: /rank review/i }), { target: { value: "Rank Review - June" } });

    expect(screen.getByRole("row", { name: /^sam hill/i })).toBeInTheDocument();
    expect(screen.queryByRole("row", { name: /^pat lee/i })).not.toBeInTheDocument();
  });

  it("shows what was filled in on the sign-up form when there is any", () => {
    const data = structuredClone(DATA);
    data.events[0].signups[0].answers = [{ label: "Student name", value: "Pat Lee" }];
    show(data);

    expect(screen.getByRole("columnheader", { name: "Sign-up form" })).toBeInTheDocument();
    expect(cellsOf(screen.getByRole("row", { name: /^pat lee/i }))[2]).toBe("Student name: Pat Lee");
  });

  it("still lists sign-ups without MatTracker, and says what is missing", () => {
    show({ ...DATA, matTracker: { configured: false } });

    expect(screen.getByText(/MatTracker is not connected/)).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Rank now" })).not.toBeInTheDocument();
    expect(cellsOf(screen.getByRole("row", { name: /^pat lee/i }))).toHaveLength(2);
  });

  it("shows why ranks are missing when MatTracker did not answer", () => {
    show({ ...DATA, matTracker: { configured: true, error: "Could not load ranks and attendance from MatTracker." } });

    expect(screen.getByText(/Could not load ranks/)).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Rank now" })).not.toBeInTheDocument();
  });

  it("says so when nobody has signed up or Squarespace is not connected", () => {
    const { unmount } = show({ ...DATA, events: [] });
    expect(screen.getByText(/Nobody has signed up/)).toBeInTheDocument();
    unmount();

    show({ configured: false });
    expect(screen.getByText(/Squarespace is not connected/)).toBeInTheDocument();
  });

  it("refreshes on request", () => {
    const onRefresh = vi.fn();
    render(<RankReviewSection data={DATA} loading={false} error="" onRefresh={onRefresh} />);

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(onRefresh).toHaveBeenCalled();
  });

  it("counts a black belt's marks as degrees", () => {
    expect(rankLabel({ belt: "black", beltTips: 1 })).toBe("Black, 1 degree");
    expect(rankLabel({ belt: "purple", beltTips: 0 })).toBe("Purple");
  });

  it("downloads the review on show as a PDF, and says so when that fails", async () => {
    const onDownloadPdf = vi.fn().mockResolvedValueOnce().mockRejectedValueOnce(new Error("Could not create the PDF."));
    render(<RankReviewSection data={DATA} onRefresh={() => {}} onDownloadPdf={onDownloadPdf} />);

    fireEvent.click(screen.getByRole("button", { name: "Download PDF" }));
    expect(onDownloadPdf).toHaveBeenCalledWith("Rank Review - December");
    expect(await screen.findByRole("button", { name: "Download PDF" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Download PDF" }));
    expect(await screen.findByText("Could not create the PDF.")).toBeInTheDocument();
  });
});
