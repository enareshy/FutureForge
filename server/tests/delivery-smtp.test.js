process.env.FILE_STORAGE_PROVIDER = "memory";

// The SMTP transport really talks SMTP: against a small local server it delivers the message, reports a refused login or recipient honestly, refuses private
// networks unless the operator allows them, and keeps the password out of the command line.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { encryptJson } from "../crypto.js";
import { resolveTransport } from "../services/delivery/transports.js";

describe("Delivery: SMTP transport", () => {
  const servers = []; const ports = {}; const mails = [];
  const start = (mode) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/fake-smtp-server.mjs", import.meta.url)), mode], { stdio: ["ignore", "pipe", "inherit"] });
    servers.push(child);
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf(String.fromCharCode(10))) >= 0) {
        const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (msg.port) { ports[mode] = msg.port; resolve(); }
        if (msg.mail) mails.push(msg.mail);
      }
    });
    child.on("error", reject);
  });
  before(async () => { for (const m of ["ok", "reject", "auth"]) await start(m); });
  after(() => servers.forEach((s) => s.kill()));

  const provider = (config, secrets = {}, mode = "ok") => ({ code: "T", type: "smtp", row: { config_json: JSON.stringify({ host: "127.0.0.1", port: ports[mode], allow_plaintext: true, from_email: "purchasing@customer.example", ...config }), secrets_enc: encryptJson(secrets) } });
  const send = (p, to = "vendor@v.example") => resolveTransport({ type: "smtp" }, "email").handler({ provider: p, request: { channel: "email", recipient_address: to, subject: "Purchase order PO-000001", body: "Hello vendor" } });

  test("a private address is refused unless the operator allows it", () => {
    delete process.env.DELIVERY_SMTP_ALLOW_PRIVATE;
    const r = send(provider({}));
    assert.equal(r.ok, false);
    assert.equal(r.error_code, "provider_not_allowed");
    assert.equal(r.permanent, true);
    assert.equal(mails.length, 0);
  });

  test("a message is delivered to the server with its subject and text", () => {
    process.env.DELIVERY_SMTP_ALLOW_PRIVATE = "1";
    const r = send(provider({}));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.response.transport, "smtp");
    assert.match(r.response.message_id, /@/);
    return new Promise((resolve) => setTimeout(resolve, 300)).then(() => {
    assert.equal(mails.length, 1);    assert.match(mails[0].body, /Subject: Purchase order PO-000001/);
    assert.match(mails[0].body, /Hello vendor/);
    assert.match(mails[0].body, /From: purchasing@customer\.example/);
    });
  });

  test("a refused recipient is permanent, a wrong password is permanent, a closed port is retried", () => {
    process.env.DELIVERY_SMTP_ALLOW_PRIVATE = "1";
    const refused = send(provider({}, {}, "reject"));
    assert.equal(refused.ok, false);
    assert.equal(refused.permanent, true);
    const wrong = send(provider({ username: "mailer" }, { password: "nope" }, "auth"));
    assert.equal(wrong.ok, false);
    assert.equal(wrong.error_code, "authentication_failed");
    assert.equal(wrong.permanent, true);
    const right = send(provider({ username: "mailer" }, { password: "s3cret" }, "auth"));
    assert.equal(right.ok, true, JSON.stringify(right));
    const closed = send(provider({ port: 1 }));
    assert.equal(closed.ok, false);
    assert.equal(closed.error_code, "connection_failed");
    assert.notEqual(closed.permanent, true, "a connection failure is worth retrying");
  });

  test("missing settings are reported as such, and a plain-text connection needs the explicit switch", () => {
    process.env.DELIVERY_SMTP_ALLOW_PRIVATE = "1";
    assert.equal(send(provider({ host: "" })).error_code, "provider_not_configured");
    assert.equal(send(provider({ from_email: "" })).error_code, "provider_not_configured");
    const strict = send(provider({ allow_plaintext: false }));
    assert.equal(strict.ok, false, "STARTTLS is required unless the customer allows plain text");
    assert.equal(send(provider({}), "").error_code, "invalid_recipient");
  });
});
