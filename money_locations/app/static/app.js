"use strict";
let spendingSummary = null;
let state,
  revision,
  reports,
  editing = null,
  timer = null,
  saveChain = Promise.resolve(),
  dirty = false,
  includeHome = false,
  hasImportedData = false,
  authProvider = "password";
const $ = (s) => document.querySelector(s);
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const plainGbp = (v) =>
  v === null || v === undefined
    ? "Not available"
    : new Intl.NumberFormat("en-GB", {
        style: "currency",
        currency: "GBP",
      }).format(v);
const day = (v) =>
  v
    ? new Date(v + "T12:00:00").toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
      })
    : "Opening snapshot";
const today = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
const clone = (v) => JSON.parse(JSON.stringify(v));
const signClass = (v) =>
  v === null || v === undefined || v === "" || !Number.isFinite(Number(v))
    ? "" : Number(v) > 0 ? "positive" : Number(v) < 0 ? "negative" : "zero";
const coloured = (v, text) => `<span class="financial-value ${signClass(v)}">${text}</span>`;
const gbp = (v) => coloured(v, plainGbp(v));
const signed = gbp;
const pct = (v) =>
  v === null || v === undefined ? "—" : coloured(v, `${Number(v).toFixed(2)}%`);
function colourInputs() {
  document.querySelectorAll('#view input[type="number"]').forEach(el => {
    el.classList.remove("positive", "negative", "zero");
    const sign = signClass(el.value);
    if (sign) el.classList.add(sign);
  });
}
document.addEventListener("input", e => {
  if (e.target.matches('#view input[type="number"]')) colourInputs();
});
document.addEventListener("change", colourInputs);
function error(e) {
  $("#error").hidden = false;
  $("#error").textContent = e.message || String(e);
}
function clearError() {
  $("#error").hidden = true;
}
async function api(path, body) {
  const r = await fetch(
    "api/" + path,
    body
      ? {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Money-Request": "1",
          },
          body: JSON.stringify(body),
        }
      : {},
  );
  const data = await r.json();
  if (r.status === 401 && path !== "auth/login") showLogin(data.error?.includes("Cloudflare") ? "cloudflare" : true);
  if (!r.ok) throw Error(data.error || "Request failed");
  return data;
}
async function load() {
  const d = await api("state");
  ({ state, revision, reports } = d);
  hasImportedData = Boolean(d.has_imported_data);
}
async function action(action, body = {}) {
  const d = await api("action", { action, revision, ...body });
  revision = d.revision;
  return d.result;
}
function badge(r) {
  if (r.legacy) return '<span class="badge warn">Provisional</span>';
  if (r.warnings?.length) return '<span class="badge warn">Check</span>';
  return '<span class="badge">Complete</span>';
}
function heading(title, subtitle, buttons = "") {
  return `<div class="title-row"><div><h1>${title}</h1><p class="muted">${subtitle}</p></div><div class="actions">${buttons}</div></div>`;
}
function chart(data, key) {
  if (data.length < 2)
    return '<p class="muted">Your trend will appear after two snapshots.</p>';
  const vals = data.map((r) => r[key]).filter((v) => v !== null);
  if (!vals.length)
    return "<p>Add a dated home valuation to see this view.</p>";
  let min = Math.min(...vals),
    max = Math.max(...vals);
  if (max === min) {
    max += 1;
    min -= 1;
  }
  const start = new Date(data[0].date).getTime(),
    end = new Date(data.at(-1).date).getTime();
  const pts = data
    .filter((r) => r[key] !== null)
    .map((r) => [
      64 + ((new Date(r.date).getTime() - start) / (end - start)) * 576,
      175 - ((r[key] - min) / (max - min)) * 150,
    ]);
  const poly = pts.map((p) => p.join(",")).join(" ");
  return `<svg class="chart" viewBox="0 0 660 210" role="img" aria-label="Net financial assets over time"><line class="grid" x1="64" y1="25" x2="640" y2="25"/><line class="grid" x1="64" y1="175" x2="640" y2="175"/><text class="${signClass(max)}" x="0" y="29">£${Math.round(max / 1000)}k</text><text class="${signClass(min)}" x="0" y="179">£${Math.round(min / 1000)}k</text><polygon class="area" points="${pts[0][0]},175 ${poly} ${pts.at(-1)[0]},175"/><polyline class="line" points="${poly}"/><text x="64" y="205">${esc(day(data[0].date))}</text><text x="640" y="205" text-anchor="end">${esc(day(data.at(-1).date))}</text></svg>`;
}
function metric(label, value, sub = "", hero = false) {
  return `<div class="card ${hero ? "hero" : ""}"><span class="muted">${label}</span><strong class="metric">${gbp(value)}</strong><small class="muted">${sub}</small></div>`;
}
function breakdown(r) {
  if (!r.previous_date)
    return '<p class="muted">This opening snapshot establishes your starting balances.</p>';
  return `<div class="breakdown"><div><span>Inferred savings from ordinary income</span><strong>${gbp(r.savings)}</strong></div><div><span>Investment return after mortgage cost</span><strong>${gbp(r.net_return)}</strong></div><div><span>Pension relief & account bonuses</span><strong>${gbp(r.tax_benefits)}</strong></div><div><span>Other capital changes</span><strong>${gbp(r.capital_change)}</strong></div><div class="total"><span>Change in net financial assets</span><strong>${gbp(r.balance_change)}</strong></div></div>`;
}
function longerView() {
  const periods = reports.filter((r) => r.previous_date);
  if (!periods.length) return "";
  const recent = periods.slice(-3);
  const sum = (rows, key) => rows.reduce((total, r) => total + Number(r[key] || 0), 0);
  const totalDays = sum(recent, "days");
  const per30 = (key) => totalDays ? (sum(recent, key) * 30) / totalDays : null;
  return `<section class="panel"><h2>The longer view</h2><p class="muted subtle">Rates are normalised to 30 days so uneven snapshot intervals are comparable. These use the latest ${recent.length} intervals. Imported estimates remain provisional.</p><div class="cards">${metric("Average inferred savings / 30 days", per30("savings"))}${metric("Average net return / 30 days", per30("net_return"))}${metric("Cumulative inferred savings", sum(periods, "savings"), "Since " + day(reports[0].date))}${metric("Cumulative net return", sum(periods, "net_return"), "Since " + day(reports[0].date))}</div></section>`;
}
function spendingOverviewMetric(r) {
  if(today() < "2026-12-01") return metric("Inferred spending", r.adjusted_spending, "After excluded payments");
  const m=spendingSummary?.months?.at(-1);
  return `<a class="card" href="#spending"><span class="muted">Calendar-month spending</span><strong class="metric">${plainGbp(m?.total)}</strong><small class="muted">${m ? esc(monthLabel(m.month)) + " · " + (m.range_covered ? "Month to date" : "Partial sync") : "LifeStage · from December 2026"}</small></a>`;
}

