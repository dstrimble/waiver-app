import crypto from "crypto";
import request from "supertest";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const queryMock = vi.fn();
const sendMailMock = vi.fn();
const verifyIdTokenMock = vi.fn();

vi.mock("google-auth-library", () => ({
  OAuth2Client: class {
    verifyIdToken(...args) {
      return verifyIdTokenMock(...args);
    }
  },
}));

vi.mock("../src/db.js", () => ({
  pool: {
    query: (...args) => queryMock(...args),
  },
}));

vi.mock("../src/mailer.js", () => ({
  isMailerConfigured: () => true,
  sendMail: (...args) => sendMailMock(...args),
  getMailerConfig: () => ({ enabled: true }),
  resetMailerTransport: () => {},
}));

import { createApp } from "../src/app.js";
import { renderWaiverPdf, waiverPdfFilename } from "../src/waiverPdf.js";
import { buildFollowUpEmail, buildGymEmail, buildMemberEmail } from "../src/waiverEmails.js";
import { getFollowUpConfig, sendDueFollowUps } from "../src/followUpEmails.js";
import { WAIVER_PARAGRAPHS, WAIVER_TEXT_VERSION } from "../src/waiverText.js";
import { buildMemberStats } from "../src/memberStats.js";
import { buildSalesStats } from "../src/salesStats.js";
import { buildConversionStats } from "../src/conversionStats.js";
import { resetSquarespaceCache } from "../src/squarespace.js";
import { buildWaiverSignedPayload, syncPendingWaivers } from "../src/matTracker.js";

// 1x1 transparent PNG - a valid stand-in for a drawn signature.
const SIGNATURE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const SUBMISSION = {
  id: 7,
  submittedAt: "2026-07-23T00:00:00.000Z",
  interests: ["BJJ"],
  name: "Jane Doe",
  email: "jane@example.com",
  dateOfBirth: "2000-01-01",
  waiverTextVersion: WAIVER_TEXT_VERSION,
  accepted: true,
  signatureName: "Jane Doe",
  signatureDataUrl: SIGNATURE_PNG,
};

