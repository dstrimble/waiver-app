import request from "supertest";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/db.js", () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } }));
vi.mock("../src/mailer.js", () => ({
  isMailerConfigured: () => true,
  sendMail: vi.fn(),
  getMailerConfig: () => ({ enabled: true }),
  resetMailerTransport: () => {},
}));

import { createApp } from "../src/app.js";
import { buildRankReview, formRankOrder, rankReviewRows } from "../src/rankReview.js";
import { emailKey, nameTier } from "../src/memberMatch.js";
import { rankReviewPdfFilename, rankReviewTable, renderRankReviewPdf } from "../src/rankReviewPdf.js";
import { getRosterConfig, resetRosterCache } from "../src/matTrackerRoster.js";
import { resetSquarespaceCache } from "../src/squarespace.js";

// Orders in the shape the Squarespace client hands over.
function order(name, email, extra = {}, item = {}) {
  return {
    id: `order-${name}`,
    createdOn: "2026-11-20T15:00:00Z",
    email,
    name,
    paymentState: "PAID",
    items: [
      { product: "Rank Review - December", type: "SERVICE", unitPrice: 40, quantity: 1, paid: 40, answers: [], ...item },
    ],
    ...extra,
  };
}

// Roster rows in the shape MatIQ sends.
function member(name, email, extra = {}) {
  return {
    member: name.toLowerCase().replace(/ /g, "_"),
    name,
    email,
    guardian_email: "",
    belt: "blue",
    belt_tips: 2,
    rank_since: "2026-06-01T10:00:00-05:00",
    classes_total: 80,
    classes_30_days: 9,
    classes_90_days: 25,
    classes_since_rank: 40,
    first_class: "2025-01-10",
    last_class: "2026-11-27",
    ...extra,
  };
}