function monthLabel(month) {
  return new Date(month+"-01T12:00:00").toLocaleDateString("en-GB",{month:"long",year:"numeric"});
}
function spendingPage(d) {
  const m=d.months.find(row=>row.month===d.selected);
  const current=d.months.at(-1), previous=d.months.at(-2);
  const moneyText=v=>plainGbp(v);
  const card=(label,value,note="")=>`<div class="card"><span class="muted">${esc(label)}</span><strong class="metric">${moneyText(value)}</strong><small class="muted">${esc(note)}</small></div>`;
  const reviewCount=Object.values(m.review).reduce((a,b)=>a+b,0);
  const status=row=>row.current ? (row.range_covered?"Month to date · provisional":"Month to date · incomplete sync") : row.complete?"Full requested month · revisable":"Incomplete sync coverage";
  const reviewText=Object.entries(m.review).map(([k,n])=>`<li>${esc(k)}: ${n}</li>`).join("");
  const rows=(transactions)=>transactions.map(t=>`<tr><td>${esc(day(t.date))}</td><td>${esc(t.description)}<small>${esc(t.account)}</small></td><td>${esc(t.category)}<small>${esc(t.group)}</small></td><td class="num">${t.currency==="GBP"?gbp(t.amount):esc(t.currency)+" "+esc(t.amount)}</td><td>${t.included?"Included":"Not counted"}${t.review?`<small>${esc(t.review)}</small>`:""}</td></tr>`).join("");
  const transactionTable=transactions=>`<div class="table-wrap"><table><thead><tr><th>Date</th><th>Description</th><th>Category</th><th class="num">Amount</th><th>Treatment</th></tr></thead><tbody>${rows(transactions)||'<tr><td colspan="5">No matching transactions.</td></tr>'}</tbody></table></div>`;
  const max=Math.max(1,...d.months.map(x=>Math.abs(x.total||0)));
  const trend=d.months.slice().reverse().map(x=>`<tr><td><a href="#spending/${esc(x.month)}">${esc(monthLabel(x.month))}</a></td><td class="num">${moneyText(x.total)}</td><td><div style="width:${Math.max(0,Math.min(100,Math.abs(x.total||0)/max*100))}%;height:8px;background:currentColor;opacity:.55;border-radius:4px"></div></td><td>${esc(status(x))}</td></tr>`).join("");
  return heading("Spending","Actual LifeStage expenditure by calendar month, from December 2026.",'<a class="button" href="#moneyhub">Sync LifeStage</a>')+
    `<div class="cards">${card("This month",current.total,monthLabel(current.month)+" · "+status(current))}${card("Previous month",previous?.total,previous?monthLabel(previous.month):"Available from January 2027")}${card("Annualised expenditure",d.annualised,d.annual_months?"Based on "+d.annual_months+" completed month(s)":"Awaiting first completed month")}</div>
    <section class="panel"><h2>Monthly spending trend</h2><div class="table-wrap"><table><thead><tr><th>Month</th><th class="num">Net spending</th><th>Relative spending</th><th>Coverage</th></tr></thead><tbody>${trend}</tbody></table></div><div class="cards">${[3,6,12].map(n=>card(n+"-month average",d.averages[String(n)],"Completed months only")).join("")}</div></section>
    <section class="panel"><h2>${esc(monthLabel(m.month))}</h2><p class="muted subtle">${esc(status(m))}. Last successful sync: ${d.last_sync?esc(new Date(d.last_sync).toLocaleString("en-GB")):"Never"}. Covers transactions received from LifeStage; ${d.source_count} currently listed source accounts. Missing accounts or provider history may understate spending. Even completed months are recalculated from the latest data.</p>
    ${!m.range_covered?'<p class="notice">The requested LifeStage sync range does not yet cover this month through its reporting date. Do not treat the total as complete.</p>':""}
    ${Object.values(d.category_errors||{}).map(w=>`<p class="notice">${esc(w)} Category classification may be incomplete.</p>`).join("")}
    <div class="cards">${card("Net spending",m.total)}${card("Outgoing spending",m.total===null?null:m.gross)}${card("Refunds / credits",m.total===null?null:m.refunds)}</div>
    <p class="muted subtle">${m.count} counted transactions. Transfer and income categories, pending payments and duplicate records are excluded. Mortgage interest stays in the snapshot investment-cost calculation.</p>
    ${Object.entries(m.excluded).map(([k,n])=>`<span class="badge">${esc(k)}: ${n}</span> `).join("")}
    ${reviewCount?`<div class="notice"><strong>${reviewCount} transactions require review</strong><ul>${reviewText}</ul><p>Uncategorised outgoing transactions are included; unclear credits, conflicting duplicates, non-GBP and split transactions are not counted until resolved.</p></div>`:""}
    </section><section class="panel"><h2>Spending by category</h2>
    ${d.groups.map(g=>`<details><summary>${esc(g.name)} · ${moneyText(g.net)} · ${g.count} transactions</summary><div class="table-wrap"><table><thead><tr><th>Category</th><th class="num">Net spending</th><th>Count</th></tr></thead><tbody>${g.categories.map(c=>`<tr><td>${esc(c.name)}</td><td class="num">${moneyText(c.net)}</td><td>${c.count}</td></tr>`).join("")}</tbody></table></div>${transactionTable(d.transactions.filter(t=>t.included&&t.group===g.name))}</details>`).join("")||'<p class="muted">No spending transactions available for this month.</p>'}</section>
    <section class="panel"><h2>Transaction review</h2><details><summary>All counted and flagged transactions (${d.transactions.length})</summary>${transactionTable(d.transactions)}</details>${reviewCount?`<details open><summary>Transactions requiring review (${reviewCount})</summary>${transactionTable(d.transactions.filter(t=>t.review))}</details>`:""}<p class="muted subtle">Correct categories in LifeStage and sync again. Changes to earlier months update this report without modifying finalised financial snapshots.</p></section>`;
}


function annualPage(d) {
  const money=(v)=>v==null?"—":gbp(v);
  const dates=(a,b)=>a&&b?day(a)+" – "+day(b):"No recorded data";
  const transactionNote=y=>!y.transaction_start?"Not tracked before December 2026":dates(y.transaction_start,y.transaction_end)+(y.transaction_covered?"":" · incomplete sync");
  const snapshotNote=y=>dates(y.snapshot_start,y.snapshot_end)+(y.estimated_boundary?" · year-boundary estimate":"")+(y.legacy?" · imported history":"");
  const yearName=y=>String(y.year)+(y.current?" YTD":"");
  const latest=d.years[0];
  const table=d.years.map(y=>`<tr><td><strong>${esc(yearName(y))}</strong></td><td class="num">${money(y.income)}</td><td class="num">${money(y.spending)}</td><td class="num">${money(y.savings)}</td><td class="num">${money(y.net_return)}</td><td><small>Income &amp; spending: ${esc(transactionNote(y))}<br>Saving &amp; growth: ${esc(snapshotNote(y))}</small></td></tr>`).join("");
  const yearDetails=d.years.map(y=>`<details><summary>${esc(yearName(y))} · coverage and estimates</summary><div class="breakdown"><div><span>Income and spending period</span><strong>${esc(transactionNote(y))}</strong></div><div><span>Months with income / spending data</span><strong>${y.income_months||0} / ${y.spending_months||0}</strong></div><div><span>Snapshot period</span><strong>${esc(snapshotNote(y))}</strong></div><div><span>Days covered by snapshots</span><strong>${y.snapshot_days}</strong></div></div>${y.income_review||y.transaction_review?`<p class="notice">Income transactions requiring review: ${y.income_review}; spending transactions requiring review: ${y.transaction_review}.</p>`:""}${y.transaction_start?`<p><a href="#spending/${esc(y.transaction_start.slice(0,7))}">View spending transactions</a></p>`:""}</details>`).join("");
  return heading("Annual overview","Calendar-year income, spending, saving and investment growth.",'<a class="button" href="#history">Snapshot history</a>')+
    (latest?`<section class="panel"><h2>${esc(yearName(latest))}</h2><div class="cards">${metric("Mapped net income",latest.income,esc(transactionNote(latest)))}${metric("Actual spending",latest.spending,esc(transactionNote(latest)))}${metric("Inferred savings",latest.savings,esc(snapshotNote(latest)))}${metric("Net investment growth",latest.net_return,esc(snapshotNote(latest)))}</div></section>`:"")+
    `<section class="panel"><h2>Year by year</h2><div class="table-wrap"><table><thead><tr><th>Calendar year</th><th class="num">Net income</th><th class="num">Spending</th><th class="num">Saving</th><th class="num">Net investment growth</th><th>Coverage</th></tr></thead><tbody>${table}</tbody></table></div><p class="muted subtle">Income and spending use posted LifeStage transactions from 1 December 2026 only. Income includes your mapped sources (${esc(d.income_sources.join(", ")||"none configured")}). Missing figures are not zero. Saving and investment growth use finalised snapshots; investment growth is net of mortgage interest. Snapshot intervals crossing New Year are apportioned by days, so those annual allocations are estimates. Current-year figures stop at the latest available data, not necessarily the same date for all four measures.</p><p class="muted subtle">LifeStage sync: ${d.last_sync?esc(new Date(d.last_sync).toLocaleString("en-GB")):"Never"} · ${d.source_count} source accounts. Coverage refers to imported data, not proof that every bank account is included.</p>${Object.values(d.category_errors||{}).map(w=>`<p class="notice">${esc(w)}</p>`).join("")}</section><section class="panel"><h2>Year detail</h2>${yearDetails}</section>`;
}