// The route emails after responding, and rendering the PDF first takes several
// ticks, so a single flush races the notification. Poll for the effect instead.
async function waitFor(label, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("waiver api", () => {
  beforeEach(() => {
    queryMock.mockReset();
    sendMailMock.mockReset();
    sendMailMock.mockResolvedValue({ messageId: "<abc@local>", accepted: [], rejected: [] });
    process.env.ADMIN_PASSCODE = "changeme";
    process.env.WAIVER_NOTIFY_EMAIL = "gravitasmma@gmail.com";
  });

  afterEach(() => {
    delete process.env.SIGNUP_URL;
    delete process.env.ACCOUNT_PORTAL_URL;
    delete process.env.IOS_APP_URL;
  });

  it("GET /healthz returns ok", async () => {
    const res = await request(createApp()).get("/healthz");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("POST /api/waivers rejects missing signature", async () => {
    const res = await request(createApp()).post("/api/waivers").send({
      name: "Test",
      email: "test@example.com",
      accepted: true,
      signatureName: "Test",
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/drawn signature/i);
  });

  it("POST /api/waivers stores valid payload", async () => {
    queryMock.mockResolvedValue({ rows: [{ id: 1, submitted_at: "2026-07-23T00:00:00.000Z" }] });

    const res = await request(createApp()).post("/api/waivers").send({
      interests: ["BJJ", "MMA"],
      name: "Jane Doe",
      email: "jane@example.com",
      dateOfBirth: "2000-01-01",
      accepted: true,
      signatureName: "Jane Doe",
      signatureDataUrl: SIGNATURE_PNG,
    });

    expect(res.status).toBe(201);
    expect(res.body.id).toBe(1);

    const [, insertParams] = queryMock.mock.calls[0];
    expect(insertParams).toContain(WAIVER_TEXT_VERSION);
  });

  it("waiver text covers recording and is versioned past v1", async () => {
    const { WAIVER_TEXT_VERSION: version, WAIVER_PARAGRAPHS: paragraphs } =
      await vi.importActual("../src/waiverText.js");

    const recording = paragraphs.find((p) => /Recording of training/.test(p));
    expect(recording).toBeDefined();
    expect(recording).toMatch(/consent to being recorded/i);
    // Scoped to member review: promotional use is explicitly carved out.
    expect(recording).toMatch(/not be used for advertising, marketing/i);
    expect(recording).toMatch(/do not wish to be recorded/i);

    // Rows signed under the old copy must stay distinguishable from these.
    expect(version).not.toBe("v1");
  });

  it("GET /api/waivers/text serves the waiver copy the PDF uses", async () => {
    const res = await request(createApp()).get("/api/waivers/text");

    expect(res.status).toBe(200);
    expect(res.body.version).toBe(WAIVER_TEXT_VERSION);
    expect(res.body.paragraphs).toEqual(WAIVER_PARAGRAPHS);
    expect(res.body.acceptanceStatement).toMatch(/read and agree/i);
  });

  it("POST /api/waivers emails the PDF to the gym and the signer", async () => {
    queryMock.mockResolvedValue({ rows: [{ id: 9, submitted_at: "2026-07-23T00:00:00.000Z" }] });

    const res = await request(createApp()).post("/api/waivers").send({
      interests: ["BJJ"],
      name: "Jane Doe",
      email: "jane@example.com",
      dateOfBirth: "2000-01-01",
      accepted: true,
      signatureName: "Jane Doe",
      signatureDataUrl: SIGNATURE_PNG,
    });

    expect(res.status).toBe(201);
    await waitFor("both emails to be sent", () => sendMailMock.mock.calls.length === 2);

    expect(sendMailMock).toHaveBeenCalledTimes(2);
    const recipients = sendMailMock.mock.calls.map(([message]) => message.to);
    expect(recipients).toContain("gravitasmma@gmail.com");
    expect(recipients).toContain("jane@example.com");

    for (const [message] of sendMailMock.mock.calls) {
      expect(message.attachments).toHaveLength(1);
      expect(message.attachments[0].contentType).toBe("application/pdf");
      expect(message.attachments[0].content.subarray(0, 5).toString()).toBe("%PDF-");
    }
  });

  it("POST /api/waivers adds the App Store badge to the signer's copy only", async () => {
    process.env.IOS_APP_URL = "https://apps.apple.com/app/id6811444563";
    queryMock.mockResolvedValue({ rows: [{ id: 9, submitted_at: "2026-07-23T00:00:00.000Z" }] });

    const res = await request(createApp()).post("/api/waivers").send({
      interests: ["BJJ"],
      name: "Jane Doe",
      email: "jane@example.com",
      dateOfBirth: "2000-01-01",
      accepted: true,
      signatureName: "Jane Doe",
      signatureDataUrl: SIGNATURE_PNG,
    });

    expect(res.status).toBe(201);
    await waitFor("both emails to be sent", () => sendMailMock.mock.calls.length === 2);

    const byRecipient = Object.fromEntries(sendMailMock.mock.calls.map(([message]) => [message.to, message]));
    const member = byRecipient["jane@example.com"];
    expect(member.attachments.map((file) => file.contentType)).toEqual(["application/pdf", "image/png"]);
    expect(member.attachments[1].cid).toBe("app-store-badge");
    expect(member.html).toContain('src="cid:app-store-badge"');

    const gym = byRecipient["gravitasmma@gmail.com"];
    expect(gym.attachments.map((file) => file.contentType)).toEqual(["application/pdf"]);
  });

  it("POST /api/waivers still succeeds when email delivery fails", async () => {
    queryMock.mockResolvedValue({ rows: [{ id: 10, submitted_at: "2026-07-23T00:00:00.000Z" }] });
    sendMailMock.mockRejectedValue(new Error("smtp is down"));

    const res = await request(createApp()).post("/api/waivers").send({
      name: "Jane Doe",
      email: "jane@example.com",
      accepted: true,
      signatureName: "Jane Doe",
      signatureDataUrl: SIGNATURE_PNG,
    });

    expect(res.status).toBe(201);
    const findUpdate = () =>
      queryMock.mock.calls.find(([sql]) => sql.includes("notification_error"));
    await waitFor("the failure to be recorded", () => Boolean(findUpdate()));

    // The failure is recorded on the row instead of failing the submission.
    const update = findUpdate();
    expect(update).toBeDefined();
    expect(update[1][2]).toMatch(/smtp is down/);
  });

  it("POST /api/admin/verify unlocks with correct passcode", async () => {
    const res = await request(createApp())
      .post("/api/admin/verify")
      .set("x-admin-passcode", "changeme");

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("renders a signed waiver PDF with a stable filename", async () => {
    const pdf = await renderWaiverPdf(SUBMISSION);

    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.length).toBeGreaterThan(1000);
    expect(waiverPdfFilename(SUBMISSION)).toBe("waiver-jane-doe-2026-07-23.pdf");
  });

  it("renders a PDF even when the signature image is unusable", async () => {
    const pdf = await renderWaiverPdf({ ...SUBMISSION, signatureDataUrl: "not-an-image" });

    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("member email includes configured account links and omits unset ones", () => {
    const config = {
      gymName: "Gravitas MMA",
      notifyEmail: "gravitasmma@gmail.com",
      signupUrl: "https://example.com/join",
      accountPortalUrl: "",
      scheduleUrl: "",
    };
    const email = buildMemberEmail(SUBMISSION, config);

    expect(email.subject).toMatch(/Gravitas MMA/);
    expect(email.text).toContain("https://example.com/join");
    expect(email.html).toContain("https://example.com/join");
    expect(email.text).not.toContain("Manage your account");
  });

  it("member email points at the website when no links are configured", () => {
    const email = buildMemberEmail(SUBMISSION, {
      gymName: "Gravitas MMA",
      notifyEmail: "gravitasmma@gmail.com",
      websiteUrl: "https://www.gravitasmartialarts.com/",
    });

    expect(email.text).toMatch(/visit https:\/\/www\.gravitasmartialarts\.com\//);
    expect(email.text).not.toMatch(/front desk/i);
    expect(email.html).toContain('href="https://www.gravitasmartialarts.com/"');
  });

  it("defaults the sign-up link so the member email always has one", async () => {
    const { getSiteConfig } = await vi.importActual("../src/siteConfig.js");
    delete process.env.SIGNUP_URL;

    const config = getSiteConfig();
    expect(config.signupUrl).toBe("https://www.gravitasmartialarts.com/member-areas-4");

    const email = buildMemberEmail(SUBMISSION, config);
    expect(email.text).toContain("member-areas-4");
  });

  describe("MatIQ in the confirmation email", () => {
    const CONFIG = {
      gymName: "Gravitas MMA",
      websiteUrl: "https://www.gravitasmartialarts.com/",
      mattrackerUrl: "https://mattracker.trimblebarra.com",
    };

    it("tells someone who trains where to watch their videos and how to sign in", () => {
      const email = buildMemberEmail(SUBMISSION, CONFIG);

      expect(email.text).toContain("Your training videos");
      expect(email.text).toContain(
        "You now have access to MatIQ at https://mattracker.trimblebarra.com, where you can watch your training videos."
      );
      expect(email.text).toContain("Sign in with Google using jane@example.com.");
      expect(email.text).toContain("Once a coach tags you in a class video, it will show up there.");
      expect(email.html).toContain('href="https://mattracker.trimblebarra.com"');
      expect(email.html).toContain("<strong>jane@example.com</strong>");
      // It sits between the thanks and the membership links.
      expect(email.text.indexOf("Your training videos")).toBeLessThan(email.text.indexOf("visit https://"));
    });

    it("includes it for a parent who trains alongside their kids", () => {
      const email = buildMemberEmail(
        {
          ...SUBMISSION,
          signerName: "Jane Doe",
          participants: [
            { name: "Jane Doe", isSigner: true },
            { name: "Max Doe", isSigner: false },
          ],
        },
        CONFIG
      );

      expect(email.text).toContain("Your training videos");
    });

    it("leaves it out when only children are on the waiver", () => {
      const email = buildMemberEmail(
        { ...SUBMISSION, signerName: "Jane Doe", participants: [{ name: "Max Doe", isSigner: false }] },
        CONFIG
      );

      expect(email.text).not.toContain("MatIQ");
      expect(email.html).not.toContain("MatIQ");
    });

    it("leaves it out when MATTRACKER_URL is not set", async () => {
      const { getSiteConfig } = await vi.importActual("../src/siteConfig.js");
      delete process.env.MATTRACKER_URL;

      expect(getSiteConfig().mattrackerUrl).toBe("");
      expect(buildMemberEmail(SUBMISSION, { ...CONFIG, mattrackerUrl: "" }).text).not.toContain("MatIQ");
    });

    it("escapes the email address in the HTML", () => {
      const email = buildMemberEmail({ ...SUBMISSION, email: '"><script>x</script>@example.com' }, CONFIG);

      expect(email.html).not.toContain("<script>");
    });
  });

  describe("the iPhone app in the emails to the person who signed", () => {
    const CONFIG = {
      gymName: "Gravitas MMA",
      websiteUrl: "https://www.gravitasmartialarts.com/",
      iosAppUrl: "https://apps.apple.com/app/id6811444563",
    };

    it("puts the App Store badge, linked, in the confirmation and the follow-up", () => {
      for (const email of [buildMemberEmail(SUBMISSION, CONFIG), buildFollowUpEmail(SUBMISSION, CONFIG)]) {
        expect(email.html).toContain('<a href="https://apps.apple.com/app/id6811444563"><img src="cid:app-store-badge"');
        expect(email.html).toContain('alt="Download on the App Store"');
        expect(email.text).toContain("Get our app on the App Store: https://apps.apple.com/app/id6811444563");

        // The badge travels with the message, as the inline image the HTML names.
        expect(email.attachments).toHaveLength(1);
        expect(email.attachments[0].cid).toBe("app-store-badge");
        expect(email.attachments[0].contentType).toBe("image/png");
        expect(email.attachments[0].content.subarray(1, 4).toString()).toBe("PNG");
      }
    });

    it("says nothing about an app when IOS_APP_URL is not set", async () => {
      const { getSiteConfig } = await vi.importActual("../src/siteConfig.js");
      delete process.env.IOS_APP_URL;
      expect(getSiteConfig().iosAppUrl).toBe("");

      for (const email of [
        buildMemberEmail(SUBMISSION, { ...CONFIG, iosAppUrl: "" }),
        buildFollowUpEmail(SUBMISSION, { ...CONFIG, iosAppUrl: "" }),
      ]) {
        expect(email.html).not.toContain("App Store");
        expect(email.text).not.toContain("App Store");
        expect(email.attachments).toBeUndefined();
      }
    });

    it("leaves the gym's own copy alone", () => {
      const email = buildGymEmail(SUBMISSION, CONFIG);

      expect(email.html).not.toContain("App Store");
      expect(email.attachments).toBeUndefined();
    });
  });

  it("gym email summarizes the submission", () => {
    const email = buildGymEmail(SUBMISSION, { gymName: "Gravitas MMA" });

    expect(email.subject).toBe("New waiver: Jane Doe");
    expect(email.text).toContain("jane@example.com");
    expect(email.html).toContain("Jane Doe");
  });

  it("escapes HTML in guest-supplied values", () => {
    const email = buildGymEmail(
      { ...SUBMISSION, name: '<script>alert("x")</script>' },
      { gymName: "Gravitas MMA" }
    );

    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;");
  });

  it("GET /api/admin/waivers accepts date range filters", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });

    const res = await request(createApp())
      .get("/api/admin/waivers?start=2026-07-01&end=2026-07-31")
      .set("x-admin-passcode", "changeme");

    expect(res.status).toBe(200);
    expect(queryMock).toHaveBeenCalledTimes(1);
    const [, params] = queryMock.mock.calls[0];
    expect(params).toEqual(["2026-07-01", "2026-07-31"]);
  });

  it("POST /api/admin/change-passcode updates DB-backed passcode", async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ password_hash: "salt:deadbeef" }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(createApp())
      .post("/api/admin/change-passcode")
      .set("x-admin-passcode", "changeme")
      .send({
        currentPasscode: "changeme",
        newPasscode: "newpass123",
        confirmPasscode: "newpass123",
      });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(queryMock).toHaveBeenCalled();
  });
});

describe("one-week follow-up email", () => {
  const CONFIG = {
    gymName: "Gravitas Mixed Martial Arts",
    gymShortName: "Gravitas",
    notifyEmail: "gravitasmma@gmail.com",
    signupUrl: "https://example.com/join",
    accountPortalUrl: "https://example.com/account",
    scheduleUrl: "https://example.com/schedule",
    phone: "501-497-5811",
    websiteUrl: "https://www.gravitasmartialarts.com/",
  };

  const KEYS = [
    "FOLLOWUP_ENABLED",
    "FOLLOWUP_DELAY_DAYS",
    "FOLLOWUP_GRACE_DAYS",
    "FOLLOWUP_POLL_MINUTES",
    "FOLLOWUP_BATCH_SIZE",
  ];

  beforeEach(() => {
    for (const key of KEYS) delete process.env[key];
    queryMock.mockReset();
    sendMailMock.mockReset();
    sendMailMock.mockResolvedValue({ messageId: "<abc@local>", accepted: [], rejected: [] });
  });

  afterEach(() => {
    for (const key of KEYS) delete process.env[key];
  });

  it("asks about the trial week and repeats the confirmation email's links", () => {
    const email = buildFollowUpEmail(SUBMISSION, CONFIG);

    expect(email.subject).toBe("How was your free trial week at Gravitas?");
    expect(email.text).toContain("How did you enjoy your free trial week at Gravitas?");
    expect(email.text).toContain("Sign up is easy!");
    expect(email.text).toContain("fitness journey");
    expect(email.text).toContain("Hi Jane,");

    // Every link the confirmation email offers is offered again here.
    const confirmation = buildMemberEmail(SUBMISSION, CONFIG);
    for (const url of [CONFIG.signupUrl, CONFIG.accountPortalUrl, CONFIG.scheduleUrl]) {
      expect(confirmation.text).toContain(url);
      expect(email.text).toContain(url);
      expect(email.html).toContain(`href="${url}"`);
    }
    expect(email.text).toContain("Phone: 501-497-5811");
  });

  it("falls back to the full gym name and website when the extras are unset", () => {
    const email = buildFollowUpEmail(SUBMISSION, {
      gymName: "Gravitas Mixed Martial Arts",
      websiteUrl: "https://www.gravitasmartialarts.com/",
    });

    expect(email.subject).toContain("Gravitas Mixed Martial Arts");
    expect(email.text).toMatch(/visit https:\/\/www\.gravitasmartialarts\.com\//);
  });

  it("escapes guest-supplied names", () => {
    const email = buildFollowUpEmail({ ...SUBMISSION, name: '<script>x</script>' }, CONFIG);

    expect(email.html).not.toContain("<script>");
  });

  it("claims waivers due a week ago and emails each one", async () => {
    queryMock.mockImplementation((sql) => {
      if (sql.includes("RETURNING w.id")) {
        return Promise.resolve({
          rows: [
            { id: 21, name: "Jane Doe", email: "jane@example.com" },
            { id: 22, name: "Sam Roe", email: "sam@example.com" },
          ],
        });
      }
      return Promise.resolve({ rows: [] });
    });

    const result = await sendDueFollowUps();

    expect(result).toEqual({ sent: 2, failed: 0 });
    expect(sendMailMock.mock.calls.map(([m]) => m.to)).toEqual([
      "jane@example.com",
      "sam@example.com",
    ]);
    // A nudge, not a records copy - the PDF only ships with the confirmation.
    for (const [message] of sendMailMock.mock.calls) {
      expect(message.attachments).toBeUndefined();
    }

    // Claim window: due at 7 days, given up on after the 3-day grace period.
    const [claimSql, claimParams] = queryMock.mock.calls[0];
    expect(claimParams).toEqual([7, 10, 50]);
    // Waivers signed before the feature shipped are never picked up.
    expect(claimSql).toMatch(/AND followup_eligible/);
    // Nor are archived ones.
    expect(claimSql).toMatch(/archived_at IS NULL/);
  });

  it("releases the claim so a failed send is retried next sweep", async () => {
    queryMock.mockImplementation((sql) => {
      if (sql.includes("RETURNING w.id")) {
        return Promise.resolve({ rows: [{ id: 23, name: "Jane Doe", email: "jane@example.com" }] });
      }
      return Promise.resolve({ rows: [] });
    });
    sendMailMock.mockRejectedValue(new Error("smtp is down"));

    const result = await sendDueFollowUps();

    expect(result).toEqual({ sent: 0, failed: 1 });
    const release = queryMock.mock.calls.find(([sql]) =>
      sql.includes("followup_sent_at = NULL")
    );
    expect(release).toBeDefined();
    expect(release[1]).toEqual([23, "smtp is down"]);
  });

  it("sends nothing when disabled", async () => {
    process.env.FOLLOWUP_ENABLED = "false";

    const result = await sendDueFollowUps();

    expect(result.skipped).toBe(true);
    expect(queryMock).not.toHaveBeenCalled();
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it("honors a custom delay and grace window", () => {
    process.env.FOLLOWUP_DELAY_DAYS = "14";
    process.env.FOLLOWUP_GRACE_DAYS = "1";

    expect(getFollowUpConfig()).toMatchObject({
      enabled: true,
      delayDays: 14,
      graceDays: 1,
    });
  });
});

describe("admin waiver actions", () => {
  beforeEach(() => {
    queryMock.mockReset();
    sendMailMock.mockReset();
    sendMailMock.mockResolvedValue({ messageId: "<abc@local>", accepted: [], rejected: [] });
    process.env.ADMIN_PASSCODE = "changeme";
  });

  const auth = (req) => req.set("x-admin-passcode", "changeme");

  it("archives a waiver without destroying the signed record", async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{ id: 12, name: "Jane Doe", archived_at: new Date() }],
    });

    const res = await auth(request(createApp()).post("/api/admin/waivers/12/archive"));

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const [sql, params] = queryMock.mock.calls[0];
    // A signed waiver is evidence: archiving must never issue a DELETE.
    expect(sql).not.toMatch(/DELETE/i);
    expect(sql).toMatch(/SET\s+archived_at = now\(\)/);
    expect(params).toEqual([12]);
  });

  it("restores an archived waiver by clearing the column", async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ id: 12, name: "Jane Doe", archived_at: null }] });

    const res = await auth(request(createApp()).post("/api/admin/waivers/12/restore"));

    expect(res.status).toBe(200);
    expect(res.body.archivedAt).toBeNull();
    expect(queryMock.mock.calls[0][0]).toMatch(/SET\s+archived_at = NULL/);
  });

  it("404s when archiving a waiver that is not there", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });

    const res = await auth(request(createApp()).post("/api/admin/waivers/999/archive"));

    expect(res.status).toBe(404);
  });

  it("rejects a non-numeric id", async () => {
    const res = await auth(request(createApp()).post("/api/admin/waivers/abc/archive"));

    expect(res.status).toBe(400);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("hides archived waivers from the list unless asked", async () => {
    const app = createApp();
    queryMock.mockResolvedValue({ rows: [] });

    await auth(request(app).get("/api/admin/waivers"));
    expect(queryMock.mock.calls[0][0]).toMatch(/archived_at IS NULL/);

    queryMock.mockClear();
    await auth(request(app).get("/api/admin/waivers?includeArchived=true"));
    expect(queryMock.mock.calls[0][0]).not.toMatch(/archived_at IS NULL/);
  });

  it("refuses to send a follow-up for an archived waiver", async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{ id: 13, email: "jane@example.com", followup_sent_at: null, archived_at: new Date() }],
    });

    const res = await auth(request(createApp()).post("/api/admin/waivers/13/followup"));

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/archived/i);
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it("admin routes still require the passcode", async () => {
    const app = createApp();
    queryMock.mockResolvedValue({ rows: [] });

    const archive = await request(app).post("/api/admin/waivers/1/archive");
    const restore = await request(app).post("/api/admin/waivers/1/restore");
    const send = await request(app).post("/api/admin/waivers/1/followup");
    const stats = await request(app).get("/api/admin/stats");

    expect([archive.status, restore.status, send.status, stats.status]).toEqual([401, 401, 401, 401]);
  });

  it("POST /followup sends immediately and claims the row so the sweep will not", async () => {
    queryMock.mockImplementation((sql) => {
      if (sql.includes("SELECT id, email, followup_sent_at")) {
        return Promise.resolve({ rows: [{ id: 5, email: "jane@example.com", followup_sent_at: null, archived_at: null }] });
      }
      if (sql.includes("followup_sent_at = now()")) {
        return Promise.resolve({ rows: [{ id: 5, name: "Jane Doe", email: "jane@example.com" }] });
      }
      return Promise.resolve({ rows: [] });
    });

    const res = await auth(request(createApp()).post("/api/admin/waivers/5/followup"));

    expect(res.status).toBe(200);
    expect(res.body.sentTo).toBe("jane@example.com");
    expect(sendMailMock).toHaveBeenCalledTimes(1);
    expect(sendMailMock.mock.calls[0][0].subject).toMatch(/free trial week/i);

    // The claim is what suppresses the automatic send a week later.
    const claim = queryMock.mock.calls.find(([sql]) => sql.includes("followup_sent_at = now()"));
    expect(claim[0]).toMatch(/followup_sent_at IS NULL/);
    expect(claim[1]).toEqual([5]);
  });

  it("POST /followup ignores the delay window and eligibility", async () => {
    queryMock.mockImplementation((sql) => {
      if (sql.includes("SELECT id, email, followup_sent_at")) {
        return Promise.resolve({ rows: [{ id: 6, email: "old@example.com", followup_sent_at: null, archived_at: null }] });
      }
      if (sql.includes("followup_sent_at = now()")) {
        return Promise.resolve({ rows: [{ id: 6, name: "Old Signer", email: "old@example.com" }] });
      }
      return Promise.resolve({ rows: [] });
    });

    const res = await auth(request(createApp()).post("/api/admin/waivers/6/followup"));

    expect(res.status).toBe(200);
    // An admin pressing the button is not subject to submitted_at or eligibility.
    const claim = queryMock.mock.calls.find(([sql]) => sql.includes("followup_sent_at = now()"));
    expect(claim[0]).not.toMatch(/submitted_at/);
    expect(claim[0]).not.toMatch(/followup_eligible/);
  });

  it("POST /followup refuses to send a second copy", async () => {
    queryMock.mockImplementation((sql) => {
      if (sql.includes("SELECT id, email, followup_sent_at")) {
        return Promise.resolve({
          rows: [{ id: 7, email: "jane@example.com", followup_sent_at: new Date(), archived_at: null }],
        });
      }
      // The conditional claim matches nothing once the row is stamped.
      return Promise.resolve({ rows: [] });
    });

    const res = await auth(request(createApp()).post("/api/admin/waivers/7/followup"));

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already been sent/i);
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it("POST /followup releases the claim when the send fails", async () => {
    queryMock.mockImplementation((sql) => {
      if (sql.includes("SELECT id, email, followup_sent_at")) {
        return Promise.resolve({ rows: [{ id: 8, email: "jane@example.com", followup_sent_at: null, archived_at: null }] });
      }
      if (sql.includes("followup_sent_at = now()")) {
        return Promise.resolve({ rows: [{ id: 8, name: "Jane Doe", email: "jane@example.com" }] });
      }
      return Promise.resolve({ rows: [] });
    });
    sendMailMock.mockRejectedValue(new Error("smtp is down"));

    const res = await auth(request(createApp()).post("/api/admin/waivers/8/followup"));

    expect(res.status).toBe(502);
    // Released, so the weekly sweep can still try again.
    const release = queryMock.mock.calls.find(([sql]) => sql.includes("followup_sent_at = NULL"));
    expect(release[1]).toEqual([8, "smtp is down"]);
  });

  it("POST /followup 400s when the waiver has no email", async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ id: 9, email: null, followup_sent_at: null, archived_at: null }] });

    const res = await auth(request(createApp()).post("/api/admin/waivers/9/followup"));

    expect(res.status).toBe(400);
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it("GET /api/admin/stats aggregates without shipping signature images", async () => {
    queryMock.mockImplementation((sql) => {
      if (sql.includes("all_time")) {
        return Promise.resolve({
          rows: [{ all_time: 3, last_30: 2, last_7: 1, followups_sent: 1, followups_pending: 2 }],
        });
      }
      if (sql.includes("unnest(interests)")) {
        return Promise.resolve({ rows: [{ day: "2026-09-01", interest: "BJJ", count: 2 }] });
      }
      if (sql.includes("mode() WITHIN GROUP")) {
        return Promise.resolve({ rows: [{ label: "Facebook", count: 3 }] });
      }
      if (sql.includes("date_of_birth")) {
        return Promise.resolve({ rows: [{ band: "18-29", count: 3 }] });
      }
      if (sql.includes("isodow")) {
        return Promise.resolve({ rows: [{ dow: 1, count: 3 }] });
      }
      return Promise.resolve({ rows: [{ day: "2026-09-01", count: 3 }] });
    });

    const res = await auth(request(createApp()).get("/api/admin/stats"));

    expect(res.status).toBe(200);
    expect(res.body.totals.allTime).toBe(3);
    expect(res.body.daily).toEqual([{ day: "2026-09-01", count: 3 }]);
    // Fixed-order, zero-filled bands so the chart never invents a category.
    expect(res.body.ageBands.map((b) => b.band)).toEqual([
      "Under 13", "13-17", "18-29", "30-44", "45+", "Unknown",
    ]);
    expect(res.body.ageBands.find((b) => b.band === "13-17").count).toBe(0);
    expect(res.body.weekday).toHaveLength(7);
    expect(res.body.weekday[0]).toEqual({ label: "Mon", count: 3 });

    // No query may drag the base64 signature across the wire.
    for (const [sql] of queryMock.mock.calls) {
      expect(sql).not.toMatch(/signature_data_url/);
    }
  });
});

