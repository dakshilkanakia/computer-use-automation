/**
 * Mock legacy back-office app: "Meridian Credit Union — Teller Console".
 *
 * Deliberately hostile surface, imitating a 2000s-era server-rendered core
 * banking screen:
 *   - table-based layout, nested tables
 *   - no test IDs, no semantic classes (c1/c2/... only), few element ids
 *   - full-page form posts, meaningful state only visible in rendered HTML
 *
 * Fault injection (for demonstrating runtime error handling on replay):
 *   POST /__inject { "fault": "session_timeout" | "interstitial" | "slow" | "server_error", "times": 1 }
 *   Faults are consumed on the next matching request(s), then behavior returns
 *   to normal. This simulates errors that legitimately occur at runtime.
 */
import express from "express";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const PORT = Number(process.env.MOCK_APP_PORT ?? 4173);

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

interface Account {
  number: string;
  type: string;
  nickname: string;
  balance: number;
  opened: string;
}
interface Member {
  id: string;
  name: string;
  since: string;
  phone: string;
  accounts: Account[];
}

const members: Record<string, Member> = {
  "1001": {
    id: "1001",
    name: "ALICE M JOHNSON",
    since: "2011-03-14",
    phone: "555-0142",
    accounts: [
      { number: "1001-S01", type: "SAVINGS", nickname: "PRIMARY SAVINGS", balance: 4821.55, opened: "2011-03-14" },
      { number: "1001-C01", type: "CHECKING", nickname: "EVERYDAY CHECKING", balance: 1204.1, opened: "2013-07-02" },
    ],
  },
  "1002": {
    id: "1002",
    name: "ROBERT T SMITH",
    since: "2018-11-30",
    phone: "555-0177",
    accounts: [
      { number: "1002-S01", type: "SAVINGS", nickname: "PRIMARY SAVINGS", balance: 150.0, opened: "2018-11-30" },
    ],
  },
  "2002": {
    id: "2002",
    name: "CAROL A DIAZ",
    since: "2005-01-19",
    phone: "555-0163",
    accounts: [
      { number: "2002-S01", type: "SAVINGS", nickname: "PRIMARY SAVINGS", balance: 98230.77, opened: "2005-01-19" },
      { number: "2002-M01", type: "MONEY MARKET", nickname: "MM PLUS", balance: 25000.0, opened: "2019-06-11" },
    ],
  },
};

let subAccountCounter = 10;

// ---------------------------------------------------------------------------
// Fault injection
// ---------------------------------------------------------------------------

type Fault = "session_timeout" | "interstitial" | "slow" | "server_error";
const pendingFaults: Partial<Record<Fault, number>> = {};

app.post("/__inject", (req, res) => {
  const fault = req.body.fault as Fault;
  const times = Number(req.body.times ?? 1);
  if (!["session_timeout", "interstitial", "slow", "server_error"].includes(fault)) {
    res.status(400).json({ error: "unknown fault" });
    return;
  }
  pendingFaults[fault] = (pendingFaults[fault] ?? 0) + times;
  res.json({ ok: true, pending: pendingFaults });
});

app.post("/__reset", (_req, res) => {
  for (const k of Object.keys(pendingFaults)) delete pendingFaults[k as Fault];
  res.json({ ok: true });
});