function overview() {
  const r = reports.at(-1);
  if (!r)
    return (
      heading(
        "Your money, in one place.",
        "Start with your existing history or create your first snapshot.",
      ) +
      `<div class="panel empty"><h2>Welcome to Money Locations</h2><p class="muted">Import your prepared history file to pick up where your spreadsheet left off.</p><a class="button primary" href="#settings">Import history</a> <a class="button" href="#accounts">Add accounts</a></div>`
    );
  return (
    heading(
      "Your money, clearly.",
      `Latest snapshot · ${day(r.date)}`,
      `<a class="button primary" href="#checkin">New check-in</a>`,
    ) +
    `<div class="section-row">${badge(r)}<label class="toggle"><input type="checkbox" id="home-toggle" ${includeHome ? "checked" : ""}>Include home value</label></div><div class="cards">${metric(includeHome ? "Total net worth including home" : "Net financial assets", includeHome ? r.with_home : r.net_worth, includeHome ? (r.home_value_date ? "Home valued " + day(r.home_value_date) : "Add a valuation in settings") : "Includes mortgage; excludes property value", true)}${metric("Inferred savings", r.savings, "Includes mortgage principal")}${metric("Net investment return", r.net_return, "After allocated mortgage interest")}${spendingOverviewMetric(r)}</div>${r.warnings.length ? `<div class="notice"><strong>Worth checking</strong><ul>${r.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></div>` : ""}<div class="grid-two"><section class="panel"><div class="section-row"><h2>How your position has changed</h2></div>${chart(reports, includeHome ? "with_home" : "net_worth")}</section><section class="panel"><h2>This period, explained</h2><p class="muted subtle">${day(r.previous_date)} to ${day(r.date)} · ${r.days ?? 0} days</p>${breakdown(r)}<p class="subtle"><button class="history-button" data-report="${r.id}">See the full calculation</button></p></section></div><div class="grid-two"><section class="panel"><h2>Where your money is</h2><div class="breakdown">${Object.entries(
      r.totals,
    )
      .filter(([k, v]) => v)
      .map(
        ([k, v]) =>
          `<div><span>${esc(k)}</span><strong>${gbp(v)}</strong></div>`,
      )
      .join(
        "",
      )}</div></section><section class="panel"><h2>Useful totals</h2><div class="breakdown"><div><span>Accessible & withdrawal-dependent assets</span><strong>${gbp(r.accessible)}</strong></div><div><span>ISA & Lifetime ISA balances</span><strong>${gbp(r.isa_total)}</strong></div><div><span>Restricted pensions & LISA</span><strong>${gbp(r.restricted)}</strong></div><div><span>Mortgage principal saved this period</span><strong>${gbp(r.mortgage_principal)}</strong></div><div><span>Other savings</span><strong>${gbp(r.other_savings)}</strong></div></div><p class="muted subtle">Accessibility follows your account classifications. Some investments require notice or repayment before withdrawal.</p></section></div>${longerView()}`
  );
}
function detailed(r) {
  return (
    heading(
      "Period review",
      `${day(r.previous_date)} to ${day(r.date)}`,
      `<button data-edit="${r.id}">Edit figures</button><button data-reopen="${r.id}">Reopen as draft</button><a class="button" href="#history">All history</a>`,
    ) +
    `${badge(r)}${r.warnings.map((w) => `<div class="notice">${esc(w)}</div>`).join("")}<div class="cards">${metric("Net financial assets", r.net_worth, "Includes mortgage; excludes property value", true)}${metric("Inferred savings", r.savings)}${metric("Net investment return", r.net_return)}${metric(r.date >= "2026-12-01" ? "Inferred spending (cross-check)" : "Inferred spending", r.adjusted_spending)}</div><div class="grid-two"><section class="panel"><h2>Period breakdown</h2>${breakdown(r)}<p class="muted subtle">Savings is inferred from the balance movement after investment return, tax benefits and exceptional capital changes. This is an accounting breakdown, not an independent reconciliation check.</p></section><section class="panel"><h2>Income and spending</h2><div class="breakdown">${Object.entries(
      state.snapshots.find((s) => s.id === r.id)?.income || {},
    )
      .map(
        ([k, v]) =>
          `<div><span>${esc(k)}</span><strong>${v === "" || v === null ? "Unrecorded" : gbp(Number(v))}</strong></div>`,
      )
      .join(
        "",
      )}<div class="total"><span>Income total</span><strong>${gbp(r.income)}</strong></div><div><span>Excluded payments</span><strong>${gbp(r.excluded_payments)}</strong></div><div><span>Adjusted income</span><strong>${gbp(r.adjusted_income)}</strong></div><div><span>Less inferred savings</span><strong>${gbp(r.savings)}</strong></div><div class="total"><span>Inferred adjusted spending</span><strong>${gbp(r.adjusted_spending)}</strong></div>${r.date >= "2026-12-01" ? `<p class="muted subtle">Snapshot estimate for accounting cross-check only. <a href="#spending/${esc(r.date.slice(0,7))}">See actual calendar-month spending.</a></p>` : ""}</div></section></div><section class="panel"><h2>Investment returns</h2><p class="muted subtle">Mortgage interest is allocated by closing stocks and P2P balances. Percentage return is a simple comparison with the opening balance, useful as a sanity check rather than a money-weighted performance measure.</p><div class="table-wrap"><table><thead><tr><th>Type</th><th class="num">Balance</th><th class="num">Gross return</th><th class="num">Gross %</th><th class="num">Mortgage cost</th><th class="num">Net return</th></tr></thead><tbody>${Object.entries(
      r.groups,
    )
      .map(
        ([k, g]) =>
          `<tr><td>${k}</td><td class="num">${gbp(g.balance)}</td><td class="num">${r.previous_date ? gbp(g.gross) : "—"}</td><td class="num">${pct(g.return_pct)}</td><td class="num">${gbp(g.cost)}</td><td class="num">${r.previous_date ? signed(g.net) : "—"}</td></tr>`,
      )
      .join(
        "",
      )}</tbody></table></div>${r.unallocated_cost ? `<p>Unallocated mortgage cost: ${gbp(r.unallocated_cost)}</p>` : ""}</section><section class="panel"><h2>Account detail</h2>${r.legacy ? '<p class="muted">Historical contributions were recorded by category. Individual account returns are unavailable.</p>' : ""}<div class="table-wrap"><table><thead><tr><th>Account</th><th class="num">Previous</th><th class="num">Balance</th><th class="num">Change</th><th class="num">Gross %</th><th class="num">Net return</th></tr></thead><tbody>${r.accounts
      .filter((a) => a.balance !== null || a.previous)
      .sort((a, b) => compareBalances(a.balance, b.balance))
      .map(
        (a) =>
          `<tr><td>${esc(a.name)}<br><small>${esc(a.type)} · ${esc(a.wrapper)}</small></td><td class="num">${gbp(a.previous)}</td><td class="num">${a.balance === null ? "Unrecorded" : gbp(a.balance)}</td><td class="num">${gbp(a.change)}</td><td class="num">${pct(a.return_pct)}</td><td class="num">${a.net === null ? "—" : signed(a.net)}</td></tr>`,
      )
      .join(
        "",
      )}</tbody></table></div></section>${r.home_value !== null ? `<section class="panel"><h2>Home value</h2><p>${gbp(r.home_value)} as at ${day(r.home_value_date)}. Total net worth including home: <strong>${gbp(r.with_home)}</strong>.</p><p class="muted">${r.property_change === null ? "No comparable opening valuation." : `Valuation change this period: ${gbp(r.property_change)}. This is separate from savings.`}</p></section>` : ""}`
  );
}
function history() {
  return (
    heading(
      "Your financial history",
      "Every snapshot, with 30-day-normalised period figures for fair comparison.",
    ) +
    `<section class="panel"><div class="table-wrap"><table><thead><tr><th>Snapshot</th><th>Status</th><th class="num">Net financial assets</th><th class="num">Days</th><th class="num">Savings / 30d</th><th class="num">Net return / 30d</th><th class="num">Historical inferred spending / 30d</th></tr></thead><tbody>${[
      ...state.snapshots,
    ]
      .sort((a, b) => b.date.localeCompare(a.date))
      .map((s) => {
        const r = reports.find((r) => r.id === s.id);
        return `<tr><td><button class="history-button" ${r ? "data-report" : "data-edit"}="${s.id}">${day(s.date)}</button></td><td>${r ? badge(r) : '<span class="badge">Draft</span>'}</td><td class="num">${r ? gbp(r.net_worth) : "—"}</td><td class="num">${r?.days ?? "—"}</td><td class="num">${r ? gbp(r.savings_30d) : "—"}</td><td class="num">${r ? gbp(r.net_return_30d) : "—"}</td><td class="num">${s.date >= "2026-12-01" ? `<a href="#spending/${esc(s.date.slice(0,7))}">Calendar spending</a>` : r ? gbp(r.adjusted_spending_30d) : "—"}</td></tr>`;
      })
      .join("")}</tbody></table></div></section>`
  );
}
function input(label, attrs, value = "", help = "") {
  return `<label>${label}<input ${attrs} value="${esc(value)}">${help ? `<small>${help}</small>` : ""}</label>`;
}
function checkin() {
  const drafts = state.snapshots.filter((s) => s.status === "draft");
  return (
    heading(
      "A moment for your money.",
      "Record balances and activity since your previous snapshot.",
    ) +
    `<section class="panel"><h2>Start a check-in</h2><div class="actions">${input("Snapshot date", 'id="new-date" type="date"', today())}<button class="primary" id="new-snapshot">Start check-in</button></div><p class="muted subtle">Use negative balances for mortgages and credit-card debts. All activity covers the interval between snapshots. Today’s check-in uses the last synced mapped LifeStage balances, then fetches configured Trading 212 accounts. Confirm every imported balance. Historical balances stay manual.</p></section>${drafts.length ? `<section class="panel"><h2>Continue a draft</h2>${drafts.map((s) => `<p><button data-edit="${s.id}">${day(s.date)}</button></p>`).join("")}</section>` : ""}`
  );
}

function trading212Review(s) {
  if (!s.trading212) return "";
  const table = (head, rows) => rows.length ? '<div class="table-wrap"><table><thead><tr>' + head.map(h=>'<th>'+esc(h)+'</th>').join("")+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(v=>'<td>'+esc(v ?? "")+'</td>').join("")+'</tr>').join("")+'</tbody></table></div>' : '<p class="muted">No records returned for this period.</p>';
  return '<section class="panel"><h2>Trading 212 imported activity</h2><p class="muted subtle">Trades are not contributions or withdrawals. Check cash movements, especially transfers, and confirm each balance. A failed or incomplete history pull does not imply zero activity.</p>'+Object.entries(s.trading212).map(([kind,r])=>{
    const name=kind.toUpperCase() + (state.accounts.find(a=>a.id===r.account_id)?.name ? " · " + state.accounts.find(a=>a.id===r.account_id).name : "");
    if(r.error) return '<p class="negative">'+esc(name)+': '+esc(r.error)+'</p>';
    const trades=(r.trades||[]).map(t=>[t.fill?.filledAt,t.order?.side,t.order?.instrument?.ticker||t.order?.ticker,t.fill?.quantity,t.fill?.price,t.order?.currency||t.order?.instrument?.currency,t.fill?.walletImpact?.netValue,t.fill?.walletImpact?.currency]);
    const cash=(r.transactions||[]).map(t=>[t.dateTime,t.type,t.amount,t.currency]);
    const dividends=(r.dividends||[]).map(t=>[t.paidOn,t.instrument?.ticker||t.ticker,t.amount,t.currency]);
    return '<h3>'+esc(name)+'</h3><p class="muted subtle">Account total: '+esc(r.balance)+' GBP · '+esc(r.period_start)+' to '+esc(r.fetched_at)+'</p>'+(r.warnings||[]).map(w=>'<p class="negative">'+esc(w)+'</p>').join("")+
      '<details><summary>Executed buys and sells ('+trades.length+')</summary>'+table(["Time","Side","Ticker","Quantity","Price","Currency","Cash impact","Cash currency"],trades)+'</details>'+
      '<details><summary>Cash movements ('+cash.length+')</summary>'+table(["Time","Type","Amount","Currency"],cash)+'</details>'+
      '<details><summary>Dividends ('+dividends.length+')</summary>'+table(["Time","Ticker","Amount","Currency"],dividends)+'</details>';
  }).join("")+'</section>';
}