describe("squarespace members", () => {
  const NOW = Date.parse("2026-08-20T12:00:00Z");
  const opts = { now: NOW, timeZone: "UTC" };

  // Orders in the shape the Squarespace client hands over.
  function order(createdOn, items, extra = {}) {
    return {
      id: `${createdOn}-${extra.email || "pat"}`,
      createdOn: `${createdOn}T12:00:00Z`,
      email: "pat@example.com",
      name: "Pat Lee",
      paymentState: "PAID",
      items: items.map(([product, paid, type = "PAYWALL_PRODUCT", unitPrice = paid]) => ({
        product,
        type,
        unitPrice,
        quantity: 1,
        paid,
      })),
      ...extra,
    };
  }

  it("counts a member while renewals keep coming and drops them a week after one is missed", () => {
    const orders = ["2026-06-01", "2026-07-01", "2026-08-01"].map((d) =>
      order(d, [["Physical Membership", 100]])
    );

    const active = buildMemberStats(orders, opts);
    expect(active.totals.members).toBe(1);
    expect(active.current[0]).toMatchObject({
      name: "Pat Lee",
      plans: ["Physical Membership"],
      addChild: false,
      monthlyAmount: 100,
      memberSince: "2026-06-01T12:00:00.000Z",
    });

    // Last charge Aug 1 covers a month plus a week's grace - gone by Sep 9.
    const lapsed = buildMemberStats(orders, { ...opts, now: Date.parse("2026-09-09T12:00:00Z") });
    expect(lapsed.totals.members).toBe(0);
    expect(lapsed.totals.allTimeMembers).toBe(1);
  });

  it("tracks Add Child apart and never counts it as a member", () => {
    const orders = [
      order("2026-08-01", [["Physical Membership", 100]]),
      order("2026-08-01", [["Add Child", 25]]),
      order("2026-08-02", [["Add Child", 25]], { email: "sam@example.com", name: "Sam Roe" }),
    ];

    const stats = buildMemberStats(orders, opts);

    expect(stats.totals).toEqual({
      members: 1,
      children: 2,
      allTimeMembers: 1,
      coaches: 0,
      // Pat's $100 plan plus two $25 Add Child plans.
      monthlyRevenue: 150,
    });
    const pat = stats.current.find((r) => r.email === "pat@example.com");
    expect(pat.plans).toEqual(["Physical Membership"]);
    expect(pat.addChild).toBe(true);
    const sam = stats.current.find((r) => r.email === "sam@example.com");
    expect(sam.plans).toEqual([]);
    expect(sam.memberSince).toBeNull();
    const august = stats.timeline[stats.timeline.length - 1];
    expect(august).toMatchObject({ month: "2026-08", members: 1, children: 2, partial: true });
  });

  it("leaves coaches on the coach discount out of every member count", () => {
    const orders = [
      order("2026-08-01", [["Physical Membership", 100]]),
      order("2026-08-01", [["Physical Membership + Online Academy", 0]], {
        email: "coach@example.com",
        name: "Coach Kim",
        discounts: ["Coach"],
      }),
      order("2026-08-03", [["Physical Membership", 0]], {
        email: "coach2@example.com",
        name: "Coach Two",
        discounts: ["Coach 2"],
      }),
    ];

    const stats = buildMemberStats(orders, opts);

    expect(stats.totals).toMatchObject({ members: 1, allTimeMembers: 1, coaches: 2, monthlyRevenue: 100 });
    expect(stats.current.map((r) => r.email)).toEqual(["pat@example.com"]);
    expect(stats.timeline[stats.timeline.length - 1].members).toBe(1);
  });

  it("still counts members on other discounts", () => {
    const discounted = order("2026-08-01", [["Physical Membership", 57.5, "PAYWALL_PRODUCT", 115]], {
      discounts: ["2 class"],
    });

    expect(buildMemberStats([discounted], opts).totals).toMatchObject({ members: 1, coaches: 0 });
  });

  it("treats a large charge as a year paid up front", () => {
    const stats = buildMemberStats([order("2026-01-15", [["Physical Membership", 1100]])], opts);

    expect(stats.totals.members).toBe(1);
    expect(stats.current[0]).toMatchObject({ annualAmount: 1100, monthlyAmount: 0 });
    // A year paid up front counts as a twelfth of it each month.
    expect(stats.totals.monthlyRevenue).toBe(91.67);
  });

  it("lists the coupons a member signed up with, even when renewals do not carry them", () => {
    const half = { name: "First month half off", code: "HALF" };
    const signup = order("2026-07-01", [["Physical Membership", 57.5, "PAYWALL_PRODUCT", 115]], { coupons: [half] });
    const renewal = order("2026-08-01", [["Physical Membership", 115]]);
    const child = order("2026-08-01", [["Add Child", 40, "PAYWALL_PRODUCT", 50]], {
      coupons: [half, { name: "Sibling", code: "" }],
    });

    expect(buildMemberStats([signup, renewal, child], opts).current[0].coupons).toEqual([
      half,
      { name: "Sibling", code: "" },
    ]);
    expect(buildMemberStats([order("2026-08-01", [["Physical Membership", 100]])], opts).current[0].coupons).toEqual([]);
  });

  it("flags a payment that failed after the last one that went through", () => {
    const paid = order("2026-08-01", [["Physical Membership", 100]]);
    const failed = (day, extra) => order(day, [["Physical Membership", 100]], { paymentState: "FAILED", ...extra });
    const stats = (failedOrders) => buildMemberStats([paid], { ...opts, failedOrders }).current[0];

    expect(stats([])).toMatchObject({ paymentFailedAt: null, renewalOverdue: false });
    expect(stats([failed("2026-08-15")]).paymentFailedAt).toBe("2026-08-15T12:00:00.000Z");
    // Paid since, somebody else's, or not for a membership: nothing to flag.
    expect(stats([failed("2026-07-15")]).paymentFailedAt).toBeNull();
    expect(stats([failed("2026-08-15", { email: "sam@example.com" })]).paymentFailedAt).toBeNull();
    expect(
      stats([order("2026-08-15", [["T-shirt", 20, "PHYSICAL_PRODUCT"]], { paymentState: "FAILED" })]).paymentFailedAt
    ).toBeNull();
  });

  it("flags a renewal as overdue once the month paid for has run out", () => {
    const paid = order("2026-07-17", [["Physical Membership", 100]]);
    const at = (day) => buildMemberStats([paid], { ...opts, now: Date.parse(`${day}T12:00:00Z`) }).current[0];

    expect(at("2026-08-16").renewalOverdue).toBe(false);
    // Still listed for the grace week, but the renewal has not come.
    expect(at("2026-08-20").renewalOverdue).toBe(true);
  });

  it("goes by the checkout a returning member came back at", () => {
    const old = order("2026-01-01", [["Physical Membership", 57.5, "PAYWALL_PRODUCT", 115]], {
      coupons: [{ name: "New year", code: "NY26" }],
    });
    const back = order("2026-07-01", [["Physical Membership", 100, "PAYWALL_PRODUCT", 115]], {
      coupons: [{ name: "Welcome back", code: "BACK" }],
    });
    const renewal = order("2026-08-01", [["Physical Membership", 115]]);

    expect(buildMemberStats([old, back, renewal], opts).current[0].coupons).toEqual([
      { name: "Welcome back", code: "BACK" },
    ]);
  });

  it("reports what members pay after discounts", () => {
    const discounted = order("2026-08-01", [["Physical Membership", 57.5, "PAYWALL_PRODUCT", 115]]);

    expect(buildMemberStats([discounted], opts).current[0].monthlyAmount).toBe(57.5);
  });

  it("ignores refunded charges", () => {
    const refunded = order("2026-08-01", [["Physical Membership", 100]], { paymentState: "REFUNDED" });

    const stats = buildMemberStats([refunded], opts);
    expect(stats.totals.allTimeMembers).toBe(0);
    expect(stats.current).toEqual([]);
  });

  it("counts a returning member as joining again", () => {
    const orders = ["2026-01-01", "2026-02-01", "2026-06-01", "2026-07-01", "2026-08-01"].map((d) =>
      order(d, [["Physical Membership", 100]])
    );

    const byMonth = Object.fromEntries(buildMemberStats(orders, opts).timeline.map((m) => [m.month, m]));

    expect(byMonth["2026-01"]).toMatchObject({ members: 1, joined: 1, left: 0 });
    // Feb 1's charge runs out in March.
    expect(byMonth["2026-03"]).toMatchObject({ members: 0, left: 1 });
    expect(byMonth["2026-04"]).toMatchObject({ members: 0, joined: 0 });
    expect(byMonth["2026-06"]).toMatchObject({ members: 1, joined: 1 });
  });
});