function consumeFault(fault: Fault): boolean {
  const n = pendingFaults[fault] ?? 0;
  if (n > 0) {
    pendingFaults[fault] = n - 1;
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Rendering helpers (legacy look: tables, generic classes, inline styles)
// ---------------------------------------------------------------------------

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function page(title: string, body: string, opts: { interstitial?: boolean } = {}): string {
  const interstitial = opts.interstitial
    ? `<div class="c9" style="position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,.45)">
         <table width="420" align="center" style="margin-top:140px;background:#fffbe6;border:2px solid #8a7000">
           <tr><td class="c2" style="padding:10px;font-weight:bold">IMPORTANT NOTICE</td></tr>
           <tr><td style="padding:10px">Scheduled maintenance window Sunday 02:00&ndash;04:00 ET. Core services may be briefly unavailable.</td></tr>
           <tr><td align="center" style="padding:10px"><form method="get" action=""><button type="submit" name="ack" value="1">Dismiss</button></form></td></tr>
         </table>
       </div>`
    : "";
  return `<!DOCTYPE html>
<html>
<head><title>${esc(title)} - Meridian CU Teller Console</title>
<style>
  body { font-family: Verdana, Geneva, sans-serif; font-size: 12px; margin: 0; background: #d8dee6; }
  .c1 { background: #1d3557; color: #fff; }
  .c2 { background: #e9edf2; }
  .c3 { border: 1px solid #9aa5b1; border-collapse: collapse; }
  .c3 td, .c3 th { border: 1px solid #9aa5b1; padding: 3px 8px; }
  .c4 { color: #8b0000; font-weight: bold; }
  .c5 { color: #045d1d; font-weight: bold; }
  a { color: #14477a; }
</style>
</head>
<body>
<table width="100%" cellpadding="6" cellspacing="0">
  <tr class="c1"><td><b>MERIDIAN CREDIT UNION</b> &mdash; Teller Console v3.2.11</td>
  <td align="right">Operator: T-4407 | Branch: 012</td></tr>
</table>
<table width="960" align="center" cellpadding="10" cellspacing="0" style="background:#fff;margin-top:12px">
  <tr><td>
${body}
  </td></tr>
</table>
<table width="960" align="center"><tr><td class="c2" align="center" style="font-size:10px;padding:4px">
  UNAUTHORIZED ACCESS PROHIBITED &bull; SESSION LOGGED &bull; MCU-CORE 3.2.11
</td></tr></table>
${interstitial}
</body></html>`;
}

function sessionExpiredPage(): string {
  return page(
    "Session Expired",
    `<table width="100%"><tr><td align="center" style="padding:30px">
      <span class="c4">YOUR SESSION HAS EXPIRED</span><br><br>
      For security reasons you have been signed out due to inactivity.<br><br>
      <a href="/">Return to console home</a>
    </td></tr></table>`
  );
}

// Middleware applying injected faults to all normal GET pages.
app.use((req, res, next) => {
  if (req.path.startsWith("/__")) return next();
  if (consumeFault("server_error")) {
    res.status(500).send(page("Error", `<span class="c4">SYSTEM ERROR MCU-0500</span><br>An unexpected error occurred processing your request. Contact operations.`));
    return;
  }
  if (consumeFault("session_timeout")) {
    res.status(200).send(sessionExpiredPage());
    return;
  }
  if (consumeFault("slow")) {
    setTimeout(next, 6000);
    return;
  }
  next();
});

function withInterstitial(req: express.Request): boolean {
  // Interstitial only shows when injected; dismiss = same URL with ?ack=1
  if (req.query.ack === "1") return false;
  return consumeFault("interstitial");
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

app.get("/", (req, res) => {
  res.send(
    page(
      "Home",
      `
<table width="100%"><tr>
  <td valign="top" width="60%">
    <b>MEMBER LOOKUP</b>
    <form method="get" action="/member/search">
      <table cellpadding="4">
        <tr><td>Member Number:</td><td><input type="text" name="q" size="14"></td>
            <td><button type="submit">Search</button></td></tr>
      </table>
    </form>
    <span style="font-size:10px">Enter the exact member number. Partial search unavailable in this release.</span>
  </td>
  <td valign="top" class="c2" style="padding:8px">
    <b>BULLETINS</b><br>
    &bull; New sub-account products effective 06/01.<br>
    &bull; Wire cutoff 15:30 ET.<br>
    &bull; Remember to verify member identity per policy 4.2.
  </td>
</tr></table>`,
      { interstitial: withInterstitial(req) }
    )
  );
});

app.get("/member/search", (req, res) => {
  const q = String(req.query.q ?? "").trim();
  const member = members[q];
  if (!member) {
    res.send(
      page(
        "Search Result",
        `<b>MEMBER LOOKUP</b><br><br>
         <span class="c4">NO MATCHING MEMBER RECORD</span><br>
         No member was found for number &quot;${esc(q)}&quot;. Verify the number and try again.<br><br>
         <a href="/">Back to lookup</a>`
      )
    );
    return;
  }
  res.redirect(`/member/${member.id}`);
});

app.get("/member/:id", (req, res) => {
  const member = members[req.params.id];
  if (!member) {
    res.send(page("Not Found", `<span class="c4">NO MATCHING MEMBER RECORD</span><br><a href="/">Back to lookup</a>`));
    return;
  }
  const rows = member.accounts
    .map(
      (a) => `<tr>
        <td>${esc(a.number)}</td><td>${esc(a.type)}</td><td>${esc(a.nickname)}</td>
        <td align="right">$${a.balance.toFixed(2)}</td><td>${esc(a.opened)}</td></tr>`
    )
    .join("\n");
  res.send(
    page(
      `Member ${member.id}`,
      `
<table width="100%"><tr><td><b>MEMBER PROFILE</b></td><td align="right"><a href="/">New lookup</a></td></tr></table>
<table class="c3" width="100%" cellpadding="4" style="margin-top:6px">
  <tr class="c2"><td width="20%">Member Number</td><td>${esc(member.id)}</td></tr>
  <tr class="c2"><td>Name</td><td>${esc(member.name)}</td></tr>
  <tr class="c2"><td>Member Since</td><td>${esc(member.since)}</td></tr>
  <tr class="c2"><td>Phone</td><td>${esc(member.phone)}</td></tr>
</table>
<br><b>ACCOUNTS</b>
<table class="c3" width="100%" cellpadding="4">
  <tr class="c1"><th>Account No.</th><th>Type</th><th>Nickname</th><th>Balance</th><th>Opened</th></tr>
  ${rows}
</table>
<br>
<table width="100%"><tr><td>
  <a href="/member/${member.id}/subaccount/new">Open new sub-account</a> &nbsp;|&nbsp;
  <a href="#" onclick="return false">Order card</a> &nbsp;|&nbsp;
  <a href="#" onclick="return false">Statements</a>
</td></tr></table>`,
      { interstitial: withInterstitial(req) }
    )
  );
});

app.get("/member/:id/subaccount/new", (req, res) => {
  const member = members[req.params.id];
  if (!member) {
    res.send(page("Not Found", `<span class="c4">NO MATCHING MEMBER RECORD</span>`));
    return;
  }
  const err = req.query.err ? `<span class="c4">${esc(String(req.query.err))}</span><br><br>` : "";
  res.send(
    page(
      "New Sub-Account",
      `
<b>OPEN NEW SUB-ACCOUNT</b> &mdash; Member ${esc(member.id)} (${esc(member.name)})<br><br>
${err}
<form method="post" action="/member/${member.id}/subaccount/review">
<table cellpadding="4">
  <tr><td>Product Type:</td><td>
    <select name="ptype">
      <option value="">-- select --</option>
      <option value="SAVINGS">Sub Savings</option>
      <option value="CHECKING">Sub Checking</option>
      <option value="MONEY MARKET">Money Market</option>
    </select></td></tr>
  <tr><td>Nickname:</td><td><input type="text" name="nick" size="24"></td></tr>
  <tr><td>Initial Deposit ($):</td><td><input type="text" name="dep" size="10"></td></tr>
  <tr><td></td><td><button type="submit">Continue</button></td></tr>
</table>
</form>
<a href="/member/${member.id}">Cancel and return to profile</a>`,
      { interstitial: withInterstitial(req) }
    )
  );
});

app.post("/member/:id/subaccount/review", (req, res) => {
  const member = members[req.params.id];
  if (!member) {
    res.send(page("Not Found", `<span class="c4">NO MATCHING MEMBER RECORD</span>`));
    return;
  }
  const ptype = String(req.body.ptype ?? "");
  const nick = String(req.body.nick ?? "").trim();
  const dep = String(req.body.dep ?? "").trim();
  const depNum = Number(dep);
  let err = "";
  if (!ptype) err = "VALIDATION ERROR: Product type is required.";
  else if (!nick) err = "VALIDATION ERROR: Nickname is required.";
  else if (!dep || Number.isNaN(depNum) || depNum < 5) err = "VALIDATION ERROR: Initial deposit must be a number of at least $5.00.";
  if (err) {
    res.redirect(`/member/${member.id}/subaccount/new?err=${encodeURIComponent(err)}`);
    return;
  }
  res.send(
    page(
      "Review Sub-Account",
      `
<b>REVIEW NEW SUB-ACCOUNT</b> &mdash; Member ${esc(member.id)}<br><br>
Please verify the details below. Selecting <b>Confirm and Open</b> will open the account immediately.<br><br>
<table class="c3" cellpadding="4" width="60%">
  <tr class="c2"><td>Product Type</td><td>${esc(ptype)}</td></tr>
  <tr class="c2"><td>Nickname</td><td>${esc(nick)}</td></tr>
  <tr class="c2"><td>Initial Deposit</td><td>$${depNum.toFixed(2)}</td></tr>
</table>
<br>
<form method="post" action="/member/${member.id}/subaccount/confirm">
  <input type="hidden" name="ptype" value="${esc(ptype)}">
  <input type="hidden" name="nick" value="${esc(nick)}">
  <input type="hidden" name="dep" value="${esc(dep)}">
  <button type="submit">Confirm and Open</button>
</form>
<br><a href="/member/${member.id}/subaccount/new">Go back and edit</a>`
    )
  );
});

app.post("/member/:id/subaccount/confirm", (req, res) => {
  const member = members[req.params.id];
  if (!member) {
    res.send(page("Not Found", `<span class="c4">NO MATCHING MEMBER RECORD</span>`));
    return;
  }
  if (consumeFault("server_error")) {
    res.status(500).send(page("Error", `<span class="c4">SYSTEM ERROR MCU-0500</span><br>The account could not be opened. Contact operations.`));
    return;
  }
  const ptype = String(req.body.ptype ?? "SAVINGS");
  const nick = String(req.body.nick ?? "").trim().toUpperCase();
  const depNum = Number(String(req.body.dep ?? "0"));
  const prefix = ptype === "CHECKING" ? "C" : ptype === "MONEY MARKET" ? "M" : "S";
  const acct: Account = {
    number: `${member.id}-${prefix}${String(subAccountCounter++).padStart(2, "0")}`,
    type: ptype,
    nickname: nick,
    balance: depNum,
    opened: new Date().toISOString().slice(0, 10),
  };
  member.accounts.push(acct);
  res.send(
    page(
      "Sub-Account Opened",
      `
<span class="c5">SUB-ACCOUNT OPENED SUCCESSFULLY</span><br><br>
<table class="c3" cellpadding="4" width="60%">
  <tr class="c2"><td>New Account No.</td><td><b>${esc(acct.number)}</b></td></tr>
  <tr class="c2"><td>Product Type</td><td>${esc(acct.type)}</td></tr>
  <tr class="c2"><td>Nickname</td><td>${esc(acct.nickname)}</td></tr>
  <tr class="c2"><td>Initial Deposit</td><td>$${acct.balance.toFixed(2)}</td></tr>
</table>
<br>
<a href="/member/${member.id}">Return to member profile</a>`
    )
  );
});

app.listen(PORT, () => {
  console.log(`[mock-app] Meridian CU Teller Console listening on http://localhost:${PORT}`);
});