describe("rank review sign-ups", () => {
  it("lists who signed up with the rank and attendance MatIQ has for their email", () => {
    const [event] = buildRankReview([order("Pat Lee", "pat@example.com")], [member("Pat Lee", "pat@example.com")]);

    expect(event).toMatchObject({ product: "Rank Review - December", places: 1, found: 1 });
    expect(event.signups[0]).toMatchObject({
      name: "Pat Lee",
      email: "pat@example.com",
      signedUpAt: "2026-11-20T15:00:00Z",
      paid: 40,
      matchedBy: "email",
      members: [
        {
          name: "Pat Lee",
          belt: "blue",
          beltTips: 2,
          rankSince: "2026-06-01T10:00:00-05:00",
          classesSinceRank: 40,
          classes30Days: 9,
          classes90Days: 25,
          classesTotal: 80,
          lastClass: "2026-11-27",
        },
      ],
    });
  });

  it("lists sign-ups by the rank typed on the sign-up form, however it was typed", () => {
    const typed = [
      "Blue belt. 4 tips",
      "Purple 1 tip",
      "Purple belt 2 tip",
      "Brown Belt, 1 tip.",
      "Jennifer - blue 1 tips",
      "white with 3 tips",
      "Blue belt, no stripes. Still terrible but getting better",
      "Purple 0",
      "Blue one tip",
      "White belt no tips",
    ];
    const orders = typed.map((value, i) =>
      order(`Person ${i}`, `p${i}@example.com`, {}, { answers: [{ label: "Current Belt Rank with tips", value }] })
    );
    // MatIQ says black belt for the first one: the form still decides.
    const roster = [member("Person 0", "p0@example.com", { belt: "black", belt_tips: 2 })];

    const [event] = buildRankReview(orders, roster);

    expect(event.signups.map((s) => s.answers[0].value)).toEqual([
      "White belt no tips",
      "white with 3 tips",
      "Blue belt, no stripes. Still terrible but getting better",
      "Jennifer - blue 1 tips",
      "Blue one tip",
      "Blue belt. 4 tips",
      "Purple 0",
      "Purple 1 tip",
      "Purple belt 2 tip",
      "Brown Belt, 1 tip.",
    ]);
    expect(rankReviewRows(event).map((row) => row.signup.name)).toEqual(event.signups.map((s) => s.name));
  });

  it("reads a rank only from a question about belt or rank", () => {
    expect(formRankOrder([{ label: "Student name", value: "Sam Brown" }])).toBeNull();
    expect(formRankOrder([{ label: "Belt", value: "not sure" }])).toBeNull();
    expect(formRankOrder([{ label: "Current rank", value: "BLACK, two degrees" }])).toBe(402);
  });

  it("puts each person of a family in their own place when the form gives no rank", () => {
    const roster = [
      member("Pat Lee", "pat@example.com", { belt: "purple", belt_tips: 0 }),
      member("Max Lee", "", { guardian_email: "pat@example.com", belt: "white", belt_tips: 1 }),
      member("Sam Hill", "sam@example.com", { belt: "blue", belt_tips: 0 }),
    ];

    const [event] = buildRankReview(
      [order("Pat Lee", "pat@example.com"), order("Sam Hill", "sam@example.com"), order("New Person", "new@example.com")],
      roster
    );

    expect(rankReviewRows(event).map((row) => row.member?.name ?? "not found")).toEqual([
      "Max Lee",
      "Sam Hill",
      "Pat Lee",
      "not found",
    ]);
  });

  describe("finding people MatIQ wrote differently", () => {
    const found = (o, roster) => {
      const [event] = buildRankReview([o], roster);
      return [event.signups[0].matchedBy, event.signups[0].members.map((m) => m.name)];
    };
    const rank = (value) => ({ answers: [{ label: "Current Belt Rank with tips", value }] });

    it("treats a Gmail address with dots or a plus tag as the same address", () => {
      expect(emailKey("Pat.Lee+gym@GoogleMail.com")).toBe("patlee@gmail.com");
      expect(emailKey("pat.lee@work.example")).toBe("pat.lee@work.example");
      expect(found(order("Pat Lee", "pat.lee+bjj@gmail.com"), [member("Patty", "patlee@gmail.com")])).toEqual([
        "email",
        ["Patty"],
      ]);
    });

    it("finds a nickname, a middle name, an accent and a typo, and says the name was only close", () => {
      const roster = [
        member("Mike O'Brien", "mike@home.example"),
        member("Maria Elena García López", "maria@home.example"),
        member("Jonathon Whitaker", "jon@home.example"),
        member("Sam Hill", "sam@home.example"),
      ];

      expect(found(order("Michael OBrien", "m@work.example"), roster)).toEqual(["close", ["Mike O'Brien"]]);
      expect(found(order("Maria Garcia", "mg@work.example"), roster)).toEqual(["close", ["Maria Elena García López"]]);
      expect(found(order("Jonathan Whitaker", "jw@work.example"), roster)).toEqual(["close", ["Jonathon Whitaker"]]);
      expect(found(order("S Hill", "s@work.example"), roster)).toEqual(["close", ["Sam Hill"]]);
    });

    it("finds somebody by their account name when they go by something else in MatIQ", () => {
      const roster = [member("Big Mike", "mike@home.example", { member: "michael_barre" })];

      expect(found(order("Michael Barre", "m@work.example"), roster)).toEqual(["name", ["Big Mike"]]);
    });

    it("finds a name with an accent however the accent was typed, or left off", () => {
      const roster = [member("Michael Barr\u00e9", "michael@home.example")];

      for (const typed of ["Michael Barre", "michael barr\u00e9", "Michael Barre\u0301", "Michael Barre'", "Michael Barre\u00b4"]) {
        expect(found(order(typed, "m@work.example"), roster)).toEqual(["name", ["Michael Barr\u00e9"]]);
      }
    });

    it("reads a first name on the form as one of the buyer's family", () => {
      const roster = [
        member("Jennifer Stone", "jen@home.example", { belt: "blue", belt_tips: 1 }),
        member("Rob Stone", "rob@home.example"),
      ];

      // A different email from either of theirs, so only the names can find her.
      expect(found(order("Rob Stone", "stones@work.example", {}, rank("Jennifer - blue 1 tips")), roster)).toEqual([
        "form",
        ["Jennifer Stone"],
      ]);
    });

    it("narrows a family on one email to the one the form mentions", () => {
      const roster = [
        member("Rob Stone", "rob@home.example"),
        member("Jenny Stone", "", { guardian_email: "rob@home.example" }),
        member("Max Stone", "", { guardian_email: "rob@home.example" }),
      ];

      expect(found(order("Rob Stone", "rob@home.example", {}, rank("Jenny - blue 1 tips")), roster)).toEqual([
        "form",
        ["Jenny Stone"],
      ]);
      expect(found(order("Rob Stone", "rob@home.example", {}, rank("Blue 1 tip")), roster)[0]).toBe("email");
    });

    it("does not guess between different people", () => {
      expect(nameTier("pat lee", "pat lee")).toBe(1);
      expect(nameTier("pat lee", "sam lee")).toBe(0);
      expect(nameTier("pat lee", "pat hill")).toBe(0);
      expect(nameTier("mike smith", "michael smyth")).toBe(0);
      expect(nameTier("lee", "pat lee")).toBe(0);
      expect(found(order("Dana Cole", "dana@work.example"), [member("Dan Coleman", "dan@home.example")])).toEqual([
        null,
        [],
      ]);
    });
  });

  it("only counts products named rank review, and not refunded ones", () => {
    const orders = [
      order("Pat Lee", "pat@example.com"),
      order("Sam Hill", "sam@example.com", {}, { product: "Leg Lock Seminar" }),
      order("Ann Roe", "ann@example.com", { paymentState: "REFUNDED" }),
    ];

    const events = buildRankReview(orders);

    expect(events).toHaveLength(1);
    expect(events[0].signups.map((s) => s.name)).toEqual(["Pat Lee"]);
  });

  it("keeps each review apart, the one with the latest sign-up first", () => {
    const orders = [
      order("Pat Lee", "pat@example.com", { createdOn: "2026-06-01T15:00:00Z" }, { product: "Rank Review - June" }),
      order("Sam Hill", "sam@example.com"),
      order("Ann Roe", "ann@example.com", {}, { quantity: 2 }),
    ];

    const events = buildRankReview(orders);

    expect(events.map((e) => [e.product, e.places])).toEqual([
      ["Rank Review - December", 3],
      ["Rank Review - June", 1],
    ]);
  });

  it("shows the whole household when a parent's email covers several people", () => {
    const roster = [
      member("Pat Lee", "pat@example.com", { belt: null, belt_tips: null }),
      member("Max Lee", "", { guardian_email: "pat@example.com", belt: "white" }),
      member("Sam Hill", "sam@example.com"),
    ];

    const [event] = buildRankReview([order("Pat Lee", "pat@example.com")], roster);

    expect(event.signups[0].matchedBy).toBe("email");
    // The one with no rank on file goes after the one with a rank.
    expect(event.signups[0].members.map((m) => m.name)).toEqual(["Max Lee", "Pat Lee"]);
  });

  it("lists sign-ups by rank, lowest first, then no rank on file, then not found", () => {
    const roster = [
      member("Ann Roe", "ann@example.com", { belt: "black", belt_tips: 1 }),
      member("Bo Park", "bo@example.com", { belt: "blue", belt_tips: 3 }),
      member("Cy Diaz", "cy@example.com", { belt: "blue", belt_tips: 0 }),
      member("Di Kim", "di@example.com", { belt: null, belt_tips: null }),
      member("Ed Fox", "ed@example.com", { belt: "white", belt_tips: 4 }),
      member("Flo Ng", "flo@example.com", { belt: "Purple", belt_tips: 0 }),
      member("Gus Ray", "gus@example.com", { belt: "blue", belt_tips: 3 }),
    ];
    const orders = [
      order("Aaron New", "aaron@example.com"),
      ...roster.map((m) => order(m.name, m.email)),
    ];

    const [event] = buildRankReview(orders, roster);

    expect(event.signups.map((s) => s.name)).toEqual([
      "Ed Fox",
      "Cy Diaz",
      "Bo Park",
      "Gus Ray",
      "Flo Ng",
      "Ann Roe",
      "Di Kim",
      "Aaron New",
    ]);
  });

  it("picks the person named on the sign-up form over the buyer", () => {
    const roster = [
      member("Pat Lee", "pat@example.com"),
      member("Max Lee", "", { guardian_email: "pat@example.com", belt: "white" }),
    ];
    const answers = [{ label: "Student name", value: " max  LEE " }];

    const [event] = buildRankReview([order("Pat Lee", "pat@example.com", {}, { answers })], roster);

    expect(event.signups[0]).toMatchObject({ matchedBy: "form", answers });
    expect(event.signups[0].members.map((m) => m.name)).toEqual(["Max Lee"]);
  });

  it("falls back to the buyer's name when MatIQ has a different email", () => {
    const [event] = buildRankReview(
      [order("pat  lee", "work@example.com")],
      [member("Pat Lee", "pat@example.com")]
    );

    expect(event.signups[0]).toMatchObject({ matchedBy: "name", members: [{ name: "Pat Lee" }] });
  });

  it("says so when nobody in MatIQ matches", () => {
    const [event] = buildRankReview([order("New Person", "new@example.com")], [member("Pat Lee", "pat@example.com")]);

    expect(event.found).toBe(0);
    expect(event.signups[0]).toMatchObject({ matchedBy: null, members: [] });
  });

  it("does not hand over a member's email or MatIQ key", () => {
    const [event] = buildRankReview([order("Pat Lee", "pat@example.com")], [member("Pat Lee", "pat@example.com")]);

    expect(Object.keys(event.signups[0].members[0])).not.toEqual(expect.arrayContaining(["email", "member"]));
  });
});