describe("squarespace sales", () => {
  const NOW = Date.parse("2026-08-20T12:00:00Z");

  function order(month, items, extra = {}) {
    return {
      id: `${month}-${items.length}`,
      createdOn: `${month}-10T12:00:00Z`,
      email: "",
      name: "",
      paymentState: "PAID",
      items: items.map(([product, type, paid]) => ({ product, type, unitPrice: paid, quantity: 1, paid })),
      ...extra,
    };
  }

  it("splits sales into memberships, retail and events by month", () => {
    const orders = [
      order("2026-06", [["Physical Membership", "PAYWALL_PRODUCT", 100]]),
      order("2026-08", [["Physical Membership", "PAYWALL_PRODUCT", 57.5]]),
      order("2026-08", [["Lifeaid beverage", "PHYSICAL_PRODUCT", 5]]),
      order("2026-08", [["Rank Review Tuesday Oct 10 @6pm", "SERVICE", 40]]),
      // Gear set up as a service is still retail.
      order("2026-08", [["Gravitas Shorts Pre-Order", "SERVICE", 30]]),
      order("2026-08", [["Unisex Hoodie", "PHYSICAL_PRODUCT", 999]], { paymentState: "REFUNDED" }),
    ];

    const sales = buildSalesStats(orders, { now: NOW, timeZone: "UTC" });

    // July had no sales but still gets a zero column.
    expect(sales.months.map((m) => m.month)).toEqual(["2026-06", "2026-07", "2026-08"]);
    expect(sales.months[1].total).toBe(0);
    expect(sales.months[2]).toMatchObject({
      memberships: 57.5,
      retail: 35,
      events: 40,
      total: 132.5,
      partial: true,
    });
    expect(sales.totals.thisMonth).toBe(132.5);
    expect(sales.totals.last12).toEqual({ memberships: 157.5, retail: 35, events: 40, total: 232.5 });
  });
});

describe("waivers to members", () => {
  const signer = (email, signedAt, followedUp = false, waiverIds = [email.split("@")[0]]) => ({
    email,
    signed_at: `${signedAt}T15:00:00Z`,
    followed_up: followedUp,
    waiver_ids: waiverIds,
  });
  const charge = (email, day, product = "Physical Membership") => ({
    id: `${email}-${day}`,
    createdOn: `${day}T15:00:00Z`,
    email,
    name: "",
    paymentState: "PAID",
    items: [{ product, type: "PAYWALL_PRODUCT", unitPrice: 100, quantity: 1, paid: 100 }],
  });
  const opts = { timeZone: "UTC" };

  it("counts signers who went on to pay, and how long it took", () => {
    const stats = buildConversionStats(
      [
        signer("joined@example.com", "2026-07-01", true),
        signer("paid-first@example.com", "2026-07-10"),
        signer("never@example.com", "2026-08-02"),
      ],
      [
        charge("joined@example.com", "2026-07-15"),
        charge("joined@example.com", "2026-08-15"),
        // Paid a few hours before signing on the same visit - still a conversion.
        charge("paid-first@example.com", "2026-07-10"),
      ],
      opts
    );

    expect(stats).toMatchObject({ signers: 3, joined: 2, alreadyPaying: 0, medianDaysToJoin: 7 });
    expect(stats.rate).toBeCloseTo(2 / 3);
    expect(stats.byMonth).toEqual([
      { month: "2026-07", signers: 2, joined: 2, rate: 1 },
      { month: "2026-08", signers: 1, joined: 0, rate: 0 },
    ]);
    expect(stats.followUp.sent).toEqual({ signers: 1, joined: 1, rate: 1 });
    expect(stats.followUp.notSent).toEqual({ signers: 2, joined: 1, rate: 0.5 });
    // Keyed by waiver id for the waiver list; no one who never joined is marked.
    expect(stats.byWaiver).toEqual({
      joined: { status: "joined", joinedAt: "2026-07-15T15:00:00.000Z", daysToJoin: 14 },
      "paid-first": { status: "joined", joinedAt: "2026-07-10T15:00:00.000Z", daysToJoin: 0 },
    });
  });

  it("marks every waiver a family signed under one email", () => {
    const stats = buildConversionStats(
      [signer("parent@example.com", "2026-07-01", false, ["11", "12"])],
      [charge("parent@example.com", "2026-07-05")],
      opts
    );

    expect(Object.keys(stats.byWaiver)).toEqual(["11", "12"]);
    expect(stats.byWaiver["12"].status).toBe("joined");
  });

  it("leaves out people who had paid before they signed", () => {
    const stats = buildConversionStats(
      [signer("member@example.com", "2026-07-01")],
      [charge("member@example.com", "2026-05-01"), charge("member@example.com", "2026-07-02")],
      opts
    );

    expect(stats).toMatchObject({ signers: 0, joined: 0, alreadyPaying: 1 });
    expect(stats.byWaiver).toEqual({ member: { status: "alreadyPaying" } });
  });

  it("does not count a coach starting on the coach discount as converting", () => {
    const coach = { ...charge("coach@example.com", "2026-07-03"), discounts: ["Coach"] };

    const stats = buildConversionStats([signer("coach@example.com", "2026-07-01")], [coach], opts);

    expect(stats).toMatchObject({ signers: 1, joined: 0 });
  });

  it("counts a parent paying for Add Child as converting", () => {
    const stats = buildConversionStats(
      [signer("parent@example.com", "2026-07-01")],
      [charge("parent@example.com", "2026-07-03", "Add Child")],
      opts
    );

    expect(stats.joined).toBe(1);
  });
});

