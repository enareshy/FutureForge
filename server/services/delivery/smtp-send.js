// Sends one e-mail over SMTP. Run as a child process by the delivery transport (transports.js): the delivery worker is synchronous, SMTP is not, and a child
// process keeps one slow mail server from stalling it beyond a timeout. The request (server settings, credentials, message) arrives on stdin, never on the command line,
// and the answer is one line of JSON on stdout.
import dns from "node:dns/promises";
import net from "node:net";
import nodemailer from "nodemailer";

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const { config = {}, secrets = {}, mail = {}, allowPrivate = false } = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const yes = (v) => v === true || String(v).toLowerCase() === "true";
const answer = (o) => { process.stdout.write(`${JSON.stringify(o)}\n`); process.exit(0); };

// A customer administrator chooses the mail server, so it must not become a way to reach the platform's own network: private, loopback and link-local
// addresses are refused unless the operator allows them (an on-premise or air-gapped install, or a local test mail catcher).
const isPrivate = (ip) => {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const x = ip.toLowerCase();
  return x === "::1" || x === "::" || x.startsWith("fe80") || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("::ffff:");
};

try {
  const host = String(config.host || "").trim();
  if (!host) answer({ ok: false, code: "provider_not_configured", permanent: true, error: "The SMTP host is not set" });
  const port = Number(config.port || (config.secure ? 465 : 587));
  const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!allowPrivate && addresses.some((a) => isPrivate(a.address))) answer({ ok: false, code: "provider_not_allowed", permanent: true, error: `The SMTP host ${host} is on a private network, which this installation does not allow` });
  const secure = yes(config.secure);
  const transporter = nodemailer.createTransport({
    host, port, secure,
    requireTLS: !secure && !yes(config.allow_plaintext),
    auth: config.username ? { user: config.username, pass: secrets.password || secrets.api_key || "" } : undefined,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 25000,
  });
  const info = await transporter.sendMail({ from: config.from_email, replyTo: config.reply_to || undefined, to: mail.to, subject: mail.subject || "", text: mail.text || "" });
  const rejected = (info.rejected || []).length;
  if (rejected && !(info.accepted || []).length) answer({ ok: false, code: "recipient_rejected", permanent: true, error: `The mail server refused the recipient: ${info.response || ""}`.slice(0, 300) });
  answer({ ok: true, messageId: info.messageId || "", response: String(info.response || "").slice(0, 200) });
} catch (error) {
  const code = String(error.code || "");
  const permanent = code === "EAUTH" || (Number(error.responseCode) >= 500 && Number(error.responseCode) < 600);
  answer({ ok: false, code: code === "EAUTH" ? "authentication_failed" : permanent ? "recipient_rejected" : "connection_failed", permanent, error: String(error.message || error).slice(0, 300) });
}