describe("GET /api/admin/rank-review", () => {
  const auth = (req) => req.set("x-admin-passcode", "changeme");

  const squarespacePage = {
    ok: true,
    json: () =>
      Promise.resolve({
        result: [
          {
            id: "o1",
            createdOn: "2026-11-20T15:00:00Z",
            customerEmail: " Pat@Example.com ",
            billingAddress: { firstName: "Pat", lastName: "Lee" },
            paymentState: "PAID",
            subtotal: { value: "40.00" },
            discountTotal: { value: "0.00" },
            lineItems: [
              {
                productName: "Rank Review - December",
                lineItemType: "SERVICE",
                unitPricePaid: { value: "40.00" },
                quantity: 1,
                variantOptions: [{ optionName: "Class", value: "Adults" }],
                customizations: [
                  { label: "Student name", value: "Pat Lee" },
                  { label: "Notes", value: "" },
                ],
              },
            ],
          },
        ],
        pagination: { hasNextPage: false },
      }),
  };
  const rosterReply = { ok: true, json: () => Promise.resolve({ members: [member("Pat Lee", "pat@example.com")] }) };

  function stubFetch(roster = rosterReply) {
    const fetchMock = vi.fn((url) =>
      Promise.resolve(String(url).includes("squarespace.com") ? squarespacePage : roster)
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  beforeEach(() => {
    resetSquarespaceCache();
    resetRosterCache();
    process.env.ADMIN_PASSCODE = "changeme";
    process.env.SQUARESPACE_API_KEY = "test-key";
    process.env.SPARTRACKER_WAIVER_URL = "https://mattracker.example.com/api/waiver-signed";
    process.env.SPARTRACKER_ROSTER_TOKEN = "roster-token";
  });

  afterEach(() => {
    delete process.env.SQUARESPACE_API_KEY;
    delete process.env.SPARTRACKER_WAIVER_URL;
    delete process.env.SPARTRACKER_ROSTER_URL;
    delete process.env.SPARTRACKER_ROSTER_TOKEN;
    vi.unstubAllGlobals();
  });

  it("requires an admin", async () => {
    const res = await request(createApp()).get("/api/admin/rank-review");
    expect(res.status).toBe(401);
  });

  it("joins Squarespace sign-ups to the MatIQ roster", async () => {
    const fetchMock = stubFetch();

    const res = await auth(request(createApp()).get("/api/admin/rank-review"));

    expect(res.status).toBe(200);
    expect(res.body.matTracker).toMatchObject({ configured: true });
    expect(res.body.events[0].signups[0]).toMatchObject({
      name: "Pat Lee",
      email: "pat@example.com",
      answers: [
        { label: "Class", value: "Adults" },
        { label: "Student name", value: "Pat Lee" },
      ],
      matchedBy: "form",
      members: [{ name: "Pat Lee", belt: "blue", beltTips: 2 }],
    });
    // The roster is read from MatIQ's own address, with the roster token.
    const rosterCall = fetchMock.mock.calls.find(([url]) => String(url).includes("mattracker"));
    expect(rosterCall[0]).toBe("https://mattracker.example.com/api/roster");
    expect(rosterCall[1].headers.Authorization).toBe("Bearer roster-token");
  });

  describe("awarding a tip", () => {
    const tip = (body) => auth(request(createApp()).post("/api/admin/rank-review/tip")).send(body);
    const PAT_RANK = { member: "pat_lee", belt: "blue", beltTips: 2 };

    function stubTip(status, body) {
      const fetchMock = vi.fn((url) => {
        if (String(url).includes("squarespace.com")) return Promise.resolve(squarespacePage);
        if (String(url).endsWith("/api/rank/tip")) {
          return Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });
        }
        return Promise.resolve(rosterReply);
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    beforeEach(() => {
      process.env.SPARTRACKER_RANK_TOKEN = "rank-token";
    });
    afterEach(() => {
      delete process.env.SPARTRACKER_RANK_TOKEN;
    });

    it("requires an admin", async () => {
      stubTip(200, {});
      const res = await request(createApp()).post("/api/admin/rank-review/tip").send(PAT_RANK);
      expect(res.status).toBe(401);
    });

    it("tells the page whether tips can be awarded, and which member each row is", async () => {
      stubFetch();
      const on = await auth(request(createApp()).get("/api/admin/rank-review"));
      expect(on.body.matTracker.canAwardTips).toBe(true);
      expect(on.body.events[0].signups[0].members[0].member).toBe("pat_lee");

      delete process.env.SPARTRACKER_RANK_TOKEN;
      const off = await auth(request(createApp()).get("/api/admin/rank-review"));
      expect(off.body.matTracker.canAwardTips).toBe(false);
    });

    it("sends MatIQ the member and the rank on show, with the rank token", async () => {
      const fetchMock = stubTip(200, {
        status: "awarded", member: "pat_lee", name: "Pat Lee", belt: "blue", belt_tips: 3,
        rank_since: "2026-12-04T19:30:00-06:00",
      });

      const res = await tip(PAT_RANK);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: "awarded",
        rank: { member: "pat_lee", name: "Pat Lee", belt: "blue", beltTips: 3, rankSince: "2026-12-04T19:30:00-06:00" },
      });
      const [url, options] = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/api/rank/tip"));
      expect(url).toBe("https://mattracker.example.com/api/rank/tip");
      expect(options.method).toBe("POST");
      expect(options.headers.Authorization).toBe("Bearer rank-token");
      expect(JSON.parse(options.body)).toEqual({
        member: "pat_lee",
        from: { belt: "blue", belt_tips: 2 },
        to: { belt: "blue", belt_tips: 3 },
        awarded_by: "passcode",
      });
    });

    it("reads the roster afresh after a tip", async () => {
      const fetchMock = stubTip(200, { status: "awarded", member: "pat_lee", belt: "blue", belt_tips: 3 });
      const rosterCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/api/roster")).length;

      await auth(request(createApp()).get("/api/admin/rank-review"));
      await auth(request(createApp()).get("/api/admin/rank-review"));
      expect(rosterCalls()).toBe(1);

      await tip(PAT_RANK);
      await auth(request(createApp()).get("/api/admin/rank-review"));
      expect(rosterCalls()).toBe(2);
    });

    it("adds nothing when MatIQ says the rank has moved, and says so", async () => {
      stubTip(409, { status: "rank_changed", member: "pat_lee", name: "Pat Lee", belt: "blue", belt_tips: 3 });

      const res = await tip(PAT_RANK);

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ status: "rank_changed", rank: { belt: "blue", beltTips: 3 } });
      expect(res.body.error).toMatch(/has changed since this page loaded/);
    });

    const sent = (fetchMock) =>
      JSON.parse(fetchMock.mock.calls.find(([u]) => String(u).endsWith("/api/rank/tip"))[1].body);

    it("asks MatIQ for the next belt from a full one", async () => {
      const fetchMock = stubTip(200, { status: "awarded", member: "pat_lee", belt: "purple", belt_tips: 0 });

      const res = await tip({ member: "pat_lee", belt: "blue", beltTips: 4 });

      expect(res.status).toBe(200);
      expect(res.body.rank).toMatchObject({ belt: "purple", beltTips: 0 });
      expect(sent(fetchMock)).toMatchObject({
        from: { belt: "blue", belt_tips: 4 },
        to: { belt: "purple", belt_tips: 0 },
      });
    });

    it("gives somebody with no rank in MatIQ the rank the page names", async () => {
      const fetchMock = stubTip(200, { status: "awarded", member: "pat_lee", belt: "blue", belt_tips: 3 });

      const res = await tip({ member: "pat_lee", belt: null, to: { belt: "blue", beltTips: 3 } });

      expect(res.status).toBe(200);
      expect(sent(fetchMock)).toMatchObject({ member: "pat_lee", from: null, to: { belt: "blue", belt_tips: 3 } });
    });

    it("hands the page the rank typed on the form, to work a first rank out from", async () => {
      const page = JSON.parse(JSON.stringify(await squarespacePage.json()));
      page.result[0].lineItems[0].customizations.push({ label: "Current Belt Rank with tips", value: "Blue belt. 9 tips" });
      vi.stubGlobal(
        "fetch",
        vi.fn((url) =>
          Promise.resolve(
            String(url).includes("squarespace.com") ? { ok: true, json: () => Promise.resolve(page) } : rosterReply
          )
        )
      );

      const res = await auth(request(createApp()).get("/api/admin/rank-review"));

      // Nine tips is not a rank; a blue belt carries four.
      expect(res.body.events[0].signups[0].formRank).toEqual({ belt: "blue", beltTips: 4 });
    });

    it("does not ask MatIQ for anything past the top, or without a rank to go on", async () => {
      const fetchMock = stubTip(200, {});

      expect((await tip({ member: "pat_lee", belt: "black", beltTips: 6 })).status).toBe(409);
      expect((await tip({ member: "pat_lee", belt: "blue", beltTips: 9 })).status).toBe(400);
      expect((await tip({ member: "pat_lee", belt: "pink", beltTips: 1 })).status).toBe(400);
      expect((await tip({ member: "pat_lee" })).status).toBe(400);
      expect((await tip({ member: "pat_lee", belt: null, to: { belt: "blue", beltTips: 7 } })).status).toBe(400);
      expect((await tip({ belt: "blue", beltTips: 2 })).status).toBe(400);
      expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/api/rank/tip"))).toBe(false);
    });

    describe("undo", () => {
      const undo = (body) => auth(request(createApp()).post("/api/admin/rank-review/undo")).send(body);

      function stubUndo(status, body) {
        const fetchMock = vi.fn((url) => {
          if (String(url).includes("squarespace.com")) return Promise.resolve(squarespacePage);
          if (String(url).endsWith("/api/rank/undo")) {
            return Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });
          }
          return Promise.resolve(rosterReply);
        });
        vi.stubGlobal("fetch", fetchMock);
        return fetchMock;
      }

      it("requires an admin", async () => {
        stubUndo(200, {});
        const res = await request(createApp()).post("/api/admin/rank-review/undo").send(PAT_RANK);
        expect(res.status).toBe(401);
      });

      it("asks MatIQ to take the step back from the rank on show, and reads the roster afresh", async () => {
        const fetchMock = stubUndo(200, { status: "undone", member: "pat_lee", name: "Pat Lee", belt: "blue", belt_tips: 2 });
        await auth(request(createApp()).get("/api/admin/rank-review"));

        const res = await undo({ member: "pat_lee", belt: "blue", beltTips: 3 });

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ status: "undone", rank: { belt: "blue", beltTips: 2 } });
        const [url, options] = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/api/rank/undo"));
        expect(url).toBe("https://mattracker.example.com/api/rank/undo");
        expect(options.headers.Authorization).toBe("Bearer rank-token");
        expect(JSON.parse(options.body)).toEqual({ member: "pat_lee", from: { belt: "blue", belt_tips: 3 } });

        await auth(request(createApp()).get("/api/admin/rank-review"));
        expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/api/roster"))).toHaveLength(2);
      });

      it("hands back no rank when the step undone was their first", async () => {
        stubUndo(200, { status: "undone", member: "pat_lee", name: "Pat Lee", belt: null, belt_tips: null });

        const res = await undo({ member: "pat_lee", belt: "blue", beltTips: 3 });

        expect(res.body.rank).toMatchObject({ belt: null, beltTips: null });
      });

      it("says so when there is nothing to undo, or the rank has moved", async () => {
        stubUndo(409, { status: "nothing_to_undo", member: "pat_lee", belt: "blue", belt_tips: 3 });
        const nothing = await undo({ member: "pat_lee", belt: "blue", beltTips: 3 });
        expect(nothing.status).toBe(409);
        expect(nothing.body.error).toBe("There is nothing to undo for them.");

        stubUndo(409, { status: "rank_changed", member: "pat_lee", belt: "blue", belt_tips: 4 });
        const moved = await undo({ member: "pat_lee", belt: "blue", beltTips: 3 });
        expect(moved.body.error).toMatch(/Nothing was undone/);
      });

      it("needs a member and the rank they hold", async () => {
        const fetchMock = stubUndo(200, {});

        expect((await undo({ member: "pat_lee" })).status).toBe(400);
        expect((await undo({ belt: "blue", beltTips: 3 })).status).toBe(400);
        expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/api/rank/undo"))).toBe(false);
      });

      it("offers undo for a step given in the last day, and not for an older one", async () => {
        const step = (hoursAgo, from) => ({
          at: new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString(),
          from,
        });
        const roster = [
          member("Pat Lee", "pat@example.com", { review_step: step(1, { belt: "blue", belt_tips: 1 }) }),
          member("Sam Hill", "sam@example.com", { review_step: step(1, null) }),
          member("Ann Roe", "ann@example.com", { review_step: step(30, { belt: "blue", belt_tips: 1 }) }),
          member("Bo Park", "bo@example.com"),
        ];

        const [event] = buildRankReview(roster.map((m) => order(m.name, m.email)), roster);
        const undoFor = Object.fromEntries(event.signups.map((s) => [s.name, s.members[0].undo]));

        expect(undoFor["Pat Lee"]).toMatchObject({ from: { belt: "blue", beltTips: 1 } });
        expect(undoFor["Sam Hill"]).toMatchObject({ from: null });
        expect(undoFor["Ann Roe"]).toBeNull();
        expect(undoFor["Bo Park"]).toBeNull();
      });
    });

    it("says so when tips are not set up, or MatIQ is not answering", async () => {
      stubTip(500, {});
      expect((await tip(PAT_RANK)).status).toBe(502);

      delete process.env.SPARTRACKER_RANK_TOKEN;
      const off = await tip(PAT_RANK);
      expect(off.status).toBe(503);
      expect(off.body.error).toBe("Changing ranks is not set up.");
    });
  });

  it("hands back the newest rank review as a PDF to download", async () => {
    stubFetch();

    const res = await auth(request(createApp()).get("/api/admin/rank-review/pdf")).buffer(true);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toMatch(
      /^attachment; filename="rank-review-december-sign-ups-\d{4}-\d{2}-\d{2}\.pdf"$/
    );
    expect(res.body.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("requires an admin for the PDF, and has none for an unknown review", async () => {
    stubFetch();

    expect((await request(createApp()).get("/api/admin/rank-review/pdf")).status).toBe(401);
    const res = await auth(request(createApp()).get("/api/admin/rank-review/pdf?product=Nope"));
    expect(res.status).toBe(404);
  });

  it("still lists sign-ups when MatIQ is not connected", async () => {
    delete process.env.SPARTRACKER_ROSTER_TOKEN;
    const fetchMock = stubFetch();

    const res = await auth(request(createApp()).get("/api/admin/rank-review"));

    expect(res.body.matTracker).toMatchObject({ configured: false });
    expect(res.body.events[0].signups[0]).toMatchObject({ name: "Pat Lee", members: [] });
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes("squarespace.com"))).toBe(true);
  });

  it("still lists sign-ups, and says why there are no ranks, when MatIQ fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stubFetch({ ok: false, status: 503 });

    const res = await auth(request(createApp()).get("/api/admin/rank-review"));

    expect(res.status).toBe(200);
    expect(res.body.matTracker.error).toMatch(/MatIQ/);
    expect(res.body.events[0].signups).toHaveLength(1);
  });

  it("says Squarespace is not connected without a key", async () => {
    delete process.env.SQUARESPACE_API_KEY;

    const res = await auth(request(createApp()).get("/api/admin/rank-review"));

    expect(res.body).toEqual({ configured: false });
  });

  it("takes its own roster address when one is set", () => {
    process.env.SPARTRACKER_ROSTER_URL = "https://other.example.com/roster";
    expect(getRosterConfig()).toMatchObject({ url: "https://other.example.com/roster", enabled: true });
  });
});