describe("GET /api/admin/members", () => {
  const auth = (req) => req.set("x-admin-passcode", "changeme");
  const recent = new Date(Date.now() - 5 * 86400000).toISOString();

  function rawOrder(id, extra = {}) {
    return {
      id,
      createdOn: recent,
      customerEmail: " Pat@Example.com ",
      billingAddress: { firstName: "Pat", lastName: "Lee", address1: "1 Main St" },
      paymentState: "PAID",
      testmode: false,
      subtotal: { value: "115.00" },
      discountTotal: { value: "57.50" },
      discountLines: [{ name: "Half off", promoCode: "HALF50", amount: { value: "57.50" } }],
      lineItems: [
        {
          productName: "Physical Membership",
          lineItemType: "PAYWALL_PRODUCT",
          unitPricePaid: { value: "115.00" },
          quantity: 1,
        },
      ],
      ...extra,
    };
  }

  const page = (result, nextPageCursor) => ({
    ok: true,
    json: () =>
      Promise.resolve({
        result,
        pagination: { hasNextPage: Boolean(nextPageCursor), nextPageCursor },
      }),
  });

  beforeEach(() => {
    resetSquarespaceCache();
    queryMock.mockReset();
    sendMailMock.mockReset();
    sendMailMock.mockResolvedValue({ messageId: "1", accepted: [], rejected: [] });
    tables();
    process.env.ADMIN_PASSCODE = "changeme";
    process.env.SQUARESPACE_API_KEY = "test-key";
  });

  // What the database holds: the gym's notes, who has been emailed about a
  // payment, and (anything else asked) the waiver signers matched to members.
  function tables({ notes = [], emailed = [] } = {}) {
    queryMock.mockImplementation(async (sql) => {
      if (sql.includes("INSERT INTO member_payment_emails")) return { rows: [{ sent_at: SENT_AT }] };
      if (sql.includes("member_notes")) return { rows: notes };
      if (sql.includes("member_payment_emails")) return { rows: emailed };
      return {
        rows: [
          {
            email: "pat@example.com",
            signed_at: new Date(Date.now() - 6 * 86400000),
            followed_up: true,
            waiver_ids: ["31"],
          },
        ],
      };
    });
  }
  const SENT_AT = "2026-12-30T15:00:00.000Z";
  const sqlRun = () => queryMock.mock.calls.map(([sql]) => sql);

  afterEach(() => {
    delete process.env.SQUARESPACE_API_KEY;
    vi.unstubAllGlobals();
  });

  it("requires the admin passcode", async () => {
    const res = await request(createApp()).get("/api/admin/members");

    expect(res.status).toBe(401);
  });

  it("says Squarespace is not connected when there is no key", async () => {
    delete process.env.SQUARESPACE_API_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const res = await auth(request(createApp()).get("/api/admin/members"));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ configured: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("pages through every order, keeps only what the page needs, and caches it", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(page([rawOrder("a"), rawOrder("test", { testmode: true })], "next-page"))
      .mockResolvedValueOnce(page([rawOrder("b", { customerEmail: "sam@example.com" })]));
    vi.stubGlobal("fetch", fetchMock);
    const app = createApp();

    const res = await auth(request(app).get("/api/admin/members"));

    expect(res.status).toBe(200);
    // Two pages of orders, then the ones whose payment failed.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1][0]).toContain("cursor=next-page");
    expect(fetchMock.mock.calls[2][0]).toContain("paymentStates=FAILED");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer test-key");

    expect(res.body.configured).toBe(true);
    expect(res.body.members.totals.members).toBe(2);
    const pat = res.body.members.current.find((r) => r.email === "pat@example.com");
    // Half off: the discount is taken out of what they pay.
    expect(pat.monthlyAmount).toBe(57.5);
    expect(pat.coupons).toEqual([{ name: "Half off", code: "HALF50" }]);
    // Test-mode orders and billing addresses never reach the page.
    expect(res.body.sales.totals.allTime.total).toBe(115);
    expect(JSON.stringify(res.body)).not.toContain("1 Main St");
    // Membership data stays apart from the waivers: only the gym's notes and
    // who has been emailed about a payment are read here.
    expect(res.body.conversion).toBeUndefined();
    expect(sqlRun()).toHaveLength(2);
    expect(sqlRun().every((sql) => /member_notes|member_payment_emails/.test(sql))).toBe(true);

    // Served from cache until a refresh is asked for.
    await auth(request(app).get("/api/admin/members"));
    expect(fetchMock).toHaveBeenCalledTimes(3);

    fetchMock.mockResolvedValueOnce(page([rawOrder("a")]));
    await auth(request(app).get("/api/admin/members?refresh=true"));
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("puts each member's saved note beside them", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(page([rawOrder("a"), rawOrder("b", { customerEmail: "sam@example.com" })])));
    tables({ notes: [{ email: "pat@example.com", note: "Away until March" }] });

    const res = await auth(request(createApp()).get("/api/admin/members"));

    const notes = Object.fromEntries(res.body.members.current.map((m) => [m.email, m.note]));
    expect(notes).toEqual({ "pat@example.com": "Away until March", "sam@example.com": "" });
  });

  it("reads failed payments from Squarespace and flags the member", async () => {
    const failedOn = new Date(Date.now() - 86400000).toISOString();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(page([rawOrder("a")]))
        .mockResolvedValueOnce(page([rawOrder("f", { paymentState: "FAILED", createdOn: failedOn })]))
    );

    const res = await auth(request(createApp()).get("/api/admin/members"));

    expect(res.body.members.totals.members).toBe(1);
    expect(res.body.members.current[0].paymentFailedAt).toBe(failedOn);
    // A failed order is never counted as a sale.
    expect(res.body.sales.totals.allTime.total).toBe(57.5);
  });

  describe("emailing a member about a payment", () => {
    const overdueOn = new Date(Date.now() - 33 * 86400000).toISOString();
    const MESSAGE = { email: " Pat@Example.com ", subject: "Your payment", body: "Hi Pat,\n\nPlease update your card.\n" };
    const send = (app, body = MESSAGE) => auth(request(app).post("/api/admin/members/payment-email")).send(body);
    // One member, last charged long enough ago that their renewal is overdue.
    const stubOrders = (createdOn = overdueOn) =>
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(page([rawOrder("a", { createdOn })])));

    it("hands the page a draft and when each member was last emailed", async () => {
      stubOrders();
      tables({ emailed: [{ email: "pat@example.com", sent_at: new Date(SENT_AT) }] });

      const res = await auth(request(createApp()).get("/api/admin/members"));

      expect(res.body.members.current[0]).toMatchObject({ renewalOverdue: true, paymentEmailSentAt: SENT_AT });
      expect(res.body.paymentEmail.subject).toMatch(/payment didn't go through/);
      expect(res.body.paymentEmail.body).toMatch(/^Hi \{name\},/);
    });

    it("sends what was written to the member and records when", async () => {
      stubOrders();

      const res = await send(createApp());

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, email: "pat@example.com", sentAt: SENT_AT });
      expect(sendMailMock).toHaveBeenCalledTimes(1);
      expect(sendMailMock.mock.calls[0][0]).toMatchObject({
        to: "pat@example.com",
        subject: "Your payment",
        text: "Hi Pat,\n\nPlease update your card.",
      });
      const insert = queryMock.mock.calls.find(([sql]) => sql.includes("INSERT INTO member_payment_emails"));
      expect(insert[1]).toEqual(["pat@example.com", "passcode"]);
    });

    it("sends nothing to somebody who is paid up or is not a member", async () => {
      stubOrders(recent);
      const app = createApp();

      const paidUp = await send(app);
      expect(paidUp.status).toBe(409);
      expect((await send(app, { ...MESSAGE, email: "stranger@example.com" })).status).toBe(409);
      expect(sendMailMock).not.toHaveBeenCalled();
    });

    it("records nothing when the email does not go", async () => {
      stubOrders();
      sendMailMock.mockRejectedValue(new Error("smtp down"));

      const res = await send(createApp());

      expect(res.status).toBe(502);
      expect(sqlRun().some((sql) => sql.includes("INSERT INTO member_payment_emails"))).toBe(false);
    });

    it("needs a sign-in, a member, a subject and a message", async () => {
      const app = createApp();

      expect((await request(app).post("/api/admin/members/payment-email").send(MESSAGE)).status).toBe(401);
      expect((await send(app, { ...MESSAGE, email: "" })).status).toBe(400);
      expect((await send(app, { ...MESSAGE, subject: " " })).status).toBe(400);
      expect((await send(app, { ...MESSAGE, body: "" })).status).toBe(400);
      expect(sendMailMock).not.toHaveBeenCalled();
    });
  });

  it("saves a note under the member's email, and clears it when emptied", async () => {
    queryMock.mockResolvedValue({ rows: [] });
    const app = createApp();

    const saved = await auth(request(app).put("/api/admin/members/note")).send({
      email: " Pat@Example.com ",
      note: "  Away until March ",
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ ok: true, email: "pat@example.com", note: "Away until March" });
    expect(queryMock.mock.calls[0][0]).toContain("INSERT INTO member_notes");
    expect(queryMock.mock.calls[0][1]).toEqual(["pat@example.com", "Away until March", "passcode"]);

    queryMock.mockClear();
    const cleared = await auth(request(app).put("/api/admin/members/note")).send({ email: "pat@example.com", note: " " });
    expect(cleared.status).toBe(200);
    expect(queryMock.mock.calls[0][0]).toContain("DELETE FROM member_notes");
  });

  it("turns away a note with no member, no text, or too much of it", async () => {
    const app = createApp();
    const put = (body) => auth(request(app).put("/api/admin/members/note")).send(body);

    expect((await request(app).put("/api/admin/members/note").send({ email: "pat@example.com", note: "x" })).status).toBe(401);
    expect((await put({ note: "x" })).status).toBe(400);
    expect((await put({ email: "pat@example.com" })).status).toBe(400);
    expect((await put({ email: "pat@example.com", note: "x".repeat(2001) })).status).toBe(400);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("reads discount names so coaches are left out of the members", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        page([
          rawOrder("a"),
          rawOrder("coach", {
            customerEmail: "coach@example.com",
            discountTotal: { value: "115.00" },
            discountLines: [{ name: "Coach", amount: { value: "115.00" } }],
          }),
        ])
      )
    );

    const res = await auth(request(createApp()).get("/api/admin/members"));

    expect(res.body.members.totals).toMatchObject({ members: 1, coaches: 1 });
    expect(res.body.members.current.map((r) => r.email)).toEqual(["pat@example.com"]);
  });

  it("serves waiver-to-member conversion on its own, without the member list", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(page([rawOrder("a")])));

    const res = await auth(request(createApp()).get("/api/admin/conversion"));

    expect(res.status).toBe(200);
    // Pat signed a waiver six days ago and paid five days ago.
    expect(res.body.conversion).toMatchObject({ signers: 1, joined: 1, medianDaysToJoin: 1 });
    expect(res.body.conversion.byWaiver["31"]).toMatchObject({ status: "joined", daysToJoin: 1 });
    expect(res.body.members).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain("pat@example.com");
    // Only email, sign date and follow-up status are read from the waivers.
    const [waiverSql] = queryMock.mock.calls[0];
    expect(waiverSql).toMatch(/FROM waiver_submissions/);
    expect(waiverSql).not.toMatch(/signature_data_url/);
  });

  it("requires the admin passcode for conversion too", async () => {
    const res = await request(createApp()).get("/api/admin/conversion");

    expect(res.status).toBe(401);
  });

  it("502s when Squarespace refuses the request", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));

    const res = await auth(request(createApp()).get("/api/admin/members"));

    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/Squarespace/);
  });
});

