import { neon } from "@neondatabase/serverless";
import { withInquiryTable } from "../lib/inquiries.mjs";
import { takeAttempt } from "../lib/rate-limit.mjs";
import { createTransport } from "nodemailer";

export default async function inquiry(req, res) {
  const reply = (status, value) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(value));
  };
  const origin = req.headers.origin;
  // only the site itself (or a local dev server) may submit inquiries
  if (origin && origin !== `https://${req.headers.host}` &&
      !(origin === `http://${req.headers.host}` && /^((127\.0\.0\.1)|localhost):\d+$/.test(req.headers.host))) {
    return reply(403, {});
  }
  if (req.method === "OPTIONS") return reply(204, {});
  if (req.method !== "POST") return reply(405, {});
  if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) return reply(415, {});
  let body = req.body;
  if (body === undefined) {
    let text = "";
    for await (const chunk of req) {
      text += chunk;
      if (Buffer.byteLength(text) > 32000) return reply(413, {});
    }
    try { body = JSON.parse(text); } catch { return reply(400, {}); }
  }
  const details = {};
  for (const [key, limit] of Object.entries({ name: 150, company: 200, email: 254, phone: 60, industry: 100, message: 5000 })) {
    const value = body?.[key] ?? "";
    if (typeof value !== "string" || value.length > limit) return reply(400, {});
    details[key] = value.trim();
  }
  if (!details.name || !details.message || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(details.email) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(body?.id || "")) return reply(400, {});
  // Hidden trap field: people never see it, form-filling bots do. Pretend success so bots don't adapt.
  if (body?.website) return reply(201, { received: true });
  let failedStep = "database connection";
  try {
    const sql = neon(process.env.DATABASE_URL);
    failedStep = "rate limit check";
    const wait = await takeAttempt(sql, req, "inquiry");
    if (wait) {
      res.setHeader("Retry-After", String(wait));
      return reply(429, {});
    }
    failedStep = "save inquiry";
    const inserted = await withInquiryTable(sql, () => sql`insert into aeva_inquiries (id, details) values
      (${body.id}, ${JSON.stringify(details)}::jsonb) on conflict (id) do nothing returning id`);
    // Only a new row sends an email, so a retried submission doesn't notify twice.
    failedStep = "send inquiry email";
    if (inserted.length) await sendInquiryEmails(details);
    return reply(201, { received: true });
  } catch (error) {
    console.error("Inquiry submission failed", {
      step: failedStep,
      code: typeof error?.code === "string" ? error.code : undefined,
      name: typeof error?.name === "string" ? error.name : undefined,
    });
    return reply(503, {});
  }
}

/* Sends two emails over SMTP when SMTP_HOST, SMTP_USER, SMTP_PASS and INQUIRY_NOTIFY_TO are set:
   the inquiry to the Aeva team, and a confirmation to the visitor. The inquiry is already saved,
   so a failed email never fails the visitor's submission. */
async function sendInquiryEmails(details) {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, INQUIRY_NOTIFY_TO, INQUIRY_NOTIFY_FROM } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS || !INQUIRY_NOTIFY_TO) return;
  const port = Number(SMTP_PORT) || 465;
  const from = INQUIRY_NOTIFY_FROM || `Aeva Chemicals <${SMTP_USER}>`;
  const oneLine = value => value.replace(/[\r\n]+/g, " ");
  const transport = createTransport({
    host: SMTP_HOST, port, secure: port === 465, // 465 uses TLS from the start; 587 upgrades with STARTTLS
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 8000,
  });

  const toTeam = {
    from, to: INQUIRY_NOTIFY_TO, replyTo: details.email,
    subject: oneLine(`New website inquiry from ${details.name}`).slice(0, 200),
    text: [
      `Name: ${details.name}`, `Company: ${details.company || "-"}`, `Email: ${details.email}`,
      `Phone: ${details.phone || "-"}`, `Industry: ${details.industry || "-"}`, "", details.message,
    ].join("\n"),
  };
  // Fixed wording only: nothing the visitor typed is repeated, so the form can't be used to
  // send someone else an email with chosen content.
  const toVisitor = {
    from, to: details.email, replyTo: INQUIRY_NOTIFY_TO.split(",")[0].trim(),
    subject: "We received your inquiry | Aeva Chemicals",
    text: [
      "Hello,", "",
      "Thank you for contacting Aeva Chemicals. Your inquiry has reached our team, and we reply within one working day.", "",
      "If you need to add anything, reply to this email or write to info@aevachemicals.com.", "",
      "Aeva Chemicals", "https://www.aevachemicals.com",
    ].join("\n"),
  };

  const results = await Promise.allSettled([transport.sendMail(toTeam), transport.sendMail(toVisitor)]);
  results.forEach((result, i) => {
    if (result.status === "rejected") {
      console.error(`Inquiry ${i ? "confirmation" : "team"} email failed: ${result.reason?.code || result.reason?.name}`);
    }
  });
}
