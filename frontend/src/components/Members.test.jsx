import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import MembersSection from "./Members.jsx";

const DATA = {
  configured: true,
  fetchedAt: "2026-09-11T12:00:00Z",
  members: {
    totals: { members: 1, children: 1, allTimeMembers: 3, coaches: 2, monthlyRevenue: 3591.67 },
    timeline: [
      { month: "2026-08", partial: false, members: 1, children: 0, joined: 1, left: 0 },
      { month: "2026-09", partial: true, members: 1, children: 1, joined: 0, left: 0 },
    ],
    current: [
      {
        email: "pat@example.com",
        name: "Pat Lee",
        plans: ["Physical Membership"],
        addChild: true,
        memberSince: "2026-08-01T12:00:00Z",
        lastChargedAt: "2026-09-01T12:00:00Z",
        monthlyAmount: 125,
        annualAmount: 0,
        note: "Pays for two kids",
        coupons: [
          { name: "Family half off", code: "FAMILY50" },
          { name: "LOYAL", code: "loyal" },
          { name: "Founders rate", code: "" },
        ],
      },
    ],
  },
  sales: {
    months: [
      { month: "2026-08", partial: false, memberships: 100, retail: 5, events: 40, total: 145 },
      { month: "2026-09", partial: true, memberships: 125, retail: 0, events: 0, total: 125 },
    ],
    totals: {
      thisMonth: 125,
      last12: { memberships: 1225, retail: 5, events: 40, total: 1270 },
      allTime: { memberships: 1225, retail: 5, events: 40, total: 1270 },
    },
  },
};