describe("google sign-in and admin approval", () => {
  const CLIENT_ID = "client-123.apps.googleusercontent.com";
  const ticket = (payload) => ({ getPayload: () => payload });
  const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
  const passcode = (req) => req.set("x-admin-passcode", "changeme");
  const bearer = (req) => req.set("Authorization", "Bearer session-token");
  const googleSignIn = () =>
    request(createApp()).post("/api/admin/auth/google").send({ credential: "google-id-token" });

  // Answers the session lookup as `user` (or no one), everything else via `rest`.
  function signedInAs(user, rest = () => ({ rows: [] })) {
    queryMock.mockImplementation((sql, params) =>
      Promise.resolve(
        sql.includes("FROM admin_sessions s") ? { rows: user ? [user] : [] } : rest(sql, params)
      )
    );
  }

  beforeEach(() => {
    queryMock.mockReset();
    sendMailMock.mockReset();
    sendMailMock.mockResolvedValue({ messageId: "<abc@local>", accepted: [], rejected: [] });
    verifyIdTokenMock.mockReset();
    process.env.ADMIN_PASSCODE = "changeme";
    process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
  });

  afterEach(() => {
    delete process.env.GOOGLE_CLIENT_ID;
  });

  it("tells the sign-in page which Google client to use", async () => {
    const on = await request(createApp()).get("/api/admin/auth/config");
    expect(on.body).toEqual({ googleClientId: CLIENT_ID });

    delete process.env.GOOGLE_CLIENT_ID;
    const off = await request(createApp()).get("/api/admin/auth/config");
    expect(off.body).toEqual({ googleClientId: null });
  });

  it("refuses Google sign-in when no client is configured", async () => {
    delete process.env.GOOGLE_CLIENT_ID;

    const res = await googleSignIn();

    expect(res.status).toBe(503);
    expect(verifyIdTokenMock).not.toHaveBeenCalled();
  });

  it("files a new Google account as a pending request and emails the gym", async () => {
    verifyIdTokenMock.mockResolvedValue(
      ticket({ sub: "g-1", email: "Coach@Example.com", email_verified: true, name: "Coach Kim" })
    );
    queryMock.mockResolvedValueOnce({
      rows: [{ id: "4", email: "coach@example.com", name: "Coach Kim", status: "pending", created: true }],
    });

    const res = await googleSignIn();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "pending", email: "coach@example.com" });
    // The token must have been issued for this app's client, not any Google app.
    expect(verifyIdTokenMock).toHaveBeenCalledWith({ idToken: "google-id-token", audience: CLIENT_ID });
    expect(queryMock.mock.calls[0][1]).toEqual(["g-1", "coach@example.com", "Coach Kim"]);
    // No session until an admin approves them.
    expect(queryMock.mock.calls.some(([sql]) => sql.includes("admin_sessions"))).toBe(false);

    await waitFor("the request email", () => sendMailMock.mock.calls.length === 1);
    expect(sendMailMock.mock.calls[0][0].subject).toBe("Admin access request: Coach Kim");
  });

  it("does not email again when a pending account signs in again", async () => {
    verifyIdTokenMock.mockResolvedValue(
      ticket({ sub: "g-1", email: "coach@example.com", email_verified: true })
    );
    queryMock.mockResolvedValueOnce({
      rows: [{ id: "4", email: "coach@example.com", name: "", status: "pending", created: false }],
    });

    const res = await googleSignIn();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(res.body.status).toBe("pending");
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it("gives an approved account a session and stores only its hash", async () => {
    verifyIdTokenMock.mockResolvedValue(
      ticket({ sub: "g-2", email: "owner@example.com", email_verified: true, name: "Owner" })
    );
    queryMock
      .mockResolvedValueOnce({
        rows: [{ id: "1", email: "owner@example.com", name: "Owner", status: "approved", created: false }],
      })
      .mockResolvedValue({ rows: [] });

    const res = await googleSignIn();

    expect(res.body.status).toBe("approved");
    expect(res.body.user).toEqual({ id: "1", email: "owner@example.com", name: "Owner" });
    const insert = queryMock.mock.calls.find(([sql]) => sql.includes("INSERT INTO admin_sessions"));
    expect(insert[1]).toEqual([sha256(res.body.token), "1", 30]);
  });

  it("turns away a Google account whose email is not verified", async () => {
    verifyIdTokenMock.mockResolvedValue(
      ticket({ sub: "g-3", email: "someone@example.com", email_verified: false })
    );

    const res = await googleSignIn();

    expect(res.status).toBe(401);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("turns away a token Google will not verify", async () => {
    verifyIdTokenMock.mockRejectedValue(new Error("Wrong recipient, payload audience != requiredAudience"));

    const res = await googleSignIn();

    expect(res.status).toBe(401);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("accepts an approved admin's session on admin routes", async () => {
    signedInAs({ id: "1", email: "owner@example.com", name: "Owner" });

    const res = await bearer(request(createApp()).get("/api/admin/auth/me"));

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe("owner@example.com");
    const lookup = queryMock.mock.calls.find(([sql]) => sql.includes("FROM admin_sessions s"));
    // Looked up by hash, and only for accounts still approved and unexpired.
    expect(lookup[1]).toEqual([sha256("session-token")]);
    expect(lookup[0]).toMatch(/u\.status = 'approved'/);
    expect(lookup[0]).toMatch(/expires_at > now\(\)/);
  });

  it("rejects an unknown, expired or revoked session", async () => {
    signedInAs(null);

    const res = await bearer(request(createApp()).post("/api/admin/verify"));

    expect(res.status).toBe(401);
  });

  it("lists access requests for admins only", async () => {
    const anon = await request(createApp()).get("/api/admin/users");
    expect(anon.status).toBe(401);

    queryMock.mockResolvedValueOnce({ rows: [{ id: "4", email: "coach@example.com", status: "pending" }] });
    const res = await passcode(request(createApp()).get("/api/admin/users"));
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
  });

  it("approves a request and records which admin approved it", async () => {
    signedInAs({ id: "1", email: "owner@example.com", name: "Owner" }, (sql) =>
      sql.includes("SET status = 'approved'")
        ? { rows: [{ id: "4", email: "coach@example.com", status: "approved" }] }
        : { rows: [] }
    );

    const res = await bearer(request(createApp()).post("/api/admin/users/4/approve"));

    expect(res.status).toBe(200);
    const update = queryMock.mock.calls.find(([sql]) => sql.includes("SET status = 'approved'"));
    expect(update[1]).toEqual([4, "owner@example.com"]);
  });

  it("records an approval made with the passcode as such", async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ id: "4", status: "approved" }] });

    await passcode(request(createApp()).post("/api/admin/users/4/approve"));

    expect(queryMock.mock.calls[0][1]).toEqual([4, "passcode"]);
  });

  it("denies or removes access by deleting the account", async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ id: "4", email: "coach@example.com" }] });

    const res = await passcode(request(createApp()).delete("/api/admin/users/4"));

    expect(res.status).toBe(200);
    expect(queryMock.mock.calls[0][0]).toMatch(/DELETE FROM admin_users/);
  });

  it("will not let an admin remove themselves", async () => {
    signedInAs({ id: "4", email: "coach@example.com", name: "" });

    const res = await bearer(request(createApp()).delete("/api/admin/users/4"));

    expect(res.status).toBe(400);
    expect(queryMock.mock.calls.some(([sql]) => sql.includes("DELETE FROM admin_users"))).toBe(false);
  });

  it("signing out deletes the session", async () => {
    signedInAs({ id: "1", email: "owner@example.com", name: "Owner" });

    const res = await bearer(request(createApp()).post("/api/admin/auth/logout"));

    expect(res.status).toBe(200);
    const del = queryMock.mock.calls.find(([sql]) =>
      sql.includes("DELETE FROM admin_sessions WHERE token_hash")
    );
    expect(del[1]).toEqual([sha256("session-token")]);
  });
});

