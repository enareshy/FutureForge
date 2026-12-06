// A tiny SMTP server for the delivery tests, run as its own process (the transport blocks its caller while it sends, so the server cannot live in the test's process).
// Usage: node fake-smtp-server.mjs <ok|reject|auth>. Prints {"port":N} when ready and one {"mail":{...}} line per message received.
import net from "node:net";

const mode = process.argv[2] || "ok";
const server = net.createServer((socket) => {
  let data = false; let buf = ""; let mail = { to: [], body: "" }; let authed = false;
  const say = (t) => socket.write(`${t}\r\n`);
  socket.on("error", () => {});
  say("220 test.local ESMTP");
  socket.on("data", (chunk) => {
    buf += chunk.toString();
    let i;
    while ((i = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data) {
        if (line === ".") { data = false; process.stdout.write(`${JSON.stringify({ mail })}\n`); mail = { to: [], body: "" }; say("250 queued as 1"); } else mail.body += `${line}\n`;
        continue;
      }
      const up = line.toUpperCase();
      if (up.startsWith("EHLO") || up.startsWith("HELO")) socket.write(`250-test.local\r\n${mode === "auth" ? "250-AUTH PLAIN LOGIN\r\n" : ""}250 8BITMIME\r\n`);
      else if (up.startsWith("AUTH PLAIN")) { const cred = line.split(" ")[2]; const [, user, pass] = Buffer.from(cred || "", "base64").toString().split("\0"); if (user === "mailer" && pass === "s3cret") { authed = true; say("235 ok"); } else say("535 5.7.8 authentication failed"); }
      else if (up.startsWith("MAIL FROM")) say(mode === "auth" && !authed ? "530 authentication required" : "250 ok");
      else if (up.startsWith("RCPT TO")) { if (mode === "reject") say("550 5.1.1 no such user"); else { mail.to.push(line.slice(8)); say("250 ok"); } }
      else if (up === "DATA") { data = true; say("354 go"); }
      else if (up === "QUIT") { say("221 bye"); socket.end(); }
      else say("250 ok");
    }
  });
});
server.listen(0, "127.0.0.1", () => process.stdout.write(`${JSON.stringify({ port: server.address().port })}\n`));