describe("MembersSection", () => {
  it("lists current members with Add Child in its own column", () => {
    render(<MembersSection data={DATA} loading={false} error="" onRefresh={() => {}} />);

    const row = screen.getByRole("row", { name: /pat lee/i });
    const cells = within(row).getAllByRole("cell").map((c) => c.textContent);
    expect(cells.slice(0, 4)).toEqual(["Pat Lee", "pat@example.com", "Physical Membership", "Yes"]);
    expect(cells[5]).toBe("$125/mo");
    // The coupon's name, with its code when the two differ.
    expect(cells[6]).toBe("Family half off (FAMILY50), LOYAL, Founders rate");
  });

  it("shows sales totals split by category", () => {
    render(<MembersSection data={DATA} loading={false} error="" onRefresh={() => {}} />);

    expect(screen.getByRole("heading", { name: /sales by month/i })).toBeInTheDocument();
    expect(screen.getByText("$1,270")).toBeInTheDocument();
    expect(screen.getByText("Retail, 12 months")).toBeInTheDocument();
  });

  it("shows monthly membership revenue in place of an all-time count", () => {
    render(<MembersSection data={DATA} loading={false} error="" onRefresh={() => {}} />);

    const tile = screen.getByText("Monthly membership revenue").closest(".viz-tile");
    expect(within(tile).getByText("$3,592")).toBeInTheDocument();
    expect(screen.queryByText(/members all time/i)).not.toBeInTheDocument();
  });

  it("captions every cell, so the phone card layout can label them", () => {
    render(<MembersSection data={DATA} loading={false} error="" onRefresh={() => {}} />);

    const row = screen.getByRole("row", { name: /pat lee/i });
    const labels = within(row)
      .getAllByRole("cell")
      .map((cell) => cell.getAttribute("data-label"));
    expect(labels).toEqual(["Name", "Email", "Plan", "Add Child", "Member since", "Paying", "Coupon", "Last charged", "Notes"]);
  });

  it("shows each member's note and saves a change when the box is left", async () => {
    const onSaveNote = vi.fn().mockResolvedValue();
    render(<MembersSection data={DATA} loading={false} error="" onRefresh={() => {}} onSaveNote={onSaveNote} />);

    const box = screen.getByRole("textbox", { name: "Notes for Pat Lee" });
    expect(box).toHaveValue("Pays for two kids");

    // Leaving it untouched saves nothing.
    fireEvent.blur(box);
    expect(onSaveNote).not.toHaveBeenCalled();

    fireEvent.change(box, { target: { value: "  Away until March " } });
    fireEvent.blur(box);

    expect(onSaveNote).toHaveBeenCalledWith("pat@example.com", "Away until March");
    await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument());
    expect(box).toHaveValue("Away until March");
  });

  it("keeps what was typed and says so when a note does not save", async () => {
    const onSaveNote = vi.fn().mockRejectedValueOnce(new Error("Could not save the note.")).mockResolvedValue();
    render(<MembersSection data={DATA} loading={false} error="" onRefresh={() => {}} onSaveNote={onSaveNote} />);

    const box = screen.getByRole("textbox", { name: "Notes for Pat Lee" });
    fireEvent.change(box, { target: { value: "Injured" } });
    fireEvent.blur(box);

    await waitFor(() => expect(screen.getByText(/could not save the note/i)).toBeInTheDocument());
    expect(box).toHaveValue("Injured");

    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument());
    expect(onSaveNote).toHaveBeenCalledTimes(2);
  });

  it("flags a failed or overdue payment under the last charge", () => {
    const member = DATA.members.current[0];
    const withMembers = (current) => ({ ...DATA, members: { ...DATA.members, current } });
    const { rerender } = render(<MembersSection data={DATA} loading={false} error="" onRefresh={() => {}} />);
    expect(document.querySelector(".member-payment-warning")).toBeNull();

    rerender(
      <MembersSection
        data={withMembers([{ ...member, paymentFailedAt: "2026-10-01T12:00:00Z", renewalOverdue: true }])}
        loading={false}
        error=""
        onRefresh={() => {}}
      />
    );
    const failed = screen.getByText(/^Payment failed /);
    expect(failed).toHaveClass("member-payment-warning");
    expect(screen.queryByText("Renewal overdue")).not.toBeInTheDocument();

    rerender(
      <MembersSection
        data={withMembers([{ ...member, renewalOverdue: true }])}
        loading={false}
        error=""
        onRefresh={() => {}}
      />
    );
    expect(screen.getByText("Renewal overdue")).toHaveClass("member-payment-warning");
  });

  describe("emailing about a payment", () => {
    const DRAFT = { subject: "Your payment didn't go through", body: "Hi {name},\n\nPlease update your card." };
    const overdue = (extra = {}) => ({
      ...DATA,
      paymentEmail: DRAFT,
      members: { ...DATA.members, current: [{ ...DATA.members.current[0], renewalOverdue: true, ...extra }] },
    });
    const show = (data, onSendPaymentEmail = vi.fn().mockResolvedValue()) => {
      render(
        <MembersSection data={data} loading={false} error="" onRefresh={() => {}} onSendPaymentEmail={onSendPaymentEmail} />
      );
      return onSendPaymentEmail;
    };

    it("opens a draft with their name in it and sends what was left in the boxes", async () => {
      const onSend = show(overdue());
      expect(screen.queryByText(/^Emailed /)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Email them" }));
      const form = screen.getByRole("form", { name: "Email Pat Lee" });
      expect(within(form).getByLabelText("Subject")).toHaveValue(DRAFT.subject);
      const message = within(form).getByLabelText("Message");
      expect(message).toHaveValue("Hi Pat,\n\nPlease update your card.");
      // Nothing goes until Send is pressed.
      expect(onSend).not.toHaveBeenCalled();

      fireEvent.change(message, { target: { value: "Hi Pat, your card bounced." } });
      fireEvent.click(within(form).getByRole("button", { name: "Send email" }));

      expect(onSend).toHaveBeenCalledWith("pat@example.com", {
        subject: DRAFT.subject,
        body: "Hi Pat, your card bounced.",
      });
      await waitFor(() => expect(screen.queryByRole("form", { name: "Email Pat Lee" })).not.toBeInTheDocument());
    });

    it("keeps the draft open and says so when it does not send", async () => {
      show(overdue(), vi.fn().mockRejectedValue(new Error("The email could not be sent.")));

      fireEvent.click(screen.getByRole("button", { name: "Email them" }));
      fireEvent.click(screen.getByRole("button", { name: "Send email" }));

      await waitFor(() => expect(screen.getByText("The email could not be sent.")).toBeInTheDocument());
      expect(screen.getByRole("form", { name: "Email Pat Lee" })).toBeInTheDocument();
    });

    it("shows when they were last emailed", () => {
      show(overdue({ paymentEmailSentAt: "2026-10-02T12:00:00Z" }));

      expect(screen.getByText(/^Emailed /)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Email them again" })).toBeInTheDocument();
    });

    it("offers no email to a member who is paid up, or when the server cannot send mail", () => {
      show({ ...overdue({ renewalOverdue: false }) });
      expect(screen.queryByRole("button", { name: /email them/i })).not.toBeInTheDocument();

      show({ ...overdue(), paymentEmail: null });
      expect(screen.getByText("Renewal overdue")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /email them/i })).not.toBeInTheDocument();
    });
  });

  it("sorts by a column when its heading is clicked, and the other way on a second click", () => {
    const pat = DATA.members.current[0];
    const current = [
      { ...pat, name: "Pat Lee", email: "pat@example.com", monthlyAmount: 125, note: "", lastChargedAt: "2026-09-03T12:00:00Z" },
      { ...pat, name: "Al Young", email: "al@example.com", monthlyAmount: 0, annualAmount: 1200, note: "Zebra", lastChargedAt: "2026-09-09T12:00:00Z" },
      { ...pat, name: "Sam Roe", email: "sam@example.com", monthlyAmount: 75, note: "apple", lastChargedAt: "2026-08-20T12:00:00Z" },
    ];
    render(
      <MembersSection data={{ ...DATA, members: { ...DATA.members, current } }} loading={false} error="" onRefresh={() => {}} />
    );
    const names = () =>
      screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[0].textContent);
    const heading = (name) => screen.getByRole("columnheader", { name: new RegExp(`^${name}`) });
    const click = (name) => fireEvent.click(within(heading(name)).getByRole("button"));

    // To begin with, whoever was charged most recently comes first.
    expect(names()).toEqual(["Al Young", "Pat Lee", "Sam Roe"]);
    expect(heading("Last charged")).toHaveAttribute("aria-sort", "descending");

    // A click on that heading turns it round: longest ago first.
    click("Last charged");
    expect(names()).toEqual(["Sam Roe", "Pat Lee", "Al Young"]);

    click("Name");
    expect(names()).toEqual(["Al Young", "Pat Lee", "Sam Roe"]);

    // A year paid up front is weighed as a month of it: $100.
    click("Paying");
    expect(names()).toEqual(["Sam Roe", "Al Young", "Pat Lee"]);
    click("Paying");
    expect(names()).toEqual(["Pat Lee", "Al Young", "Sam Roe"]);
    expect(heading("Paying")).toHaveAttribute("aria-sort", "descending");
    expect(heading("Last charged")).not.toHaveAttribute("aria-sort");

    // Text ignores capitals, and a member with no note goes last both ways.
    click("Notes");
    expect(names()).toEqual(["Sam Roe", "Al Young", "Pat Lee"]);
    click("Notes");
    expect(names()).toEqual(["Al Young", "Sam Roe", "Pat Lee"]);
  });

  it("says how many coaches were left out of the count", () => {
    render(<MembersSection data={DATA} loading={false} error="" onRefresh={() => {}} />);

    expect(screen.getByText("2 coaches on the coach discount not counted")).toBeInTheDocument();
  });

  it("keeps waiver conversion off the membership page", () => {
    render(<MembersSection data={DATA} loading={false} error="" onRefresh={() => {}} />);

    expect(screen.queryByText(/waivers to members/i)).not.toBeInTheDocument();
  });

  it("refreshes on request", () => {
    const onRefresh = vi.fn();
    render(<MembersSection data={DATA} loading={false} error="" onRefresh={onRefresh} />);

    screen.getByRole("button", { name: /refresh/i }).click();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("says when Squarespace is not connected", () => {
    render(<MembersSection data={{ configured: false }} loading={false} error="" onRefresh={() => {}} />);

    expect(screen.getByText(/squarespace is not connected/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /refresh/i })).not.toBeInTheDocument();
  });
});