describe("MatIQ account setup", () => {
  const URL = "https://mattracker.example.com/api/waiver-signed";
  const auth = (req) => req.set("x-admin-passcode", "changeme");
  const ok = () => Promise.resolve({ ok: true, text: () => Promise.resolve("{}") });
  let fetchMock;

  const WAIVER_BODY = {
    name: "Max Smith",
    parentName: "Jane Smith",
    email: "Jane@Example.com",
    accepted: true,
    signatureName: "Jane Smith",
    signatureDataUrl: SIGNATURE_PNG,
  };

  beforeEach(() => {
    queryMock.mockReset();
    queryMock.mockResolvedValue({ rows: [{ id: 42, submitted_at: "2026-09-11T20:00:00.000Z" }] });
    sendMailMock.mockReset();
    sendMailMock.mockResolvedValue({ messageId: "<abc@local>", accepted: [], rejected: [] });
    process.env.ADMIN_PASSCODE = "changeme";
    process.env.SPARTRACKER_WAIVER_URL = URL;
    process.env.SPARTRACKER_WAIVER_TOKEN = "waiver-token";
    fetchMock = vi.fn(ok);
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    delete process.env.SPARTRACKER_WAIVER_URL;
    delete process.env.SPARTRACKER_WAIVER_TOKEN;
    vi.unstubAllGlobals();
  });

  it("sends a parent as the signer and their child as the one who trains", () => {
    const payload = buildWaiverSignedPayload({
      id: 42,
      name: "Max Smith",
      parent_name: "Jane Smith",
      email: " Jane@Example.com ",
      submitted_at: "2026-09-11T20:00:00.000Z",
    });

    expect(payload).toEqual({
      signer: { name: "Jane Smith", email: "jane@example.com" },
      participants: [{ name: "Max Smith" }],
      waiver_id: "waiver_42",
      signed_at: "2026-09-11T20:00:00.000Z",
    });
  });

  it("sends an adult as both the signer and the one who trains", () => {
    const payload = buildWaiverSignedPayload({
      id: 7,
      name: "Ada Adult",
      parent_name: null,
      email: "ada@example.com",
      submitted_at: new Date("2026-09-11T20:00:00Z"),
    });

    expect(payload.signer).toEqual({ name: "Ada Adult", email: "ada@example.com" });
    expect(payload.participants).toEqual([{ name: "Ada Adult" }]);
  });

  it("sets up the MatIQ account right after a waiver is stored", async () => {
    const res = await request(createApp()).post("/api/waivers").send(WAIVER_BODY);

    expect(res.status).toBe(201);
    await waitFor("the MatIQ call", () => fetchMock.mock.calls.length === 1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(URL);
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer waiver-token");
    expect(JSON.parse(init.body)).toMatchObject({
      signer: { name: "Jane Smith", email: "jane@example.com" },
      participants: [{ name: "Max Smith" }],
      // Keyed on the submission, which every new waiver has.
      waiver_id: expect.stringMatching(/^waiver_[0-9a-f-]{36}$/),
    });

    const stamped = () =>
      queryMock.mock.calls.find(([sql]) => sql.includes("mattracker_synced_at = now()"));
    await waitFor("the success to be recorded", () => Boolean(stamped()));
    expect(stamped()[1]).toEqual([[42]]);
  });

  it("records a MatIQ failure without failing the submission", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, text: () => Promise.resolve("boom") });

    const res = await request(createApp()).post("/api/waivers").send(WAIVER_BODY);

    expect(res.status).toBe(201);
    const failure = () => queryMock.mock.calls.find(([sql]) => sql.includes("mattracker_error = $2"));
    await waitFor("the failure to be recorded", () => Boolean(failure()));
    expect(failure()[1]).toEqual([[42], "MatIQ returned HTTP 500: boom"]);
    expect(failure()[0]).toMatch(/mattracker_attempts = mattracker_attempts \+ 1/);
  });

  it("does nothing when MatIQ is not configured", async () => {
    delete process.env.SPARTRACKER_WAIVER_TOKEN;

    const res = await request(createApp()).post("/api/waivers").send(WAIVER_BODY);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(res.status).toBe(201);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await syncPendingWaivers()).toMatchObject({ skipped: true });
  });

  it("retries waivers that have not reached MatIQ yet", async () => {
    queryMock.mockImplementation((sql) =>
      Promise.resolve(
        sql.includes("FROM waiver_submissions") && sql.includes("mattracker_attempts <")
          ? {
              rows: [
                { id: 5, name: "Ada Adult", parent_name: null, email: "ada@example.com", submitted_at: "2026-09-11T20:00:00Z" },
                { id: 6, name: "Kit Kid", parent_name: "Pat Parent", email: "pat@example.com", submitted_at: "2026-09-11T20:05:00Z" },
              ],
            }
          : { rows: [] }
      )
    );
    fetchMock.mockImplementationOnce(ok).mockImplementationOnce(() => Promise.reject(new Error("timed out")));

    const result = await syncPendingWaivers();

    expect(result).toEqual({ sent: 1, failed: 1 });
    const [dueSql, dueParams] = queryMock.mock.calls[0];
    // Only new, unarchived, unsent waivers with tries left.
    expect(dueSql).toMatch(/mattracker_eligible/);
    expect(dueSql).toMatch(/archived_at IS NULL/);
    expect(dueSql).toMatch(/mattracker_synced_at IS NULL/);
    expect(dueParams).toEqual([24, 25]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).signer.name).toBe("Pat Parent");
    const failure = queryMock.mock.calls.find(([sql]) => sql.includes("mattracker_error = $2"));
    expect(failure[1]).toEqual([[6], "timed out"]);
  });

  it("lets an admin send one waiver again", async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{ id: 9, name: "Ada Adult", parent_name: null, email: "ada@example.com", submitted_at: "2026-09-11T20:00:00Z", archived_at: null }],
    });

    const res = await auth(request(createApp()).post("/api/admin/waivers/9/mattracker"));

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).waiver_id).toBe("waiver_9");
  });

  it("explains why a manual send could not happen", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    const missing = await auth(request(createApp()).post("/api/admin/waivers/9/mattracker"));
    expect(missing.status).toBe(404);

    fetchMock.mockResolvedValueOnce({ ok: false, status: 401, text: () => Promise.resolve("Invalid token") });
    queryMock.mockResolvedValueOnce({
      rows: [{ id: 9, name: "Ada", parent_name: null, email: "ada@example.com", submitted_at: "2026-09-11T20:00:00Z", archived_at: null }],
    });
    const refused = await auth(request(createApp()).post("/api/admin/waivers/9/mattracker"));
    expect(refused.status).toBe(502);
    expect(refused.body.error).toMatch(/HTTP 401: Invalid token/);

    delete process.env.SPARTRACKER_WAIVER_URL;
    const off = await auth(request(createApp()).post("/api/admin/waivers/9/mattracker"));
    expect(off.status).toBe(503);

    const anon = await request(createApp()).post("/api/admin/waivers/9/mattracker");
    expect(anon.status).toBe(401);
  });
});

describe("family waivers", () => {
  const FAMILY = {
    signer: {
      name: "Jane Smith",
      email: "Jane@Example.com",
      cellPhone: "555-0100",
      heardAbout: "A friend",
    },
    participants: [
      { isSigner: true, dateOfBirth: "1990-04-02", interests: ["BJJ"] },
      { name: "Max Smith", dateOfBirth: "2016-05-01", interests: ["Kids Classes"] },
      { name: "Ada Smith", dateOfBirth: "2018-06-01", interests: ["Kids Classes", "BJJ"] },
    ],
    accepted: true,
    signatureName: "Jane Smith",
    signatureDataUrl: SIGNATURE_PNG,
  };
  const STORED = {
    rows: [21, 22, 23].map((id) => ({ id, submitted_at: "2026-09-11T20:00:00.000Z" })),
  };
  // Columns in insert order, for reading one row back out of the parameters.
  const COL = { submission: 0, interests: 1, name: 2, parent: 3, email: 10, dob: 11, signature: 19 };
  const submitFamily = (body = FAMILY) => request(createApp()).post("/api/waivers").send(body);
  const insertCall = () => queryMock.mock.calls.find(([sql]) => sql.includes("INSERT INTO waiver_submissions"));
  // A submission emails and renders its PDF after responding; let that finish
  // so it cannot land in the next test's mocks.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

  beforeEach(async () => {
    await settle();
    queryMock.mockReset();
    queryMock.mockResolvedValue(STORED);
    sendMailMock.mockReset();
    sendMailMock.mockResolvedValue({ messageId: "<abc@local>", accepted: [], rejected: [] });
    process.env.WAIVER_NOTIFY_EMAIL = "gravitasmma@gmail.com";
  });

  afterEach(async () => {
    await settle();
    delete process.env.SPARTRACKER_WAIVER_URL;
    delete process.env.SPARTRACKER_WAIVER_TOKEN;
    vi.unstubAllGlobals();
  });

  it("stores one row per person under one submission, in one statement", async () => {
    const res = await submitFamily();

    expect(res.status).toBe(201);
    expect(res.body.ids).toEqual([21, 22, 23]);
    const [sql, params] = insertCall();
    expect(sql).toMatch(/INSERT INTO waiver_submissions/);
    expect(params).toHaveLength(66);
    const rows = [0, 1, 2].map((i) => params.slice(i * 22, i * 22 + 22));
    expect(rows[0][COL.submission]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(rows.map((r) => r[COL.submission])).size).toBe(1);
    expect(rows.map((r) => r[COL.name])).toEqual(["Jane Smith", "Max Smith", "Ada Smith"]);
    // The children are signed for by the parent; the parent signed for themselves.
    expect(rows.map((r) => r[COL.parent])).toEqual([null, "Jane Smith", "Jane Smith"]);
    expect(rows.map((r) => r[COL.interests])).toEqual([["BJJ"], ["Kids Classes"], ["Kids Classes", "BJJ"]]);
    expect(rows.map((r) => r[COL.dob])).toEqual(["1990-04-02", "2016-05-01", "2018-06-01"]);
    // Contact details and the one signature go on every row.
    expect(new Set(rows.map((r) => r[COL.email]))).toEqual(new Set(["Jane@Example.com"]));
    expect(rows.every((r) => r[COL.signature] === SIGNATURE_PNG)).toBe(true);
  });

  it("stores kids alone when the parent does not train", async () => {
    queryMock.mockResolvedValue({ rows: STORED.rows.slice(0, 2) });

    const res = await submitFamily({ ...FAMILY, participants: FAMILY.participants.slice(1) });

    expect(res.status).toBe(201);
    const params = insertCall()[1];
    expect(params).toHaveLength(44);
    expect([params[COL.name], params[22 + COL.name]]).toEqual(["Max Smith", "Ada Smith"]);
    expect([params[COL.parent], params[22 + COL.parent]]).toEqual(["Jane Smith", "Jane Smith"]);
  });

  it("sends one confirmation for the whole family", async () => {
    await submitFamily();
    await waitFor("both emails", () => sendMailMock.mock.calls.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(sendMailMock).toHaveBeenCalledTimes(2);
    const gym = sendMailMock.mock.calls.find(([m]) => m.to === "gravitasmma@gmail.com")[0];
    expect(gym.subject).toBe("New waiver: Jane Smith, Max Smith and Ada Smith");
    expect(gym.text).toContain("Participant 2: Max Smith - born 2016-05-01 - Kids Classes");
    expect(gym.text).toContain("Reference: #21, #22, #23");
    const parent = sendMailMock.mock.calls.find(([m]) => m.to === "Jane@Example.com")[0];
    expect(parent.text).toContain("Hi Jane,");
    expect(parent.text).toContain("for yourself, Max Smith and Ada Smith.");
    expect(parent.attachments).toHaveLength(1);
    expect(parent.attachments[0].filename).toMatch(/^waiver-jane-smith-/);

    // Recorded against every person on the waiver.
    const outcome = queryMock.mock.calls.find(([sql]) => sql.includes("notification_error = $3"));
    expect(outcome[0]).toMatch(/WHERE id = ANY\(\$1\)/);
    expect(outcome[1][0]).toEqual([21, 22, 23]);
  });

  it("names the parent as signer when only children are on the waiver", async () => {
    queryMock.mockResolvedValue({ rows: STORED.rows.slice(0, 2) });
    await submitFamily({ ...FAMILY, participants: FAMILY.participants.slice(1) });
    await waitFor("both emails", () => sendMailMock.mock.calls.length === 2);

    const gym = sendMailMock.mock.calls.find(([m]) => m.to === "gravitasmma@gmail.com")[0];
    expect(gym.subject).toBe("New waiver: Max Smith and Ada Smith (signed by Jane Smith)");
    expect(gym.text).toContain("Signed by (parent / guardian): Jane Smith");
  });

  it("renders one PDF covering everyone on the waiver", async () => {
    const pdf = await renderWaiverPdf({
      ...SUBMISSION,
      ids: [21, 22],
      signerName: "Jane Smith",
      name: "Jane Smith",
      participants: [
        { id: 21, name: "Max Smith", dateOfBirth: "2016-05-01", interests: ["Kids Classes"], isSigner: false },
        { id: 22, name: "Ada Smith", dateOfBirth: "2018-06-01", interests: [], isSigner: false },
      ],
    });

    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(waiverPdfFilename({ signerName: "Jane Smith", submittedAt: "2026-09-11T20:00:00Z" })).toBe(
      "waiver-jane-smith-2026-09-11.pdf"
    );
  });

  it.each([
    ["nobody is listed", { participants: [] }, /at least one person/],
    [
      "more than ten people are listed",
      { participants: Array.from({ length: 11 }, (_, i) => ({ name: `Kid ${i}`, dateOfBirth: "2016-01-01" })) },
      /at most 10/,
    ],
    ["someone under 18 signs for themselves", { participants: [{ isSigner: true, dateOfBirth: "2012-01-01" }] }, /under 18 needs a parent/],
    ["an adult is listed as a child", { participants: [{ name: "Grown Kid", dateOfBirth: "1999-01-01" }] }, /18 or over and needs to sign/],
    ["a child has no name", { participants: [{ name: "", dateOfBirth: "2016-01-01" }] }, /needs a name/],
    [
      "the signer is listed twice",
      { participants: [{ isSigner: true, dateOfBirth: "1990-01-01" }, { isSigner: true, dateOfBirth: "1990-01-01" }] },
      /only be listed once/,
    ],
  ])("refuses a waiver where %s", async (_label, change, message) => {
    const res = await submitFamily({ ...FAMILY, ...change });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("sets up the whole family in MatIQ with one call", async () => {
    process.env.SPARTRACKER_WAIVER_URL = "https://mattracker.example.com/api/waiver-signed";
    process.env.SPARTRACKER_WAIVER_TOKEN = "waiver-token";
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true, text: () => Promise.resolve("{}") }));
    vi.stubGlobal("fetch", fetchMock);

    await submitFamily();
    await waitFor("the MatIQ call", () => fetchMock.mock.calls.length === 1);

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.signer).toEqual({ name: "Jane Smith", email: "jane@example.com" });
    expect(body.participants).toEqual([{ name: "Jane Smith" }, { name: "Max Smith" }, { name: "Ada Smith" }]);
    expect(body.waiver_id).toMatch(/^waiver_[0-9a-f-]{36}$/);
    const stamped = () => queryMock.mock.calls.find(([sql]) => sql.includes("mattracker_synced_at = now()"));
    await waitFor("the family to be marked synced", () => Boolean(stamped()));
    expect(stamped()[1]).toEqual([[21, 22, 23]]);
  });

  it("follows a family up once, greeting the parent", async () => {
    queryMock.mockImplementation((sql) =>
      Promise.resolve(
        sql.includes("RETURNING w.id")
          ? { rows: [{ id: 22, name: "Jane Smith", email: "jane@example.com" }] }
          : { rows: [] }
      )
    );

    const result = await sendDueFollowUps();

    expect(result).toEqual({ sent: 1, failed: 0 });
    const [claimSql] = queryMock.mock.calls[0];
    // Only one waiver per submission is ever claimed, and it greets the signer.
    expect(claimSql).toMatch(/c\.id = \(\s*SELECT min\(s\.id\)/);
    expect(claimSql).toMatch(/COALESCE\(w\.parent_name, w\.name\) AS name/);
    expect(sendMailMock.mock.calls[0][0].text).toContain("Hi Jane,");
    // Sending marks the rest of the family as followed up too.
    const confirm = queryMock.mock.calls.find(([sql]) => sql.includes("followup_error = NULL"));
    expect(confirm[0]).toMatch(/submission_id = \(SELECT submission_id FROM waiver_submissions WHERE id = \$1\)/);
    expect(confirm[1]).toEqual([22]);
  });

  it("still accepts the one-person form from a page loaded before this change", async () => {
    queryMock.mockResolvedValue({ rows: [STORED.rows[0]] });

    const res = await request(createApp()).post("/api/waivers").send({
      name: "Kit Kid",
      parentName: "Pat Parent",
      email: "pat@example.com",
      dateOfBirth: "2017-03-03",
      interests: ["Kids Classes"],
      accepted: true,
      signatureName: "Pat Parent",
      signatureDataUrl: SIGNATURE_PNG,
    });

    expect(res.status).toBe(201);
    const params = insertCall()[1];
    expect([params[COL.name], params[COL.parent], params[COL.dob]]).toEqual(["Kit Kid", "Pat Parent", "2017-03-03"]);
  });
});

