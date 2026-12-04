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
  it("lists each sign-up with the rank and classes MatIQ has", () => {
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

  it("says when a sign-up is nobody MatIQ knows", () => {
    show(DATA);

    expect(cellsOf(screen.getByRole("row", { name: /^new person/i }))[2]).toBe("Not found");
    expect(screen.getByText("Found in MatIQ").previousSibling).toHaveTextContent("2");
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

  it("still lists sign-ups without MatIQ, and says what is missing", () => {
    show({ ...DATA, matTracker: { configured: false } });

    expect(screen.getByText(/MatIQ is not connected/)).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Rank now" })).not.toBeInTheDocument();
    expect(cellsOf(screen.getByRole("row", { name: /^pat lee/i }))).toHaveLength(2);
  });

  it("shows why ranks are missing when MatIQ did not answer", () => {
    show({ ...DATA, matTracker: { configured: true, error: "Could not load ranks and attendance from MatIQ." } });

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

  describe("awarding a tip", () => {
    const withTips = { ...DATA, matTracker: { configured: true, canAwardTips: true } };
    const pat = { ...PAT, member: "pat_lee" };
    const tipData = {
      ...withTips,
      events: [
        {
          ...DATA.events[0],
          signups: [
            signup("Pat Lee", { matchedBy: "email", members: [pat] }),
            signup("Full Belt", { matchedBy: "email", members: [{ ...PAT, name: "Full Belt", member: "full_belt", beltTips: 4 }] }),
            signup("No Rank", { matchedBy: "email", members: [{ ...PAT, name: "No Rank", member: "no_rank", belt: null, beltTips: null }] }),
            signup("New Person"),
          ],
        },
      ],
    };

    const rows = (signups) => ({ ...withTips, events: [{ ...DATA.events[0], signups }] });

    it("has no button unless ranks can be sent to MatIQ", () => {
      render(<RankReviewSection data={DATA} onAwardTip={vi.fn()} />);
      expect(screen.queryByRole("button", { name: /\+1 tip/i })).toBeNull();
      expect(screen.queryByRole("columnheader", { name: "Promote" })).toBeNull();
    });

    it("sends the member and the step at once, with no question, and says what they are now", async () => {
      const onAwardTip = vi.fn().mockResolvedValue();
      const confirm = vi.spyOn(window, "confirm");
      render(<RankReviewSection data={tipData} onAwardTip={onAwardTip} />);

      fireEvent.click(screen.getByRole("button", { name: "+1 tip for Pat Lee" }));

      expect(confirm).not.toHaveBeenCalled();
      expect(onAwardTip).toHaveBeenCalledWith(pat, { belt: "blue", beltTips: 3 });
      expect(await screen.findByText("Pat Lee is now Blue, 3 stripes in MatIQ.")).toBeInTheDocument();
      confirm.mockRestore();
    });

    it("says why when MatIQ did not take it", async () => {
      const onAwardTip = vi.fn().mockRejectedValue(new Error("Their rank in MatIQ has changed since this page loaded. Nothing was changed."));
      render(<RankReviewSection data={tipData} onAwardTip={onAwardTip} />);

      fireEvent.click(screen.getByRole("button", { name: "+1 tip for Pat Lee" }));

      expect(await screen.findByText(/Pat Lee: Their rank in MatIQ has changed/)).toBeInTheDocument();
    });

    it("offers to undo a step given lately, and only that", async () => {
      const stepped = { ...pat, beltTips: 3, undo: { at: "2026-12-04T19:30:00-06:00", from: { belt: "blue", beltTips: 2 } } };
      const first = { ...PAT, name: "New Rank", member: "new_rank", belt: "white", beltTips: 1, undo: { at: "2026-12-04T19:31:00-06:00", from: null } };
      const untouched = { ...PAT, name: "Sam Hill", member: "sam_hill", undo: null };
      const onUndoRank = vi.fn().mockResolvedValue();
      render(
        <RankReviewSection
          data={rows([
            signup("Pat Lee", { matchedBy: "email", members: [stepped] }),
            signup("New Rank", { matchedBy: "email", members: [first] }),
            signup("Sam Hill", { matchedBy: "email", members: [untouched] }),
          ])}
          onAwardTip={vi.fn()}
          onUndoRank={onUndoRank}
        />
      );

      expect(screen.getAllByRole("button", { name: /^Undo for/ })).toHaveLength(2);
      expect(screen.getByRole("button", { name: "Undo for New Rank: back to no rank" })).toHaveTextContent("Undo (was no rank)");
      // The step button is still there: two tips in one night is allowed.
      expect(screen.getByRole("button", { name: "+1 tip for Pat Lee" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Undo for Pat Lee: back to Blue, 2 stripes" }));

      expect(onUndoRank).toHaveBeenCalledWith(stepped);
      expect(await screen.findByText("Pat Lee is back to Blue, 2 stripes in MatIQ.")).toBeInTheDocument();
    });

    it("says why when the undo was refused", async () => {
      const stepped = { ...pat, beltTips: 3, undo: { at: "2026-12-04T19:30:00-06:00", from: { belt: "blue", beltTips: 2 } } };
      const onUndoRank = vi.fn().mockRejectedValue(new Error("Their rank in MatIQ has changed since this page loaded. Nothing was undone."));
      render(
        <RankReviewSection
          data={rows([signup("Pat Lee", { matchedBy: "email", members: [stepped] })])}
          onAwardTip={vi.fn()}
          onUndoRank={onUndoRank}
        />
      );

      fireEvent.click(screen.getByRole("button", { name: /^Undo for Pat Lee/ }));

      expect(await screen.findByText(/Pat Lee: Their rank in MatIQ has changed .* Nothing was undone/)).toBeInTheDocument();
    });

    it("promotes a full belt to the next colour", async () => {
      const full = { ...PAT, name: "Full Belt", member: "full_belt", beltTips: 4 };
      const onAwardTip = vi.fn().mockResolvedValue();
      render(<RankReviewSection data={rows([signup("Full Belt", { matchedBy: "email", members: [full] })])} onAwardTip={onAwardTip} />);

      fireEvent.click(screen.getByRole("button", { name: "Promote to Purple for Full Belt" }));

      expect(onAwardTip).toHaveBeenCalledWith(full, { belt: "purple", beltTips: 0 });
      expect(await screen.findByText("Full Belt is now Purple in MatIQ.")).toBeInTheDocument();
    });

    it("gives somebody with no rank in MatIQ the rank on their form, and a step", async () => {
      const none = { ...PAT, name: "No Rank", member: "no_rank", belt: null, beltTips: null };
      const onAwardTip = vi.fn().mockResolvedValue();
      render(
        <RankReviewSection
          data={rows([
            signup("No Rank", { matchedBy: "email", members: [none], formRank: { belt: "blue", beltTips: 2 } }),
            signup("Full Form", {
              matchedBy: "email",
              members: [{ ...none, name: "Full Form", member: "full_form" }],
              formRank: { belt: "white", beltTips: 4 },
            }),
          ])}
          onAwardTip={onAwardTip}
        />
      );

      fireEvent.click(screen.getByRole("button", { name: "Set Blue, 3 stripes for No Rank" }));

      expect(onAwardTip).toHaveBeenCalledWith(none, { belt: "blue", beltTips: 3 });
      // Four tips on the form is a new belt.
      expect(screen.getByRole("button", { name: "Set Blue for Full Form" })).toBeInTheDocument();
    });

    it("has no button at the top rank, with no rank anywhere, or for somebody not found", () => {
      render(
        <RankReviewSection
          data={rows([
            signup("Top Dog", { matchedBy: "email", members: [{ ...PAT, name: "Top Dog", member: "top_dog", belt: "black", beltTips: 6 }] }),
            signup("No Rank", { matchedBy: "email", members: [{ ...PAT, name: "No Rank", member: "no_rank", belt: null, beltTips: null }] }),
            signup("New Person"),
          ])}
          onAwardTip={vi.fn()}
        />
      );

      expect(screen.queryAllByRole("button", { name: /for (Top Dog|No Rank|New Person)/ })).toHaveLength(0);
      expect(screen.getByText("Top rank")).toBeInTheDocument();
      expect(screen.getByText("No rank in MatIQ or on the form")).toBeInTheDocument();
    });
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