describe("the rank review PDF", () => {
  const event = buildRankReview(
    [order("Ann Roe", "ann@example.com"), order("New Person", "new@example.com")],
    [member("Ann Roe", "ann@example.com"), member("Max Roe", "", { guardian_email: "ann@example.com", belt: "black", belt_tips: 1 })]
  )[0];

  it("prints a row per person, with rank and attendance", () => {
    const { columns, rows } = rankReviewTable(event, { withRanks: true });

    expect(columns.map((c) => c.label)).toEqual([
      "Signed up", "On", "In MatIQ", "Rank now", "Rank since", "Classes since", "Last 30 days", "Last 90 days", "Last class",
    ]);
    const text = rows.map((row) => row.map((cell) => cell.text));
    expect(text).toHaveLength(3);
    expect(text.find((r) => r[2] === "Max Roe")[3]).toBe("Black, 1 degree");
    expect(text.find((r) => r[0] === "New Person")[2]).toBe("Not found");
    expect(rows.find((r) => r[2].text === "Max Roe")[2].note).toBe("One of 2 people on this email");
  });

  it("prints sign-ups alone when MatIQ did not answer", () => {
    const { columns } = rankReviewTable(event, { withRanks: false });
    expect(columns.map((c) => c.label)).toEqual(["Signed up", "On"]);
  });

  it("renders a PDF, running onto more pages for a long list", async () => {
    const many = { ...event, signups: Array.from({ length: 80 }, () => event.signups[0]) };
    const pdf = await renderRankReviewPdf(many, { withRanks: true });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.toString("latin1").match(/\/Type \/Page\b/g).length).toBeGreaterThan(1);
  });

  it("names the file after the review and the day", () => {
    expect(rankReviewPdfFilename({ product: "Rank Review - December" }, new Date("2026-11-29T12:00:00Z"))).toBe(
      "rank-review-december-sign-ups-2026-11-29.pdf"
    );
  });
});