describe("paper waivers", () => {
  const PAPER = {
    signer: { name: "Jane Smith", email: "jane@example.com", city: "Conway" },
    participants: [
      { isSigner: true, dateOfBirth: "1990-04-02", interests: ["BJJ"] },
      { name: "Max Smith", dateOfBirth: "2016-05-01", interests: ["Kids Classes"] },
    ],
    signedOn: "2026-09-10",
    confirmedSigned: true,
    scanDataUrl: SIGNATURE_PNG,
  };
  const STORED = { rows: [31, 32].map((id) => ({ id, submitted_at: "2026-09-10T12:00:00.000Z" })) };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
  const asAdmin = (req) => req.set("x-admin-passcode", "changeme");
  const savePaper = (body = PAPER) => asAdmin(request(createApp()).post("/api/admin/paper-waivers")).send(body);
  const insertCall = () => queryMock.mock.calls.find(([sql]) => sql.includes("INSERT INTO waiver_submissions"));

  beforeEach(async () => {
    await settle();
    queryMock.mockReset();
    queryMock.mockResolvedValue(STORED);
    sendMailMock.mockReset();
    sendMailMock.mockResolvedValue({ messageId: "<abc@local>", accepted: [], rejected: [] });
    process.env.ADMIN_PASSCODE = "changeme";
    process.env.WAIVER_NOTIFY_EMAIL = "gravitasmma@gmail.com";
  });

  afterEach(async () => {
    await settle();
    delete process.env.SPARTRACKER_WAIVER_URL;
    delete process.env.SPARTRACKER_WAIVER_TOKEN;
    vi.unstubAllGlobals();
  });

  it("stores a paper waiver with the photo as its signature, and sends it on like any other", async () => {
    process.env.SPARTRACKER_WAIVER_URL = "https://mattracker.example.com/api/waiver-signed";
    process.env.SPARTRACKER_WAIVER_TOKEN = "waiver-token";
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true, text: () => Promise.resolve("{}") }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await savePaper();

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ ids: [31, 32], emailed: true });
    const [sql, params] = insertCall();
    expect(params).toHaveLength(44);
    const rows = [0, 1].map((i) => params.slice(i * 22, i * 22 + 22));
    expect(rows.map((r) => [r[2], r[3]])).toEqual([
      ["Jane Smith", null],
      ["Max Smith", "Jane Smith"],
    ]);
    for (const row of rows) {
      // waiver_text_version, accepted, signature_name, signature_data_url, signed_on_paper
      expect(row.slice(16, 21)).toEqual(["paper", true, "Jane Smith", SIGNATURE_PNG, true]);
      // Dated by what is written on the page.
      expect(row[21]).toEqual(new Date("2026-09-10T12:00:00Z"));
    }
    expect(sql).toMatch(/COALESCE\(\$22::timestamptz, now\(\)\)/);

    await waitFor("both emails", () => sendMailMock.mock.calls.length === 2);
    const gym = sendMailMock.mock.calls.find(([m]) => m.to === "gravitasmma@gmail.com")[0];
    expect(gym.text).toContain("Signed on paper");
    expect(gym.attachments[0].content.subarray(0, 5).toString()).toBe("%PDF-");
    expect(sendMailMock.mock.calls.some(([m]) => m.to === "jane@example.com")).toBe(true);

    await waitFor("the MatIQ call", () => fetchMock.mock.calls.length === 1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.participants).toEqual([{ name: "Jane Smith" }, { name: "Max Smith" }]);
  });

  it("keeps a paper waiver with no email on it, and emails only the gym", async () => {
    queryMock.mockResolvedValue({ rows: [STORED.rows[0]] });

    const res = await savePaper({ ...PAPER, signer: { name: "Jane Smith" }, participants: [PAPER.participants[0]] });

    expect(res.status).toBe(201);
    expect(res.body.emailed).toBe(false);
    await waitFor("the gym's email", () => sendMailMock.mock.calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sendMailMock.mock.calls.map(([m]) => m.to)).toEqual(["gravitasmma@gmail.com"]);
  });

  it("renders the photo of the signed page into the PDF", async () => {
    const pdf = await renderWaiverPdf({ ...SUBMISSION, signedOnPaper: true, waiverTextVersion: "paper" });

    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    // The photo gets a page of its own after the details.
    expect(pdf.toString("latin1").match(/\/Type \/Page\b/g)).toHaveLength(2);
  });

  it.each([
    ["nobody has checked it is signed", { confirmedSigned: false }, /Check the paper waiver is signed/],
    ["there is no photo", { scanDataUrl: undefined }, /Add the photo/],
    ["it is dated in the future", { signedOn: "2099-01-01" }, /can't be in the future/],
    ["an adult is listed as a child", { participants: [{ name: "Grown Kid", dateOfBirth: "1990-01-01" }] }, /18 or over/],
  ])("refuses a paper waiver where %s", async (_label, change, message) => {
    const res = await savePaper({ ...PAPER, ...change });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("is for admins only", async () => {
    const res = await request(createApp()).post("/api/admin/paper-waivers").send(PAPER);

    expect(res.status).toBe(401);
    expect(queryMock).not.toHaveBeenCalled();
  });
});

// The real mailer, unmocked, so its SMTP config handling is actually exercised.
describe("smtp mailer config", () => {
  const KEYS = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM", "SMTP_STARTTLS"];
  let saved;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("is disabled until both host and sender are set", async () => {
    const mailer = await vi.importActual("../src/mailer.js");

    expect(mailer.isMailerConfigured()).toBe(false);
    process.env.SMTP_HOST = "smtp.gmail.com";
    expect(mailer.isMailerConfigured()).toBe(false);
    process.env.SMTP_FROM = "Gravitas <gravitasmma@gmail.com>";
    expect(mailer.isMailerConfigured()).toBe(true);
  });

  it("defaults to port 587 with STARTTLS", async () => {
    const mailer = await vi.importActual("../src/mailer.js");
    process.env.SMTP_HOST = "smtp.gmail.com";
    process.env.SMTP_FROM = "a@b.com";

    const config = mailer.getMailerConfig();
    expect(config.port).toBe(587);
    expect(config.startTls).toBe(true);
  });

  it("honors SMTP_STARTTLS=false and an explicit port", async () => {
    const mailer = await vi.importActual("../src/mailer.js");
    process.env.SMTP_HOST = "smtp.gmail.com";
    process.env.SMTP_FROM = "a@b.com";
    process.env.SMTP_PORT = "465";
    process.env.SMTP_STARTTLS = "false";

    const config = mailer.getMailerConfig();
    expect(config.port).toBe(465);
    expect(config.startTls).toBe(false);
  });

  it("refuses to send when unconfigured", async () => {
    const mailer = await vi.importActual("../src/mailer.js");
    await expect(mailer.sendMail({ to: "a@b.com", subject: "s", text: "t" })).rejects.toThrow(
      /SMTP is not configured/
    );
  });
});