// Positive balances first, then liabilities, then zero and unrecorded.
function balanceOrder(value) {
  if (value === "" || value == null) return 3;
  const n = Number(value);
  return n > 0 ? 0 : n < 0 ? 1 : 2;
}
function compareBalances(a, b) {
  return balanceOrder(a) - balanceOrder(b) || Number(b || 0) - Number(a || 0);
}
function editForm(s) {
  const prev = reports.filter((r) => r.date < s.date).at(-1);
  const previous = state.snapshots.find((x) => x.id === prev?.id);
  return (
    heading(
      "Monthly check-in",
      prev
        ? `Activity since ${day(prev.date)}. Drafts save automatically.`
        : "Your opening snapshot establishes the baseline.",
    ) +
    `<form id="snapshot-form"><section class="panel"><div class="form-grid">${input("Snapshot date", `type="date" data-root="date" ${s.status === "final" || s.trading212 || s.lifestage_income || s.lifestage_mortgage ? "disabled" : ""}`, s.date)}<label>Record status<input disabled value="${s.status === "final" ? "Final snapshot · edits require Save changes" : "Draft · saved automatically"}"></label></div></section><section class="panel"><div class="section-row"><div><h2>1. Account balances</h2><p class="muted subtle">Enter a current figure or explicitly confirm an unchanged balance.</p></div></div>${state.accounts
      .filter((a) => a.id in s.balances || s.required_accounts.includes(a.id))
      .sort((a, b) => {
        const value = x => {
          const current = s.balances[x.id]?.amount;
          return current === "" || current == null ? previous?.balances[x.id]?.amount : current;
        };
        return compareBalances(value(a), value(b));
      })
      .map((a) => {
        const b = s.balances[a.id] || {};
        const before = previous?.balances[a.id]?.amount;
        return `<div class="account-entry"><div class="account-top"><div class="account-name">${esc(a.name)}<small>${esc(a.type)} · ${esc(a.wrapper)} ${!a.active ? "· inactive" : ""}</small></div><div class="previous"><small>Previous balance</small>${before === null || before === undefined || before === "" ? "Unrecorded" : gbp(Number(before))}</div><label>New balance<input type="number" step="0.01" data-account="${a.id}" data-field="amount" value="${esc(b.amount)}" aria-label="${esc(a.name)} balance"><small id="confirmed-${a.id}">${b.confirmed ? "✓ Confirmed" : "Needs confirmation"}</small></label><button type="button" class="small" data-unchanged="${a.id}" ${before === null || before === undefined || before === "" ? "disabled" : ""}>Unchanged</button></div>${b.source_note ? `<p class="muted subtle">${esc(b.source_note)} <button type="button" data-confirm-source="${a.id}">Confirm imported balance</button></p>` : ""}${["Stocks", "P2P", "Crypto"].includes(a.type) ? `<div class="form-grid investment-flows">${[["contribution","Own-money contributions"],["withdrawal","Withdrawals"]].map(([f,l]) => input(l,`type="number" step="0.01" min="0" data-account="${a.id}" data-field="${f}"`,b[f])).join("")}</div>` : ""}<details class="flows"><summary>Relief, interest and adjustments</summary><div class="form-grid">${[]
          .concat(
            a.wrapper === "SIPP" || a.wrapper === "Lifetime ISA"
              ? [
                  [
                    "relief",
                    a.wrapper === "SIPP"
                      ? "Relief added to SIPP"
                      : "LISA bonus received",
                  ],
                ]
              : [],
          )
          .concat(a.type === "Cash" ? [["interest", "Interest credited"]] : [])
          .concat([["capital", "Other capital adjustment (+/−)"]])
          .map(([f, l]) =>
            input(
              l,
              `type="number" step="0.01" ${f === "capital" ? "" : 'min="0"'} data-account="${a.id}" data-field="${f}"`,
              b[f],
            ),
          )
          .join(
            "",
          )}</div><p class="muted subtle">Contributions exclude relief and bonuses. Transfers between investment accounts need a withdrawal on one and a contribution on the other. Capital adjustments identify exceptional changes, such as a write-off or new mortgage borrowing.</p></details></div>`;
      })
      .join(
        "",
      )}</section>${trading212Review(s)}<section class="panel"><h2>2. Income received</h2>${s.lifestage_income ? `<p class="muted subtle">LifeStage suggestions · ${esc(s.lifestage_income.period_start)} to ${esc(s.lifestage_income.period_end)} · ${esc(s.lifestage_income.last_sync || "Not synced")}</p>${Object.entries(s.lifestage_income.counts || {}).map(([name,count])=>`<p class="muted subtle">${esc(name)}: ${esc(count)} imported receipt(s)</p>`).join("")}${(s.lifestage_income.warnings || []).map(w=>`<p class="notice">${esc(w)}</p>`).join("")}` : ""}<p class="muted subtle">Net income received during this period, excluding pension tax refunds or an identified pension benefit in your tax code.</p><div class="form-grid">${[...new Set([...state.income_sources, ...Object.keys(s.income)])].map((k) => input(esc(k), `type="number" step="0.01" data-income="${esc(k)}"`, s.income[k])).join("")}</div></section><section class="panel"><h2>3. Adjustments</h2><div class="form-grid">${input("Mortgage interest cost", 'type="number" min="0" step="0.01" data-root="mortgage_interest"', s.mortgage_interest, "Enter a positive cost. Allocated across stocks and P2P, excluded from spending.")}${input("Additional pension tax benefit received", 'type="number" min="0" step="0.01" data-root="pension_refund"', s.pension_refund, "HMRC refund or identified tax-code benefit. Exclude this amount from ordinary income above.")}${input("Excluded payments", 'type="number" min="0" step="0.01" data-root="excluded_payments"', s.excluded_payments, "Reduces income and spending equally, for example a separate NHS pension payment.")}${input("Other overall capital change (+/−)", 'type="number" step="0.01" data-root="capital_change"', s.capital_change, "Gifts or adjustments not already entered against an account. Do not enter ordinary transfers.")}</div>${s.lifestage_mortgage ? `<p class="muted subtle">LifeStage mortgage repayments: ${s.lifestage_mortgage.payments != null ? gbp(Number(s.lifestage_mortgage.payments)) + " (" + s.lifestage_mortgage.count + " payments)" : "Not available"} · ${esc(s.lifestage_mortgage.period_start)} to ${esc(s.lifestage_mortgage.period_end)}. Review payments and balance dates; edit interest to override.</p>${(s.lifestage_mortgage.warnings || []).map(w=>`<p class="notice">${esc(w)}</p>`).join("")}` : ""}<details class="flows"><summary>Help calculate mortgage interest</summary><p class="subtle">For a straightforward repayment period with no new borrowing or fees: payments minus reduction in mortgage debt.</p><div class="actions">${input("Total mortgage payments", 'type="number" min="0" step="0.01" id="mortgage-payments"', s.lifestage_mortgage?.payments ?? "")}<button type="button" id="calculate-interest">Calculate</button></div></details><p class="notice">Record SIPP top-ups against the SIPP account above, once they first enter its tracked balance. If the displayed balance already includes pending relief, do not record it again on settlement. Expected relief outside your balance is not included.</p></section>${s.legacy ? `<section class="panel"><h2>Imported category contributions</h2><p class="muted">These historical figures take precedence over account-level contributions for this period. Correct them here if needed.</p><div class="form-grid">${["Stocks", "P2P", "Crypto"].map((g) => input(g + " net contribution", `type="number" step="0.01" data-legacy="${g}"`, s.legacy.group_contributions[g])).join("")}${input("Cash interest", 'type="number" step="0.01" min="0" data-legacy-cash="1"', s.legacy.cash_interest)}</div><p class="subtle muted">Original transfer adjustment retained for reference: ${gbp(Number(s.legacy.transfer_adjustment || 0))}. It is not automatically classified as income or growth.</p></section>` : ""}<section class="panel"><h2>Notes and review</h2><label>Period notes<textarea data-root="notes">${esc(s.notes)}</textarea></label><label class="checkline"><input type="checkbox" data-root="activity_complete" ${s.activity_complete ? "checked" : ""}>I have included all income, contributions, withdrawals, interest, relief and adjustments. Blank activity fields mean zero.</label><div id="preview"></div></section><div class="sticky-actions"><button type="button" id="preview-button">Review period</button>${s.status === "draft" ? '<button type="button" id="save-draft">Save draft</button>' : ""}<button type="button" class="primary" id="finalize">${s.status === "final" ? "Save changes" : "Finalise snapshot"}</button>${s.status === "draft" ? '<button type="button" id="delete-draft">Discard draft</button>' : ""}<span class="muted subtle" id="form-status"></span></div></form>`
  );
}
function accounts() {
  const latestBalances = reports.at(-1)?.accounts || [];
  const balanceById = new Map(latestBalances.map(a => [a.id, a.balance]));
  return (
    heading(
      "Your accounts",
      "Keep closed accounts for history. Switch them off for future check-ins.",
      `<button id="add-account" class="primary">Add account</button>`,
    ) +
    `<section class="panel"><div class="table-wrap"><table class="account-list"><thead><tr><th>Account</th><th>Holder</th><th>Type</th><th>Wrapper</th><th>Active</th><th></th></tr></thead><tbody>${[...state.accounts].sort((a,b) => compareBalances(balanceById.get(a.id),balanceById.get(b.id))).map((a) => `<tr><td>${esc(a.name)}</td><td>${esc(a.holder)}</td><td>${esc(a.type)}</td><td>${esc(a.wrapper)}</td><td>${a.active ? "Yes" : "No"}</td><td><button class="small" data-account-edit="${a.id}">Edit</button></td></tr>`).join("")}</tbody></table></div></section><div id="account-editor"></div>`
  );
}
function incomeCategoryPanel(catalogue) {
  const rules=state.income_category_rules || {};
  const items=catalogue.items || [];
  const byId=new Map(items.map(c=>[c.id,c]));
  const eligible=items.filter(c=>c.mappable);
  const groups=new Map();
  for(const c of eligible) {
    const group=c.unresolved ? (c.receipt_count ? "Unresolved categories with receipts" : "Other unresolved categories") : c.group || "Other categories";
    if(!groups.has(group)) groups.set(group,[]);
    groups.get(group).push(c);
  }
  const ordered=[...groups.entries()].sort(([a],[b])=>(a==="Income"?-1:b==="Income"?1:a.localeCompare(b)));
  const optionsFor=(name, override)=>{
    const rule=override || rules[name];
    const ids=rule?.category_ids || [];
    const single=ids.length===1 && !rule.description && eligible.some(c=>c.id===ids[0]);
    const keep=ids.length && !single;
    return `<option value="" ${!ids.length?"selected":""}>Manual entry / not mapped</option>${keep?`<option value="__keep_existing__" selected>Keep existing mapping (${esc(ids.map(id=>byId.get(id)?.name || id).join(", "))})</option>`:""}${ordered.map(([group,categories])=>`<optgroup label="${esc(group)}">${categories.map(c=>{
      const sample=c.unresolved && c.receipt_examples?.length ? " — "+c.receipt_examples.join(" / ") : "";
      const label=c.name+sample+(c.receipt_count ? " ("+c.receipt_count+" receipts)" : "");
      return `<option value="${esc(c.id)}" ${single && ids[0]===c.id?"selected":""}>${esc(label)}</option>`;
    }).join("")}</optgroup>`).join("")}`;
  };
  return `<section class="panel"><h2>Income sources</h2>
  <p class="muted subtle">Choose a LifeStage category for each income source to automatically total its posted GBP receipts at the next check-in. Leave unmapped sources for manual entry. Removing a source preserves recorded history.</p>
  ${catalogue.last_sync ? `<p class="muted subtle">Categories last checked: ${esc(new Date(catalogue.last_sync).toLocaleString("en-GB"))}</p>` : '<p class="notice">Sync LifeStage to retrieve its categories.</p>'}
  ${Object.values(catalogue.errors || {}).map(w=>`<p class="notice">${esc(w)} Previously retrieved labels are retained.</p>`).join("")}
  ${catalogue.unresolved_count ? `<p class="notice">Some LifeStage categories use numeric IDs without verified names. Their recent receipt descriptions are shown where available. Only select a category if you recognise it; unlinked standard catalogue entries are excluded.</p>` : ""}
  <div class="table-wrap"><table><thead><tr><th>Income source</th><th>LifeStage category</th><th></th></tr></thead><tbody>
  ${state.income_sources.map(name=>`<tr><td>${esc(name)}</td><td><select data-income-source="${esc(name)}" aria-label="LifeStage category for ${esc(name)}">${optionsFor(name)}</select></td><td><button class="small" data-remove-source="${esc(name)}" aria-label="Remove ${esc(name)} income source">Remove</button></td></tr>`).join("") || '<tr><td colspan="3">No income sources configured.</td></tr>'}</tbody></table></div>
  <label>Mortgage repayments<select id="mortgage-payment-category">${optionsFor("", {category_ids:state.mortgage_payment_category ? [state.mortgage_payment_category] : [],description:""})}</select><small>Choose the category used for outgoing mortgage repayments, not mortgage interest alone.</small></label>
  <p><button id="save-income-rules">Save LifeStage mappings</button> <a href="#moneyhub">Sync LifeStage</a></p>
  <div class="actions">${input("New source", 'id="source-name"')}<button id="add-source">Add source</button></div></section>`;
}
function settings(catalogue={}) {
  return (
    heading(
      "Backups & settings",
      "Your data stays here. Export a complete copy whenever you need it.",
    ) +
    `<section class="panel"><h2>Import or restore</h2><p>Select a Money Locations JSON file. Importing replaces the current dataset and saves a recovery copy first.</p><input type="file" id="import-file" accept=".json,application/json"><div class="actions">${state.snapshots.length || hasImportedData ? input("Type RESTORE to replace current data", 'id="restore-confirm"') : ""}<button id="import" class="primary">${state.snapshots.length || hasImportedData ? "Restore file" : "Import history"}</button></div></section><section class="panel"><h2>Export your data</h2><div class="actions"><a class="button primary" href="api/export" download>Complete backup (JSON)</a><a class="button" href="api/csv" download>Balance history (CSV)</a><button id="show-backups">Recovery copies</button></div><p class="muted subtle">The JSON export includes all accounts, balances, activity, draft snapshots, notes, valuations, and imported LifeStage records and mappings. Login sessions are excluded. CSV is a balance-and-flow table for spreadsheets. Data survives reinstalls in /share/money_locations. Include the share folder in Home Assistant backups.</p><div id="backups"></div></section><section class="panel"><h2>Home valuations</h2><p class="muted">Enter your share of the property value. The latest valuation on or before each snapshot is used.</p><div class="form-grid">${input("Valuation date", 'id="valuation-date" type="date"', today())}${input("Value of your share (£)", 'id="valuation-value" type="number" min="0" step="0.01"')}${input("Notes", 'id="valuation-notes"')}</div><p><button id="add-valuation">Save valuation</button></p>${state.valuations
      .sort((a, b) => b.date.localeCompare(a.date))
      .map(
        (v) =>
          `<p>${day(v.date)} · <strong>${gbp(Number(v.value))}</strong> · ${esc(v.notes)}</p>`,
      )
      .join(
        "",
      )}</section>${incomeCategoryPanel(catalogue)}<section class="panel explanation"><h2>How the figures work</h2><p>Investment growth is the change in account balance after removing contributions, adding back withdrawals, and removing relief and capital adjustments. Cash interest is entered explicitly.</p><p>Mortgage interest reduces investment returns in proportion to closing stocks and P2P balances. Net financial assets include the mortgage as a negative balance while excluding the property value unless you explicitly include home. Savings are inferred from the change in net financial assets less net investment return, tax benefits and exceptional capital changes. Mortgage principal repayment is part of savings.</p><p>Inferred spending is ordinary income less inferred savings. Excluded payments reduce both displayed income and spending equally. Home revaluation is shown separately.</p><p>Historical blanks remain unrecorded. They contribute zero to legacy totals, matching the source spreadsheet. Older returns are estimates where contribution, interest or relief records are incomplete.</p>${state.source_notes.map((n) => `<p class="muted subtle">${esc(n)}</p>`).join("")}</section>`
  );
}
async function saveEdit(finalize = false) {
  clearTimeout(timer);
  const payload = clone(editing);
  if (!payload) return;
  payload.status = finalize ? "final" : payload.status;
  const task = async () => {
    const id = await action("snapshot", { snapshot: payload });
    state.snapshots = state.snapshots.map((s) =>
      s.id === id ? clone(payload) : s,
    );
    if (JSON.stringify(editing) === JSON.stringify(payload) || finalize)
      dirty = false;
    $("#save-status").textContent = finalize ? "Snapshot finalised" : "Saved";
    return id;
  };
  saveChain = saveChain.then(task);
  try {
    return await saveChain;
  } catch (e) {
    $("#save-status").textContent = "Not saved";
    error(e);
    saveChain = Promise.resolve();
    throw e;
  }
}
async function preview() {
  const r = await api("preview", { snapshot: editing });
  $("#preview").innerHTML =
    `<h3>Period breakdown</h3>${breakdown(r)}<p>Inferred spending: <strong>${gbp(r.adjusted_spending)}</strong></p>${r.warnings.length ? `<div class="notice"><strong>Worth checking</strong><ul>${r.warnings.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}${r.issues.length ? `<div class="notice"><strong>Before finalising</strong><ul>${r.issues.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : '<p class="notice good">All required balances are confirmed and activity is marked complete.</p>'}`;
  return r;
}
function markDirty() {
  dirty = true;
  $("#save-status").textContent =
    editing.status === "draft" ? "Unsaved changes…" : "Unsaved changes";
  clearTimeout(timer);
  if (editing.status === "draft")
    timer = setTimeout(() => saveEdit().catch(() => {}), 900);
}
function updateMortgageSuggestion() {
  const d=editing.lifestage_mortgage;
  if (editing.status !== "draft" || !d?.auto || d.payments == null) return;
  const prior=state.snapshots.filter(s=>s.status==="final" && s.date<editing.date).sort((a,b)=>a.date.localeCompare(b.date)).at(-1);
  if (!prior) return;
  const ids=state.accounts.filter(a=>a.type==="Mortgage" && (a.id in editing.balances || a.id in prior.balances)).map(a=>a.id);
  let principal=0, valid=ids.length>0;
  for(const id of ids) {
    const before=prior.balances[id]?.amount, after=editing.balances[id]?.amount;
    if(before==null || before==="" || after==null || after==="" || Number(before)>0 || Number(after)>0) { valid=false; break; }
    principal+=Math.round(Number(after)*100)-Math.round(Number(before)*100);
  }
  const interest=Math.round(Number(d.payments)*100)-principal;
  editing.mortgage_interest=valid && principal>=0 && interest>=0 ? (interest/100).toFixed(2) : "";
  $('[data-root="mortgage_interest"]').value=editing.mortgage_interest;
}
function bindForm() {
  const form = $("#snapshot-form");
  if (!form) return;
  form.addEventListener("submit", (e) => e.preventDefault());
  form.addEventListener("input", (e) => {
    const el = e.target;
    if (el.dataset.account) {
      const b = (editing.balances[el.dataset.account] ??= {});
      b[el.dataset.field] = el.value;
      if (el.dataset.field === "amount") {
        b.confirmed = el.value !== "";
        if(state.accounts.some(a=>a.id===el.dataset.account && a.type==="Mortgage")) updateMortgageSuggestion();
        $("#confirmed-" + el.dataset.account).textContent = b.confirmed
          ? "✓ Confirmed"
          : "Needs confirmation";
      }
    } else if (el.dataset.root) {
      editing[el.dataset.root] = el.type === "checkbox" ? el.checked : el.value;
      if(el.dataset.root==="mortgage_interest" && editing.lifestage_mortgage) editing.lifestage_mortgage.auto=false;
    } else if (el.dataset.income) {
      editing.income[el.dataset.income] = el.value;
    } else if (el.dataset.legacy) {
      editing.legacy.group_contributions[el.dataset.legacy] = el.value;
    } else if (el.dataset.legacyCash) {
      editing.legacy.cash_interest = el.value;
    } else return;
    colourInputs();
    markDirty();
  });
}
async function route() {
  try {
    if (editing && dirty) {
      if (editing.status === "draft") await saveEdit();
      else if (
        !confirm("Leave this final snapshot without saving your edits?")
      ) {
        return;
      }
    }
    clearTimeout(timer);
    await saveChain;
    editing = null;
    dirty = false;
    clearError();
    await load();
    const parts = location.hash.slice(1).split("/");
    const page = parts[0] || "overview";
    document
      .querySelectorAll("nav a")
      .forEach((a) => a.classList.toggle("active", a.hash === "#" + page));
    let html;
    if (page === "documents") {
      html = documentsPage(await api("documents/status"));
    } else if (page === "annual") {
      html = annualPage(await api("annual"));
    } else if (page === "spending") {
      html = spendingPage(await api("moneyhub/spending" + (parts[1] ? "?" + new URLSearchParams({month:parts[1]}) : "")));
    } else if (page === "moneyhub") {
      html = await moneyhubPage();
    } else if (page === "edit") {
      editing = clone(state.snapshots.find((s) => s.id === parts[1]));
      if (!editing) throw Error("Snapshot not found.");
      html = editForm(editing);
    } else if (page === "report") {
      const r = reports.find((r) => r.id === parts[1]);
      html = r ? detailed(r) : history();
    } else if (page === "settings") {
      html = settings(await api("moneyhub/categories"));
    } else {
      if (page === "overview" && today() >= "2026-12-01") {
        try {spendingSummary=await api("moneyhub/spending");} catch (_) {spendingSummary=null;}
      }
      html = ({ overview, checkin, history, accounts }[page] || overview)();
    }
    $("#view").innerHTML = html;
    colourInputs();
    bindForm();
    if (page === "documents") bindDocuments();
    if (page === "moneyhub") bindMoneyhub();
  } catch (e) {
    error(e);
  }
}
function accountEditor(id) {
  const a = state.accounts.find((a) => a.id === id) || {
    name: "",
    type: "Cash",
    wrapper: "None",
    access: "Accessible",
    holder: "Me",
    active: true,
    notes: "",
  };
  const select = (label, key, options) =>
    `<label>${label}<select id="a-${key}">${options.map((v) => `<option ${v === a[key] ? "selected" : ""}>${v}</option>`).join("")}</select></label>`;
  $("#account-editor").innerHTML =
    `<section class="panel"><h2>${id ? "Edit" : "Add"} account</h2><div class="form-grid">${input("Account name", 'id="a-name"', a.name)}${input("Account holder", 'id="a-holder"', a.holder)}${select("Asset type", "type", ["Stocks", "P2P", "Cash", "Crypto", "Mortgage", "Credit card", "Tax liability", "Receivable"])}${select("Wrapper", "wrapper", ["None", "ISA", "SIPP", "Lifetime ISA"])}${select("Access", "access", ["Accessible", "Withdrawal dependent", "Restricted", "Repayment dependent", "Liability"])}<label>Active<input type="checkbox" id="a-active" ${a.active ? "checked" : ""}></label></div>${input("Notes", 'id="a-notes"', a.notes)}<p><button id="save-account" data-id="${id || ""}" class="primary">Save account</button></p><p class="muted subtle">Type, wrapper and access are locked once an account has history, to preserve past calculations. Newly activated accounts appear in newly created check-ins.</p></section>`;
  $("#account-editor").scrollIntoView({ behavior: "smooth" });
}
document.addEventListener("change", (e) => {
  if (e.target.id === "home-toggle") {
    includeHome = e.target.checked;
    $("#view").innerHTML = overview();
  }
});
document.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  try {
    clearError();
    if (b.dataset.removeSource !== undefined) {
      await action("remove_income_source", { name: b.dataset.removeSource });
      await route();
      return;
    }
    if (b.dataset.report) {
      location.hash = "report/" + b.dataset.report;
      return;
    }
    if (b.dataset.edit) {
      location.hash = "edit/" + b.dataset.edit;
      return;
    }
    if (b.dataset.reopen) {
      if (confirm("Reopen this snapshot and any later final snapshots as drafts? Their balances and activity will be preserved, but affected periods must be reviewed and finalised again.")) {
        await action("reopen_snapshot", { id: b.dataset.reopen });
        location.hash = "edit/" + b.dataset.reopen;
      }
      return;
    }
    if (b.dataset.accountEdit) {
      accountEditor(b.dataset.accountEdit);
      return;
    }
    if (b.dataset.confirmSource) {
      const aid=b.dataset.confirmSource;
      editing.balances[aid].confirmed=true;
      $("#confirmed-"+aid).textContent="✓ Confirmed";
      colourInputs();
      markDirty();
      return;
    }
    if (b.dataset.unchanged) {
      const aid = b.dataset.unchanged;
      const prev = state.snapshots
        .filter((s) => s.status === "final" && s.date < editing.date)
        .sort((a, b) => a.date.localeCompare(b.date))
        .at(-1);
      const value = prev?.balances[aid]?.amount;
      if (value === undefined || value === null || value === "")
        throw Error("No previous balance available.");
      editing.balances[aid].amount = value;
      editing.balances[aid].confirmed = true;
      document.querySelector(
        `[data-account="${aid}"][data-field="amount"]`,
      ).value = value;
      $("#confirmed-" + aid).textContent = "✓ Confirmed unchanged";
      colourInputs();
      markDirty();
      return;
    }
    b.disabled = true;
    switch (b.id) {
      case "new-snapshot": {
        const id = await action("new", { date: $("#new-date").value });
        location.hash = "edit/" + id;
        break;
      }
      case "preview-button":
        await preview();
        break;
      case "save-draft":
        editing.status = "draft";
        await saveEdit();
        break;
      case "finalize": {
        await saveChain;
        const r = await preview();
        if (r.issues.length)
          throw Error("Complete the items in the review before finalising.");
        const id = await saveEdit(true);
        editing = null;
        location.hash = "report/" + id;
        break;
      }
      case "delete-draft":
        if (confirm("Discard this draft?")) {
          clearTimeout(timer);
          await saveChain;
          await action("delete_draft", { id: editing.id });
          dirty = false;
          editing = null;
          location.hash = "history";
        }
        break;
      case "calculate-interest": {
        const prior = state.snapshots
          .filter((s) => s.status === "final" && s.date < editing.date)
          .sort((a, b) => a.date.localeCompare(b.date))
          .at(-1);
        if (!prior) throw Error("An opening snapshot is needed first.");
        const ids = state.accounts
          .filter((a) => a.type === "Mortgage")
          .map((a) => a.id);
        if (
          !ids.length ||
          ids.some(
            (id) =>
              editing.balances[id]?.amount === "" ||
              editing.balances[id]?.amount == null ||
              prior.balances[id]?.amount === "" ||
              prior.balances[id]?.amount == null,
          )
        )
          throw Error("Enter opening and closing mortgage balances first.");
        const payments = $("#mortgage-payments").value;
        if (payments === "") throw Error("Enter mortgage payments.");
        const principal = ids.reduce(
          (sum, id) =>
            sum +
            Number(editing.balances[id].amount) -
            Number(prior.balances[id].amount),
          0,
        );
        const interest = Number(payments) - principal;
        if (interest < 0)
          throw Error(
            "Calculated interest is negative. Check payments, balances, borrowing and fees.",
          );
        if(editing.lifestage_mortgage) editing.lifestage_mortgage.auto=false;
        editing.mortgage_interest = interest.toFixed(2);
        $('[data-root="mortgage_interest"]').value = editing.mortgage_interest;
        colourInputs();
        markDirty();
        break;
      }
      case "add-account":
        accountEditor();
        break;
      case "save-account": {
        const a = {
          id: b.dataset.id,
          name: $("#a-name").value,
          holder: $("#a-holder").value,
          type: $("#a-type").value,
          wrapper: $("#a-wrapper").value,
          access: $("#a-access").value,
          active: $("#a-active").checked,
          notes: $("#a-notes").value,
        };
        await action("account", { account: a });
        await route();
        break;
      }
      case "save-income-rules": {
        const rules = Object.create(null);
        const assigned = new Set();
        for (const field of document.querySelectorAll("[data-income-source]")) {
          if (!field.value) continue;
          const name=field.dataset.incomeSource;
          const rule=field.value==="__keep_existing__" ? state.income_category_rules[name] : {category_ids:[field.value],description:""};
          for(const id of rule.category_ids) {
            if(assigned.has(id)) throw Error("A LifeStage category can only be assigned to one income source.");
            assigned.add(id);
          }
          rules[name]=rule;
        }
        const choice=$("#mortgage-payment-category").value;
        const mortgage_payment_category=choice==="__keep_existing__" ? state.mortgage_payment_category : choice;
        if(assigned.has(mortgage_payment_category)) throw Error("Mortgage repayments cannot also be mapped as income.");
        await action("income_category_rules", { rules, mortgage_payment_category });
        await route();
        break;
      }
      case "add-source":
        await action("income_source", { name: $("#source-name").value });
        await route();
        break;
      case "add-valuation":
        await action("valuation", {
          date: $("#valuation-date").value,
          value: $("#valuation-value").value,
          notes: $("#valuation-notes").value,
        });
        await route();
        break;
      case "import": {
        const file = $("#import-file").files[0];
        if (!file) throw Error("Select a JSON export first.");
        const data = JSON.parse(await file.text());
        await action("import", {
          state: data,
          confirm: $("#restore-confirm")?.value,
        });
        location.hash = "overview";
        break;
      }
      case "show-backups": {
        const backups = await api("backups");
        $("#backups").innerHTML = backups.length
          ? `<p class="muted">Download a recovery copy, then use Restore file above.</p>${backups.map((v) => `<p><a href="api/backup?id=${v.id}" download>${esc(new Date(v.created).toLocaleString("en-GB"))}</a> · before ${esc(v.reason)}</p>`).join("")}`
          : "<p>No recovery copies yet.</p>";
        break;
      }
    }
  } catch (err) {
    error(err);
  } finally {
    b.disabled = false;
  }
});
window.addEventListener("hashchange", () => { if (state && $("#login").hidden) route(); });
window.addEventListener("beforeunload", (e) => {
  if (dirty) {
    e.preventDefault();
    e.returnValue = "";
  }
});
function showLogin(configured = true) {
  document.querySelector('.shell').hidden = true;
  $('#login').hidden = false;
  const cloudflare = configured === "cloudflare";
  $('#login-form').hidden = !configured || cloudflare;
  $('#cloudflare-login').hidden = !cloudflare;
  $('#login-note').textContent = cloudflare
    ? 'Sign in with your approved Google account through Cloudflare Access.'
    : configured ? 'Log in to your financial picture.'
    : 'Set web_password or Cloudflare Access in the Home Assistant add-on configuration, then restart the add-on.';
  clearTimeout(timer);
  $('#view').replaceChildren();
}
async function start() {
  try {
    const auth = await api('auth/status');
    authProvider = auth.provider || "password";
    if (!auth.authenticated) return showLogin(auth.configured);
    $('#login').hidden = true;
    $('#logout').hidden = authProvider === "ingress";
    $('#logout').textContent = authProvider === "cloudflare" ? "Sign out" : "Log out";
    document.querySelector('.shell').hidden = false;
    await route();
  } catch (e) { error(e); }
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = e.target.querySelector('button');
  button.disabled = true;
  $('#login-error').textContent = '';
  try {
    await api('auth/login', {password: $('#password').value});
    $('#password').value = '';
    await start();
  } catch (e) { $('#login-error').textContent = e.message; }
  finally { button.disabled = false; }
});
$('#logout').addEventListener('click', async () => {
  try {
    if (editing && dirty && editing.status === "draft") await saveEdit();
    await saveChain;
    if (dirty) { error(Error('Save your changes before logging out.')); return; }
    if (authProvider === "cloudflare") {
      window.location.assign("/cdn-cgi/access/logout");
      return;
    }
    await api('auth/logout', {});
    showLogin();
  } catch (e) { error(e); }
});
start();
