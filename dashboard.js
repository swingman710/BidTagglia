// Wait for the gate (access.js): signed in AND on the invite list. It never
// resolves for anyone else — they're being signed out and sent back to the
// login page — so nothing below this line runs for them.
(async () => {
  const { account } = await BBAccess.ready;

  // Personalize the brand-header user chip.
  const name = account.name || account.username || "user";
  document.getElementById("user-name").textContent = name;
  document.getElementById("user-avatar").textContent = name.charAt(0).toUpperCase();
})();

document.getElementById("logout").addEventListener("click", () => {
  BBAuth.signOut();
});

// ---------- Settings menu ----------
// The theme itself is applied by an inline script in <head>, before anything
// is painted; this only handles switching it and remembering the choice.

const THEME_KEY = "battag_theme";

function setTheme(dark) {
  document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
  try {
    localStorage.setItem(THEME_KEY, dark ? "dark" : "light");
  } catch (e) {
    console.error("Could not save the theme:", e);
  }
  // Chart.js bakes its colors in at construction, so the charts have to be
  // rebuilt against the new palette rather than just restyled.
  renderCharts(loadOpps());
  refreshActiveView();
}

{
  const btn = document.getElementById("settings-toggle");
  const menu = document.getElementById("settings-menu");
  const toggle = document.getElementById("dark-toggle");

  if (btn && menu && toggle) {
    toggle.checked =
      document.documentElement.getAttribute("data-theme") === "dark";
    toggle.addEventListener("change", () => setTheme(toggle.checked));

    const close = () => {
      menu.hidden = true;
      btn.setAttribute("aria-expanded", "false");
    };
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      menu.hidden = !menu.hidden;
      btn.setAttribute("aria-expanded", String(!menu.hidden));
    });
    menu.addEventListener("click", (e) => e.stopPropagation());
    document.addEventListener("click", close);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !menu.hidden) close();
    });
  }
}

// ---------- Toasts ----------
// A short message in the corner instead of toastError(), which freezes the page
// behind an OS dialog until it's dismissed. Errors stay until dismissed
// because they usually need reading; confirmations clear themselves.
//
// Deletes offer an undo on the toast instead. The two that stay behind a
// confirm() are the ones undo can't honestly cover: deleting an opportunity
// takes its quotes and team with it, and removing a user revokes access.

function toast(message, { type = "info", timeout } = {}) {
  let host = document.getElementById("toasts");
  if (!host) {
    host = document.createElement("div");
    host.id = "toasts";
    host.className = "toasts";
    host.setAttribute("role", "status");
    host.setAttribute("aria-live", "polite");
    document.body.appendChild(host);
  }

  const el = document.createElement("div");
  el.className = `toast ${type}`;

  const text = document.createElement("span");
  text.className = "toast-text";
  text.textContent = message;

  const close = document.createElement("button");
  close.type = "button";
  close.className = "toast-x";
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "✕";

  el.append(text, close);
  host.appendChild(el);

  let timer = null;
  const dismiss = () => {
    clearTimeout(timer);
    el.classList.add("is-going");
    // Let the fade finish before removing, but don't rely on the event —
    // a backgrounded tab may never fire it.
    setTimeout(() => el.remove(), 200);
  };
  close.addEventListener("click", dismiss);

  const ms = timeout ?? (type === "error" ? 0 : 3200);
  if (ms) timer = setTimeout(dismiss, ms);
  return dismiss;
}

const toastError = (msg) => toast(msg, { type: "error" });
const toastOk = (msg) => toast(msg, { type: "ok" });

// A toast carrying an action, used for undo after a delete. The window is
// short and the row is already gone from the database — undo re-inserts it,
// which is why the caller has to hand over the whole row, not just its id.
function toastUndo(message, onUndo, { timeout = 7000 } = {}) {
  const dismiss = toast(message, { type: "ok", timeout });

  // Read the container only after toast() has run — it creates the container
  // on first use, so looking it up beforehand finds nothing.
  const host = document.getElementById("toasts");
  const el = host && host.lastElementChild;
  if (!el || !el.classList.contains("toast")) return dismiss;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "toast-action";
  btn.textContent = "Undo";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    dismiss();
    try {
      await onUndo();
    } catch (e) {
      toastError("Could not undo: " + (e.message || e));
    }
  });
  el.insertBefore(btn, el.querySelector(".toast-x"));
  return dismiss;
}

// ---------- Opportunity storage (Supabase) ----------
// Each bid is one row: { id, created_at, data: <bid object> }. We keep an
// in-memory cache so render()/distinctPrev() can stay synchronous; the cache
// is refreshed from Supabase on load and after every write.

let oppsCache = [];
let estimatorChart = null;

// Every pricing quote, loaded alongside the bids.
let quotesCache = [];

// opportunity id (as text) -> price of its most recent proposal quote. Drives
// the Project Value column; see oppValue().
const proposalPrices = new Map();

// opportunity id (as text) -> company key of the proposal marked Won, when one
// has been. Several companies get priced on one bid and only one of them wins
// it, so the winner is recorded on the quote rather than only on the bid.
// Nothing here for the imported history, which predates the idea — see
// outcomeForCompany().
const quoteWinners = new Map();

// ---------- Company names ----------
// Companies are typed by hand in the quote form, so "Turner", "turner " and
// "Turner  " are the same company. Everything that lists or groups companies
// goes through here so a name appears exactly once, spelled the way we first
// saw it.

const companyDisplay = new Map(); // canonical key -> display name

function companyKey(name) {
  return String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function rememberCompany(name) {
  const key = companyKey(name);
  if (!key) return null;
  if (!companyDisplay.has(key)) companyDisplay.set(key, String(name).trim());
  return companyDisplay.get(key);
}

// The agreed spelling for a name we've seen before (else the name, tidied up).
function canonicalCompany(name) {
  const key = companyKey(name);
  if (!key) return null;
  return companyDisplay.get(key) || String(name).trim();
}

function knownCompanies() {
  return [...companyDisplay.values()].sort((a, b) => a.localeCompare(b));
}

function loadOpps() {
  return oppsCache;
}

// Maps form (camelCase) field keys <-> Supabase (snake_case) columns.
const COLUMN_MAP = {
  name: "name",
  bidDueDate: "bid_due_date",
  bidDueTime: "bid_due_time",
  division: "division",
  internalBidNumber: "internal_bid_number",
  projectManager: "project_manager",
  status: "status",
  leadEstimator: "lead_estimator",
  ownerCustomer: "owner_customer",
  cm: "cm",
  architect: "architect",
  engineer: "engineer",
  localUnions: "local_unions",
  marketSegment: "market_segment",
  industry: "industry",
  bidType: "bid_type",
  deliveryMethod: "delivery_method",
  flags: "flags",
  description: "description",
  projectAddress: "project_address",
  city: "city",
  zipCode: "zip_code",
  state: "state",
  budgetedProjectValue: "budgeted_project_value",
  budgetedCost: "budgeted_cost",
  finalPrice: "final_price",
  budgetedLaborHours: "budgeted_labor_hours",
  budgetedSquareFootage: "budgeted_square_footage",
  estStartDate: "est_start_date",
  estEndDate: "est_end_date",
  docsReceivedDate: "docs_received_date",
};

// Date/time columns can't accept "" — send null instead.
const DATE_FIELDS = new Set([
  "bidDueDate", "bidDueTime", "estStartDate", "estEndDate", "docsReceivedDate",
]);

// Form object -> DB row (column-per-field).
function toRow(opp) {
  const row = {};
  for (const [jsKey, col] of Object.entries(COLUMN_MAP)) {
    let v = opp[jsKey];
    if (DATE_FIELDS.has(jsKey)) v = v || null;
    row[col] = v;
  }
  return row;
}

// DB row -> form object.
function fromRow(row) {
  const opp = { id: row.id, createdAt: row.created_at };
  for (const [jsKey, col] of Object.entries(COLUMN_MAP)) {
    opp[jsKey] = row[col];
  }
  return opp;
}

// Supabase caps a single select at 1,000 rows and gives no hint that it did —
// you just get 1,000 and no error. Every table read goes through here so a
// table larger than that can't silently come back short.
const PAGE_SIZE = 1000;

async function fetchAll(
  table,
  { select = "*", order, ascending = true, filter } = {}
) {
  const out = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let q = sb.from(table).select(select);
    // Applied before the range so the paging counts filtered rows, not all
    // of them — otherwise a filtered read would page over the wrong window.
    if (filter) q = filter(q);
    q = q.range(from, from + PAGE_SIZE - 1);
    if (order) q = q.order(order, { ascending });
    const { data, error } = await q;
    if (error) {
      console.error(`${table} load error:`, error.message);
      return { rows: out, error };
    }
    out.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) return { rows: out, error: null };
  }
}

// ---------- Staged load: recent years first ----------
// The full history is thousands of bids, and waiting for all of it is what
// made this page slow to open. The first read asks only for bids due in
// RECENT_FROM or later, plus anything with no due date at all (a bid still
// being set up). Everything earlier follows on its own a few seconds later,
// so reports still cover every year — see scheduleHistoryLoad().

const RECENT_YEAR_FROM = 2024;
const RECENT_FROM = `${RECENT_YEAR_FROM}-01-01`;
const HISTORY_DELAY = 4000; // cooldown before the background read starts

let recentOpps = []; // due RECENT_FROM or later, or no due date at all
let historyOpps = []; // due before RECENT_FROM
let historyLoaded = false;
let historyTimer = null;

// oppsCache is the two buckets as one list. A bid whose due date moved across
// the boundary can be in both reads, so the recent copy wins.
function rebuildOppsCache() {
  const seen = new Set(recentOpps.map((o) => String(o.id)));
  oppsCache = recentOpps.concat(
    historyOpps.filter((o) => !seen.has(String(o.id)))
  );
  clearSearchCache();
  return oppsCache;
}

async function fetchOppBucket(history) {
  const { rows, error } = await fetchAll(SUPABASE_TABLE, {
    order: "created_at",
    ascending: false,
    filter: (q) =>
      history
        ? q.lt("bid_due_date", RECENT_FROM)
        : q.or(`bid_due_date.gte.${RECENT_FROM},bid_due_date.is.null`),
  });
  return error ? null : rows.map(fromRow);
}

async function fetchOpps() {
  const rows = await fetchOppBucket(false);
  if (rows) recentOpps = rows;
  return rebuildOppsCache();
}

async function fetchHistory() {
  const rows = await fetchOppBucket(true);
  if (!rows) return false;
  historyOpps = rows;
  historyLoaded = true;
  rebuildOppsCache();
  return true;
}

// The line beside the bid count while the earlier years are on their way.
function setHistoryNote(text) {
  const note = document.getElementById("history-note");
  if (!note) return;
  note.textContent = text || "";
  note.hidden = !text;
}

let historyPromise = null; // in-flight load, so callers can share one

async function runHistoryLoad() {
  setHistoryNote(`loading ${RECENT_YEAR_FROM - 1} and earlier…`);
  const ok = await fetchHistory();
  setHistoryNote(ok ? "" : "earlier years could not be loaded");
  afterOppsChanged();
}

function scheduleHistoryLoad() {
  if (historyLoaded || historyTimer) return;
  historyTimer = setTimeout(() => {
    historyTimer = null;
    ensureHistory();
  }, HISTORY_DELAY);
}

// Resolves once every year is in memory, starting the load if it hasn't begun.
// Anything that edits across the whole history — renaming a company, say — has
// to wait on this first, or it will quietly miss every bid before
// RECENT_YEAR_FROM.
function ensureHistory() {
  if (historyLoaded) return Promise.resolve();
  if (historyTimer) {
    clearTimeout(historyTimer);
    historyTimer = null;
  }
  if (!historyPromise) {
    historyPromise = runHistoryLoad().finally(() => {
      historyPromise = null;
    });
  }
  return historyPromise;
}

// Reports are meant to cover every year, so opening one of those tabs spends
// the rest of the cooldown rather than reporting on a partial history.
function loadHistoryNow() {
  ensureHistory();
}

// A bid that moves out of the recent window is in neither read's results any
// more — it left the recent bucket and the history read has already been and
// gone. Pull that one row back on its own so it can't vanish until reload.
async function syncOppRow(id) {
  const key = String(id);
  if (recentOpps.some((o) => String(o.id) === key)) return false;
  const { data, error } = await sb
    .from(SUPABASE_TABLE)
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error || !data) return false;
  const opp = fromRow(data);
  const i = historyOpps.findIndex((o) => String(o.id) === key);
  if (i >= 0) historyOpps[i] = opp;
  else historyOpps.push(opp);
  rebuildOppsCache();
  return true;
}

function forgetOppRow(id) {
  const key = String(id);
  historyOpps = historyOpps.filter((o) => String(o.id) !== key);
}

// Loads every quote, then derives the project-value lookup from it: the most
// recent proposal per bid, "most recent" being the latest date the price was
// sent on, falling back to when the quote was entered. Quotes with no price at
// all are ignored. Every company named on a quote is registered here too.
async function fetchQuotes() {
  const { rows, error } = await fetchAll(PRICING_TABLE, {
    select: "opportunity_id, company, type, price, price_sent_on, status, created_at",
  });
  if (error) return quotesCache;
  quotesCache = rows;
  // Company names are searchable, so any blob built before this is stale.
  rebuildQuoteCompanyText();
  clearSearchCache();

  const stamps = new Map(); // opp id -> stamp of the quote we kept
  proposalPrices.clear();
  quoteWinners.clear();
  for (const q of quotesCache) {
    rememberCompany(q.company);
    if (q.type !== "proposal") continue;
    if (q.status === "Won") {
      const winner = companyKey(canonicalCompany(q.company));
      if (winner) quoteWinners.set(String(q.opportunity_id), winner);
    }
    if (q.price == null || q.price === "") continue;
    const key = String(q.opportunity_id);
    const stamp = q.price_sent_on || q.created_at || "";
    if (proposalPrices.has(key) && stamp <= stamps.get(key)) continue;
    proposalPrices.set(key, Number(q.price));
    stamps.set(key, stamp);
  }
  return quotesCache;
}

// Placeholder rows during the first load. Without them the table sits empty
// for the second or so the fetch takes, which reads as "no bids" rather than
// "not loaded yet" — and that gets longer as more years are imported.
function showLoadingRows(n = 12) {
  const tbody = document.getElementById("bid-rows");
  if (!tbody || tbody.childElementCount) return;
  document.getElementById("empty").style.display = "none";
  const widths = [70, 45, 40, 55, 35, 50, 60, 45, 30]; // one per column
  for (let i = 0; i < n; i++) {
    const tr = document.createElement("tr");
    tr.className = "skeleton-row";
    for (const w of widths) {
      const td = document.createElement("td");
      const bar = document.createElement("div");
      bar.className = "skeleton-bar";
      // Vary the widths a little so it reads as content, not a grid.
      bar.style.width = `${w - (i % 3) * 6}%`;
      td.appendChild(bar);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
}

async function refreshOpps() {
  showLoadingRows();
  // The quotes decide the Project Value column, so they're wanted for the
  // first paint too — fetched alongside the bids rather than after them.
  await Promise.all([fetchQuotes(), fetchOpps()]);
  afterOppsChanged();
  scheduleHistoryLoad();
}

// Everything that has to be redrawn once the bid list changes.
function afterOppsChanged() {
  rebuildDuplicates();
  seedDefaults();
  updateFilterButton();
  renderChips();
  render();
  renderCharts(oppsCache);
  if (window.BBOverdue) BBOverdue.renderBadge();
  if (window.BBOmissions) BBOmissions.renderBadge();
  refreshActiveView(); // the reports list bids too
}

// ---------- Static option sets ----------

const STATES = [
  "Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado",
  "Connecticut", "Delaware", "Florida", "Georgia", "Hawaii", "Idaho",
  "Illinois", "Indiana", "Iowa", "Kansas", "Kentucky", "Louisiana", "Maine",
  "Maryland", "Massachusetts", "Michigan", "Minnesota", "Mississippi",
  "Missouri", "Montana", "Nebraska", "Nevada", "New Hampshire", "New Jersey",
  "New Mexico", "New York", "North Carolina", "North Dakota", "Ohio",
  "Oklahoma", "Oregon", "Pennsylvania", "Rhode Island", "South Carolina",
  "South Dakota", "Tennessee", "Texas", "Utah", "Vermont", "Virginia",
  "Washington", "West Virginia", "Wisconsin", "Wyoming",
];

// Comboboxes that auto-populate from values used on previous opps:
// [opp field key, datalist element id].
const PREV_COMBOS = [
  ["ownerCustomer", "dl-owner"],
  ["architect", "dl-architect"],
  ["engineer", "dl-engineer"],
];

// ---------- Helpers ----------

const currency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

// "$4.2M" — for totals shown in a small space, with the exact figure on hover.
const compactCurrency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 1,
});

function formatDate(value) {
  if (!value) return "—";
  const d = new Date(`${value}T12:00:00`);
  if (isNaN(d)) return value;
  return d.toLocaleDateString();
}

// "2:30 PM" / "14:30:00" -> "14:30" (24-hour).
function formatTime(value) {
  if (!value) return "";
  const d = new Date(`2000-01-01T${value}`);
  if (isNaN(d)) return value;
  return d.toLocaleTimeString([], {
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

// Combine the separate date + time fields for display.
function formatDueDateTime(dateVal, timeVal) {
  if (!dateVal && !timeVal) return "—";
  return [dateVal ? formatDate(dateVal) : "", formatTime(timeVal)]
    .filter(Boolean)
    .join(" ");
}

// Whole days from today until the due date. Negative = past due.
// Accepts plain dates or datetime values; only the date part matters.
function daysUntil(value) {
  if (!value) return null;
  const datePart = String(value).split("T")[0];
  const due = new Date(`${datePart}T00:00:00`);
  if (isNaN(due)) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((due - today) / 86400000);
}

// Project value = the most recent proposal price we sent, if there is one;
// otherwise the budgeted project value from the form.
function oppValue(o) {
  const quoted = proposalPrices.get(String(o.id));
  if (quoted != null) return quoted;
  return Number(o.budgetedProjectValue ?? o.value ?? 0) || 0;
}

// The countdown is to the bid date, so it only means anything once the bid is
// actually out — a Budgeting or Pending job isn't racing that clock. For every
// other status the cell is greyed out and the due date next door speaks for
// itself.
const COUNTDOWN_STATUSES = new Set(["Bidding"]);

function hasCountdown(o) {
  return COUNTDOWN_STATUSES.has(o.status);
}

// Map an opportunity status to a pill color class.
function statusClass(status) {
  const v = (status || "").toLowerCase();
  if (v.includes("won")) return "won";
  if (v.includes("lost") || v.includes("no bid")) return "lost";
  if (v.includes("hold")) return "hold";
  return "open";
}

// "Active" = still in play (excludes Won / Lost / No Bid).
const ACTIVE_STATUSES = [
  "Future Opportunity", "Budgeting", "Bidding", "Pending", "On Hold (Bid)",
];

// A bid past its due date while still reading as live. Everything active
// except On Hold (Bid) — that one is somebody deliberately parking a bid, not
// somebody forgetting to update it. Used by the Overdue chip and the Overdue
// report, which have to agree: two different numbers under the same word is how
// people learn to distrust both.
const OVERDUE_STATUSES = [
  "Future Opportunity", "Budgeting", "Bidding", "Pending",
];
const OVERDUE_SET = new Set(OVERDUE_STATUSES);

function isOverdueBid(o) {
  if (!OVERDUE_SET.has(o.status)) return false;
  const days = daysUntil(o.bidDueDate);
  return days !== null && days < 0;
}
function isActive(o) {
  return ACTIVE_STATUSES.includes(o.status);
}

// ---------- Required fields ----------
// What every bid has to carry. The form won't save without the REQUIRED ones,
// and the Omissions report lists every bid that is still missing any of
// either list — the REQUIRED ones as urgent. Both read from here so the form
// and the report can't disagree about what "required" means.
//
// `bidTo` isn't a field on the bid: it is the company on a proposal quote
// (the old tracker's "Bid To:"), so it is checked against the quotes.
const REQUIRED_FIELDS = [
  { key: "internalBidNumber", label: "Bid number", input: "f-internal-number" },
  { key: "status", label: "Status", input: "f-status" },
  { key: "division", label: "Division", input: "f-division" },
  { key: "name", label: "Opportunity name", input: "f-name" },
  { key: "budgetedProjectValue", label: "Current value", input: "f-proj-value" },
  { key: "bidTo", label: "Bid to", input: "bt-rows" },
  { key: "bidDueDate", label: "Bid due date", input: "f-due-date" },
  { key: "leadEstimator", label: "Lead estimator", input: "f-lead-estimator" },
  { key: "state", label: "State", input: "f-state" },
];

// Not required to save, but a bid without them is incomplete.
const EXPECTED_FIELDS = [
  { key: "projectManager", label: "Project manager" },
  { key: "ownerCustomer", label: "Owner" },
  { key: "cm", label: "CM / GC" },
  { key: "architect", label: "Architect" },
  { key: "engineer", label: "Engineer" },
  { key: "localUnions", label: "Local unions" },
  { key: "bidType", label: "Bid type" },
  { key: "deliveryMethod", label: "Delivery method" },
  { key: "city", label: "City" },
  { key: "projectAddress", label: "Project address" },
];

// Opportunity ids (as text) with at least one proposal naming a company.
function bidToIds() {
  const ids = new Set();
  for (const q of quotesCache) {
    if (q.type === "proposal" && String(q.company || "").trim()) {
      ids.add(String(q.opportunity_id));
    }
  }
  return ids;
}

function fieldMissing(o, key, bidTo) {
  if (key === "bidTo") return !bidTo.has(String(o.id));
  const v = o[key];
  if (Array.isArray(v)) return !v.some((x) => String(x || "").trim());
  // A value of 0 is a value nobody entered.
  if (key === "budgetedProjectValue") return !(Number(v) > 0);
  return !String(v ?? "").trim();
}

// { urgent: [field], expected: [field] } — what this bid is missing. Pass
// bidToIds() in when checking many bids, so it is built once.
function omissionsFor(o, bidTo = bidToIds()) {
  return {
    urgent: REQUIRED_FIELDS.filter((f) => fieldMissing(o, f.key, bidTo)),
    expected: EXPECTED_FIELDS.filter((f) => fieldMissing(o, f.key, bidTo)),
  };
}

// Funnel segment colors per status.
const STATUS_COLORS = {
  "Future Opportunity": "#2563eb",
  "Budgeting": "#d97706",
  "Bidding": "#7c3aed",
  "Pending": "#0891b2",
  "On Hold (Bid)": "#64748b",
  "Won": "#16a34a",
  "Lost": "#dc2626",
  "No Bid": "#475569",
};

function distinctPrev(key) {
  const set = new Set();
  for (const o of loadOpps()) {
    const v = o[key];
    const items = Array.isArray(v) ? v : [v];
    for (const item of items) {
      const s = (item || "").trim();
      if (s) set.add(s);
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

// ---------- Rendering ----------

const rows = document.getElementById("bid-rows");
const empty = document.getElementById("empty");
const count = document.getElementById("count");
const search = document.getElementById("search");

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function renderStats(opps) {
  const values = opps.map(oppValue);
  const total = values.reduce((sum, v) => sum + v, 0);
  const top = values.reduce((max, v) => Math.max(max, v), 0);
  const med = median(values);

  document.getElementById("stat-count").textContent = opps.length;
  document.getElementById("stat-total").textContent = currency.format(total);
  document.getElementById("stat-avg").textContent = currency.format(med);
  document.getElementById("stat-top").textContent = currency.format(top);
}

// How many rows the table draws at once. Filtering, sorting and the stat
// strip all still run over every matching bid.
const ROW_LIMIT = 1000;

function renderRowLimitNote(shown, total) {
  const note = document.getElementById("row-limit");
  if (!note) return;
  if (shown >= total) {
    note.hidden = true;
    return;
  }
  note.hidden = false;
  note.textContent =
    `Showing the first ${shown.toLocaleString()} of ${total.toLocaleString()} ` +
    "— sort or filter to bring what you need to the top.";
}

// ---------- Search ----------
// Search covers every field on a bid, not just the ones the table shows —
// a project number, a city, a union, a phrase from the notes all find it.
//
// The searchable text is built once per bid and cached, because rebuilding it
// for thousands of bids on every keystroke is the difference between instant
// and laggy.

const searchCache = new Map(); // opportunity id -> lower-cased text of every field

// Companies aren't a field on the bid — they're on its quotes — but "which
// bids did we price to Turner" is exactly the kind of thing people search for,
// so they're folded into the same blob.
let quoteCompanyText = new Map(); // opportunity id -> company names on its quotes

let bidToCompanies = new Map(); // opportunity id -> companies on its proposals

function rebuildQuoteCompanyText() {
  quoteCompanyText = new Map();
  bidToCompanies = new Map();
  for (const q of quotesCache) {
    if (!q.company) continue;
    const key = String(q.opportunity_id);
    if (q.type === "proposal") {
      if (!bidToCompanies.has(key)) bidToCompanies.set(key, []);
      bidToCompanies.get(key).push(q.company);
    }
    const seen = quoteCompanyText.get(key);
    quoteCompanyText.set(key, seen ? seen + " " + q.company : String(q.company));
  }
}

function searchBlob(o) {
  const key = String(o.id);
  const hit = searchCache.get(key);
  if (hit !== undefined) return hit;

  const parts = [];
  for (const value of Object.values(o)) {
    if (value == null) continue;
    if (Array.isArray(value)) parts.push(value.join(" "));
    else if (typeof value !== "object") parts.push(String(value));
  }
  const companies = quoteCompanyText.get(key);
  if (companies) parts.push(companies);

  const blob = parts.join("  ").toLowerCase();
  searchCache.set(key, blob);
  return blob;
}

// Anything that reloads or edits bids has to drop the cache, or search keeps
// matching on what a bid used to say.
function clearSearchCache() {
  searchCache.clear();
}

// ---------- Likely duplicates ----------
// The same job gets entered twice more often than anyone would like — once
// from an email and once from a plan room, or once per estimator. Flagged
// rather than blocked: two bids really can share a name across years, so this
// puts a marker next to them and leaves the judgement to a person.
//
// The rules are deliberately tight, because a marker on half the table would
// be ignored within a week:
//   * the same project number AND the same division, or
//   * the same name AND the same bid due date, or
//   * the same name AND the same owner.
//
// A name on its own is not enough — "Fire Alarm" recurs for years. A project
// number on its own is not enough either: the divisions number their jobs
// independently, so the same number in BIT and in BEI is two unrelated
// projects. A bid with no division recorded is left out of that rule
// altogether rather than lumped in with the other blanks — without a division
// there is no way to tell which case it is.

const duplicateOf = new Map(); // opportunity id -> [the bids it looks like]

// Punctuation and spacing vary between whoever typed it and whatever the
// import produced, so compare on letters and digits only.
function dupeNormal(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function rebuildDuplicates() {
  duplicateOf.clear();
  const groups = new Map(); // signature -> [bids]

  const add = (signature, o) => {
    if (!signature) return;
    const list = groups.get(signature);
    if (list) list.push(o);
    else groups.set(signature, [o]);
  };

  for (const o of loadOpps()) {
    const name = dupeNormal(o.name);
    const number = dupeNormal(o.internalBidNumber);
    const division = dupeNormal(o.division);
    if (number && division) add(`#${division}|${number}`, o);
    if (name && o.bidDueDate) add(`d|${name}|${o.bidDueDate}`, o);
    if (name && o.ownerCustomer) add(`o|${name}|${dupeNormal(o.ownerCustomer)}`, o);
  }

  // One bid can match another on more than one rule, so collect through a map
  // keyed by id rather than concatenating the groups.
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    for (const o of list) {
      const key = String(o.id);
      let others = duplicateOf.get(key);
      if (!others) duplicateOf.set(key, (others = new Map()));
      for (const other of list) {
        if (String(other.id) !== key) others.set(String(other.id), other);
      }
    }
  }
}

function duplicatesFor(o) {
  const found = duplicateOf.get(String(o.id));
  return found ? [...found.values()] : [];
}

// The red asterisk itself, or null when the bid looks unique.
function duplicateMark(o) {
  const others = duplicatesFor(o);
  if (!others.length) return null;

  const mark = document.createElement("span");
  mark.className = "dupe-mark";
  mark.textContent = "*";
  mark.setAttribute("aria-label", "Possible duplicate");
  const lines = others
    .slice(0, 5)
    .map((x) => `• ${x.name || "Untitled"}` +
      (x.bidDueDate ? ` — due ${formatDate(x.bidDueDate)}` : "") +
      (x.status ? ` (${x.status})` : ""));
  if (others.length > lines.length) {
    lines.push(`• and ${others.length - lines.length} more`);
  }
  mark.title =
    `Possible duplicate of ${others.length} other bid` +
    `${others.length === 1 ? "" : "s"}:\n${lines.join("\n")}`;
  return mark;
}

// ---------- Estimator workload ----------
// Bid due dates cluster: in the imported history there are 39 days where one
// estimator had four or more bids due, and one with eight. Assigning someone
// is really a capacity decision, so the form says what else they are carrying
// that week before the bid is saved.

// Monday-to-Sunday window around a date, as YYYY-MM-DD bounds.
function weekBounds(dateStr) {
  const d = new Date(`${String(dateStr).split("T")[0]}T00:00:00`);
  if (isNaN(d)) return null;
  const dow = (d.getDay() + 6) % 7; // Monday = 0
  const monday = new Date(d);
  monday.setDate(d.getDate() - dow);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  const iso = (x) =>
    `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-` +
    String(x.getDate()).padStart(2, "0");
  return { from: iso(monday), to: iso(sunday) };
}

// Bids the estimator already has due that week, excluding the one being
// edited — a bid shouldn't count itself as competition for its own estimator.
function workloadFor(estimator, dueDate, exceptId) {
  const week = weekBounds(dueDate);
  if (!estimator || !week) return null;
  const name = estimator.trim().toLowerCase();

  const sameWeek = loadOpps().filter((o) => {
    if (String(o.id) === String(exceptId)) return false;
    if ((o.leadEstimator || "").trim().toLowerCase() !== name) return false;
    if (!ACTIVE_SET.has(o.status)) return false; // decided bids aren't work
    const due = String(o.bidDueDate || "").split("T")[0];
    return due >= week.from && due <= week.to;
  });

  return {
    week,
    total: sameWeek.length,
    sameDay: sameWeek.filter(
      (o) => String(o.bidDueDate || "").split("T")[0] === String(dueDate).split("T")[0]
    ).length,
  };
}

function updateWorkloadNote() {
  const note = document.getElementById("workload-note");
  if (!note) return;
  const load = workloadFor(
    val("f-lead-estimator"),
    val("f-due-date"),
    editingId
  );

  if (!load || load.total === 0) {
    note.hidden = true;
    return;
  }

  const who = val("f-lead-estimator").trim();
  const bids = `${load.total} other bid${load.total === 1 ? "" : "s"}`;
  note.textContent =
    load.sameDay > 0
      ? `${who} already has ${bids} due that week — ${load.sameDay} on the same day.`
      : `${who} already has ${bids} due that week.`;
  // Three or more in a week is where it stops being routine.
  note.className = `field-note ${load.total >= 3 || load.sameDay >= 2 ? "warn" : ""}`;
  note.hidden = false;
}

// ---------- Quick filters ----------
// One-click views over the bids still in play. Only one is on at a time —
// they answer different questions, and combining them mostly yields nothing.
//
// Each ignores the hidden-status list, since these are the statuses you'd
// want anyway; "My bids" is the exception and stacks with whichever is on.

const ACTIVE_SET = new Set(ACTIVE_STATUSES);

const QUICK_FILTERS = {
  due: {
    label: "Due this week",
    tone: "warn", // getting close
    match: (o) => {
      // Not tied to the countdown column, which only shows once a bid is out.
      // A job still being budgeted that is due on Friday is exactly what this
      // chip is for.
      if (!OVERDUE_SET.has(o.status)) return false;
      const d = daysUntil(o.bidDueDate);
      return d !== null && d >= 0 && d <= 7;
    },
  },
  overdue: {
    label: "Overdue",
    tone: "bad", // a date has already passed
    // Same rule as the Overdue report, deliberately.
    match: isOverdueBid,
  },
  mine: {
    label: "My bids",
    tone: "info", // not a warning, just a lens
    match: (o) => {
      const me = (BBAccess.account && BBAccess.account.name) || "";
      if (!me) return false;
      return (
        (o.leadEstimator || "").toLowerCase() === me.toLowerCase() ||
        (o.projectManager || "").toLowerCase() === me.toLowerCase()
      );
    },
  },
};

let activeChip = null;

function renderChips() {
  const host = document.getElementById("quick-chips");
  if (!host) return;
  host.innerHTML = "";

  const opps = loadOpps();
  for (const [key, def] of Object.entries(QUICK_FILTERS)) {
    const n = opps.filter(def.match).length;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `chip ${def.tone}`;
    btn.classList.toggle("is-on", activeChip === key);
    btn.classList.toggle("is-empty", n === 0 && activeChip !== key);
    btn.setAttribute("aria-pressed", String(activeChip === key));

    const label = document.createElement("span");
    label.textContent = def.label;
    const count = document.createElement("span");
    count.className = "chip-n";
    count.textContent = n;
    btn.append(label, count);

    btn.addEventListener("click", () => {
      activeChip = activeChip === key ? null : key;
      renderChips();
      render();
    });
    host.appendChild(btn);
  }
}

// ---------- Column filters ----------
// One dropdown over the whole table: pick a column, then tick the values you
// want. Every choice is remembered per browser.
//
// A column's set holds what is SELECTED, and an empty set means no filter at
// all rather than "show nothing" — the same rule the division pills use. So
// clearing a column empties it and every tick goes away, which is what
// "clear" should look like; the old shape stored what was hidden, and
// clearing it filled every box instead.
//
// It also means a value that turns up later — next year's bids, a status
// added to the list — is included without anyone doing anything, because
// nothing is excluding it.
//
// Columns whose values are effectively unique per bid (the name, the project
// number) filter by "contains" instead of a checklist.

// Decided bids pile up: Lost, Won, No Bid and Cancelled are most of the
// history and almost never what you opened the dashboard to look at, so the
// status column starts with everything else ticked.
const DEFAULT_DECIDED = ["Lost", "No Bid", "Cancelled", "Won"];
const FILTER_KEY = "battag_col_filters_v2";
// Older keys, read once so an existing browser keeps what it had chosen. Both
// stored the opposite of what is stored now — the values to leave out — so
// loadFilters() inverts them.
const LEGACY_HIDDEN_KEY = "battag_col_filters_v1";
const LEGACY_STATUS_KEY = "battag_hidden_statuses_v2";

// ---- Bucketing, for the columns that hold numbers and dates ----
// A checklist of every distinct project value would be useless, so those
// columns offer ranges instead.

function dueYearOf(o) {
  const y = String(o.bidDueDate || "").slice(0, 4);
  return /^\d{4}$/.test(y) ? y : "No date";
}

const DAY_BUCKETS = [
  "Overdue", "Due in under 10 days", "10–29 days", "30+ days", "No date",
  "Not out to bid",
];

function daysBucketOf(o) {
  // Matches the column: no countdown shown, nothing to bucket by.
  if (!hasCountdown(o)) return "Not out to bid";
  const d = daysUntil(o.bidDueDate);
  if (d === null) return "No date";
  if (d < 0) return "Overdue";
  if (d < 10) return "Due in under 10 days";
  if (d < 30) return "10–29 days";
  return "30+ days";
}

const VALUE_BUCKETS = [
  "Under $100k", "$100k–$500k", "$500k–$1M", "$1M–$5M", "$5M and up", "No value",
];

function valueBucketOf(o) {
  const v = oppValue(o);
  if (!v) return "No value";
  if (v < 100000) return "Under $100k";
  if (v < 500000) return "$100k–$500k";
  if (v < 1000000) return "$500k–$1M";
  if (v < 5000000) return "$1M–$5M";
  return "$5M and up";
}

// One entry per table column, in the order the columns appear.
//   value()   the bid's value in that column, as the checklist shows it
//   type      "list" (checkboxes) or "text" (contains box)
//   options   fixed value order; anything else sorts busiest-first
const FILTER_COLUMNS = [
  { key: "name", label: "Opportunity", type: "text", value: (o) => o.name || "" },
  { key: "bidNumber", label: "Project #", type: "text", value: (o) => o.internalBidNumber || "" },
  { key: "division", label: "Division", type: "list", value: (o) => o.division || "Unspecified" },
  {
    key: "bidDue", label: "Bid Due", type: "list", value: dueYearOf,
    // Newest year first, "No date" last.
    sort: (a, b) => (a === "No date") - (b === "No date") || b.localeCompare(a),
  },
  { key: "days", label: "Days Until Due", type: "list", value: daysBucketOf, options: DAY_BUCKETS },
  { key: "value", label: "Project Value", type: "list", value: valueBucketOf, options: VALUE_BUCKETS },
  { key: "leadEstimator", label: "Lead Estimator", type: "list", value: (o) => o.leadEstimator || "Unassigned" },
  {
    key: "status", label: "Status", type: "list", pill: true,
    value: (o) => o.status || "Unspecified",
    // Statuses nobody has used yet can still be hidden ahead of time.
    extra: () => FIELD_LISTS.opportunityStatus,
  },
];

const FILTER_BY_KEY = new Map(FILTER_COLUMNS.map((c) => [c.key, c]));

// column key -> set of values the table shows. Empty = no filter on it.
const selectedByColumn = new Map(FILTER_COLUMNS.map((c) => [c.key, new Set()]));
// column key -> lower-cased substring, for the "contains" columns
const textByColumn = new Map();
// Columns the user has changed themselves. Defaults are only seeded into a
// column until then, so re-opening the page doesn't undo a choice.
const touchedColumns = new Set();

function selectedFor(key) {
  return selectedByColumn.get(key) || new Set();
}

// Does this column let a value through? An empty selection lets everything
// through, which is the difference between "no filter" and "show nothing".
function columnAllows(key, value) {
  const picked = selectedFor(key);
  return picked.size === 0 || picked.has(value);
}

// column key -> values an older version of this menu had hidden, waiting to be
// turned into a selection. Emptied by seedDefaults() as each column's values
// become known.
const pendingLegacy = new Map();

function readJson(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || "null");
  } catch (e) {
    console.error(`Could not read ${key}:`, e);
    return null;
  }
}

function loadFilters() {
  const saved = readJson(FILTER_KEY);
  if (saved) {
    for (const [key, values] of Object.entries(saved.selected || {})) {
      const set = selectedByColumn.get(key);
      if (set) for (const v of values) set.add(v);
    }
    for (const [key, q] of Object.entries(saved.text || {})) {
      if (q) textByColumn.set(key, q);
    }
    for (const key of saved.touched || []) touchedColumns.add(key);
    return;
  }

  // Nothing saved under the current key. Both older shapes stored the opposite
  // of what is stored now — the values to leave out — so they have to be
  // inverted against the values the column actually holds, and none of those
  // are known yet at load time. Stashed here and applied by seedDefaults()
  // once the bids are in.
  const old = readJson(LEGACY_HIDDEN_KEY);
  if (old) {
    for (const [key, values] of Object.entries(old.hidden || {})) {
      if (selectedByColumn.has(key) && values.length) pendingLegacy.set(key, values);
    }
    // Text filters are already in the right shape.
    for (const [key, q] of Object.entries(old.text || {})) {
      if (q) textByColumn.set(key, q);
    }
    return;
  }

  const legacyStatuses = readJson(LEGACY_STATUS_KEY);
  if (Array.isArray(legacyStatuses) && legacyStatuses.length) {
    pendingLegacy.set("status", legacyStatuses);
  }
  // A browser that has never seen this menu gets the defaults, also seeded
  // against the data once it arrives.
}

loadFilters();

function saveFilters() {
  try {
    const selected = {};
    for (const [key, set] of selectedByColumn) if (set.size) selected[key] = [...set];
    const text = {};
    for (const [key, q] of textByColumn) if (q) text[key] = q;
    localStorage.setItem(
      FILTER_KEY,
      JSON.stringify({ selected, text, touched: [...touchedColumns] })
    );
  } catch (e) {
    console.error("Could not save the filters:", e);
  }
}

// The two filters that are on without anyone asking for them.
//
// Re-seeded on every data change rather than once, because both depend on
// values that only exist after the bids land — the older years arrive with the
// background fetch. Each stops the moment that column is touched, so a choice
// is never undone.
//
// Because they are expressed as selections, a value that appears later is
// handled by the same rules as it arrives: 2027 is >= RECENT_YEAR_FROM so it
// selects itself, and a status added to FIELD_LISTS is not in DEFAULT_DECIDED
// so it selects itself too. Neither quietly disappears from the table.
function seedDefaults() {
  // A column whose values came from an older, inverted save. Held back until
  // its values are all known, or the inversion would select a short list and
  // silently filter out everything missing from it — which for the year column
  // means every bid the background fetch has not delivered yet.
  for (const [key, excluded] of [...pendingLegacy]) {
    const col = FILTER_BY_KEY.get(key);
    if (!col) {
      pendingLegacy.delete(key);
      continue;
    }
    const ready = key === "bidDue" ? historyLoaded : loadOpps().length > 0;
    if (!ready) continue;

    const set = selectedFor(key);
    const leaveOut = new Set(excluded);
    for (const value of columnValues(col).values) {
      if (!leaveOut.has(value)) set.add(value);
    }
    touchedColumns.add(key);
    pendingLegacy.delete(key);
    saveFilters();
  }

  if (!touchedColumns.has("bidDue") && !pendingLegacy.has("bidDue")) {
    // Bids older than the recent window are still loaded, for the reports —
    // they are just kept out of the table, because drawing all of them is what
    // made this page slow to open.
    const years = selectedFor("bidDue");
    for (const o of loadOpps()) {
      const y = dueYearOf(o);
      if (y === "No date" || Number(y) >= RECENT_YEAR_FROM) years.add(y);
    }
  }

  if (!touchedColumns.has("status") && !pendingLegacy.has("status")) {
    const statuses = selectedFor("status");
    const decided = new Set(DEFAULT_DECIDED);
    for (const value of columnValues(FILTER_BY_KEY.get("status")).values) {
      if (!decided.has(value)) statuses.add(value);
    }
  }
}

// Marks a column as the user's own and writes the whole lot to storage.
function touchColumn(key) {
  touchedColumns.add(key);
  saveFilters();
}

// Every value a column holds across the data, plus any it declares up front.
function columnValues(col) {
  const counts = new Map();
  for (const o of loadOpps()) {
    const v = col.value(o);
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  for (const v of col.extra ? col.extra() : []) {
    if (!counts.has(v)) counts.set(v, 0);
  }
  // A selected value has to stay listed even if nothing carries it any more,
  // or it could never be switched back off.
  for (const v of selectedFor(col.key)) if (!counts.has(v)) counts.set(v, 0);

  let values = [...counts.keys()];
  if (col.options) {
    const order = new Map(col.options.map((v, i) => [v, i]));
    values.sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99));
  } else if (col.sort) {
    values.sort(col.sort);
  } else {
    // Busiest first — the values worth hiding are the ones with the most
    // behind them.
    values.sort(
      (a, b) => (counts.get(b) || 0) - (counts.get(a) || 0) || a.localeCompare(b)
    );
  }
  return { values, counts };
}

// Does this bid survive every column filter? `skipDefaults` drops the two
// filters that are on without anyone asking (hidden statuses, the year
// window) — a quick filter or a funnel segment is an explicit "show me
// these", and shouldn't come back empty because of a default.
function passesColumnFilters(o, skipDefaults, except) {
  for (const col of FILTER_COLUMNS) {
    if (col.key === except) continue;
    if (skipDefaults && (col.key === "status" || col.key === "bidDue")) continue;
    if (col.type === "text") {
      const q = textByColumn.get(col.key);
      if (q && !String(col.value(o)).toLowerCase().includes(q)) return false;
    } else if (!columnAllows(col.key, col.value(o))) {
      return false;
    }
  }
  return true;
}

// How many columns are actually filtering something.
function activeFilterCount() {
  let n = 0;
  for (const col of FILTER_COLUMNS) {
    if (col.type === "text" ? textByColumn.get(col.key) : selectedFor(col.key).size) n++;
  }
  return n;
}

// Which column's values the open menu is showing.
let filterColumn = "status";
// Every bid that survived the current filters, in the order the table sorted
// them. Set by render(); read by the exporter.
let lastVisible = [];
// Set by render() so the menu can say how many bids came through.
let lastVisibleCount = 0;

function renderFilterMenu() {
  const menu = document.getElementById("status-menu");
  if (!menu) return;
  menu.innerHTML = "";
  const col = FILTER_BY_KEY.get(filterColumn) || FILTER_COLUMNS[0];

  const head = document.createElement("div");
  head.className = "status-menu-head";
  head.innerHTML =
    "<span>Filter by column</span>" +
    `<span class="shown-count">${lastVisibleCount.toLocaleString()} of ` +
    `${loadOpps().length.toLocaleString()} bids</span>`;
  menu.appendChild(head);

  // Column picker.
  const tabs = document.createElement("div");
  tabs.className = "filter-cols";
  for (const c of FILTER_COLUMNS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "filter-col";
    b.classList.toggle("is-on", c.key === col.key);
    const on = c.type === "text" ? !!textByColumn.get(c.key) : selectedFor(c.key).size > 0;
    b.classList.toggle("is-filtered", on);
    b.textContent = c.label;
    if (on) b.title = "Filtering";
    b.addEventListener("click", () => {
      filterColumn = c.key;
      renderFilterMenu();
    });
    tabs.appendChild(b);
  }
  menu.appendChild(tabs);

  if (col.type === "text") {
    renderTextFilter(menu, col);
  } else {
    renderListFilter(menu, col);
  }

  // Earlier years arrive after the page does; say so rather than let the
  // year list look like the whole history.
  if (!historyLoaded && col.key === "bidDue") {
    const note = document.createElement("p");
    note.className = "filter-note";
    note.textContent = `Bids due before ${RECENT_YEAR_FROM} are still loading.`;
    menu.appendChild(note);
  }

  // Every column gets both: one button for the column you are looking at, one
  // for the lot. Each empties a selection rather than filling it, so after
  // either of them nothing is ticked and nothing is filtered.
  const thisColumnFiltered =
    col.type === "text" ? !!textByColumn.get(col.key) : selectedFor(col.key).size > 0;

  const actions = document.createElement("div");
  actions.className = "status-menu-actions";
  const buttons = [
    ["Clear column", thisColumnFiltered, () => {
      selectedFor(col.key).clear();
      textByColumn.delete(col.key);
    }],
  ];
  if (col.key === "status") {
    // Back to the default view: everything except the decided statuses, which
    // is what the table opens with — so it doubles as a reset.
    buttons.push(["Active only", true, () => {
      const statuses = selectedFor("status");
      statuses.clear();
      const decided = new Set(DEFAULT_DECIDED);
      for (const value of columnValues(col).values) {
        if (!decided.has(value)) statuses.add(value);
      }
    }]);
  }
  buttons.push(["Clear all", activeFilterCount() > 0, () => {
    for (const set of selectedByColumn.values()) set.clear();
    textByColumn.clear();
    // Every column counts as chosen now, or the defaults would seed
    // themselves straight back in on the next render.
    for (const c of FILTER_COLUMNS) touchedColumns.add(c.key);
  }]);

  for (const [label, enabled, fn] of buttons) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn-ghost sm";
    b.textContent = label;
    // Left visible but dead when there is nothing for it to do, so the row of
    // buttons doesn't change shape as you use it.
    b.disabled = !enabled;
    b.addEventListener("click", () => {
      fn();
      touchColumn(col.key);
      render();
      renderFilterMenu(); // refresh the counts and dimming
      updateFilterButton();
    });
    actions.appendChild(b);
  }
  menu.appendChild(actions);
}

function renderTextFilter(menu, col) {
  const wrap = document.createElement("div");
  wrap.className = "filter-text";

  const input = document.createElement("input");
  input.type = "search";
  input.placeholder = `${col.label} contains…`;
  input.value = textByColumn.get(col.key) || "";

  let timer = null;
  input.addEventListener("input", () => {
    const q = input.value.trim().toLowerCase();
    if (q) textByColumn.set(col.key, q);
    else textByColumn.delete(col.key);
    touchColumn(col.key);
    clearTimeout(timer);
    timer = setTimeout(() => {
      render();
      updateFilterButton();
      const head = menu.querySelector(".shown-count");
      if (head) {
        head.textContent =
          `${lastVisibleCount.toLocaleString()} of ` +
          `${loadOpps().length.toLocaleString()} bids`;
      }
    }, 150);
  });

  wrap.appendChild(input);
  menu.appendChild(wrap);
}

// Long value lists (estimators, divisions on a big import) get a box to
// narrow the list itself — separate from filtering the bids.
const LIST_SEARCH_AT = 12;

function renderListFilter(menu, col) {
  const { values, counts } = columnValues(col);
  const picked = selectedFor(col.key);

  // Nothing ticked is not "show nothing", it is "not filtering on this" — and
  // that is easy to misread in a list of forty unticked boxes, so say it.
  if (!picked.size) {
    const note = document.createElement("p");
    note.className = "filter-note";
    note.textContent = "Not filtering — tick a value to narrow the list.";
    menu.appendChild(note);
  }

  const list = document.createElement("div");
  list.className = "filter-list";

  const draw = (needle) => {
    list.innerHTML = "";
    const shown = needle
      ? values.filter((v) => v.toLowerCase().includes(needle))
      : values;
    if (!shown.length) {
      const p = document.createElement("p");
      p.className = "filter-note";
      p.textContent = "No matching values.";
      list.appendChild(p);
      return;
    }
    for (const value of shown) {
      const row = document.createElement("label");
      row.className = "status-opt";
      const on = picked.has(value);
      // Dimmed only while something else is selected. With nothing selected
      // every value is showing, so dimming the lot would be a lie.
      row.classList.toggle("is-off", picked.size > 0 && !on);

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = on;
      cb.addEventListener("change", () => {
        if (cb.checked) picked.add(value);
        else picked.delete(value);
        touchColumn(col.key);
        render();
        renderFilterMenu();
        updateFilterButton();
      });

      const label = document.createElement("span");
      if (col.pill) {
        label.className = `status ${statusClass(value)}`;
      } else {
        label.className = "opt-label";
      }
      label.textContent = value;

      const n = document.createElement("span");
      n.className = "opt-count";
      n.textContent = (counts.get(value) || 0).toLocaleString();

      row.append(cb, label, n);
      list.appendChild(row);
    }
  };

  if (values.length > LIST_SEARCH_AT) {
    const find = document.createElement("input");
    find.type = "search";
    find.className = "filter-find";
    find.placeholder = `Find a ${col.label.toLowerCase()}…`;
    find.addEventListener("input", () => draw(find.value.trim().toLowerCase()));
    menu.appendChild(find);
  }

  draw("");
  menu.appendChild(list);
}

function updateFilterButton() {
  const btn = document.getElementById("status-toggle");
  if (!btn) return;
  const n = activeFilterCount();
  btn.textContent = n ? `Filters (${n})` : "Filters";
  btn.classList.toggle("has-hidden", n > 0);
}

// ---------- Division pills ----------
// Division is the filter reached for most often, so it sits above the table
// as a row of buttons as well as inside the filter menu. Both read the same
// hidden set, so picking one place shows up in the other. The calendar draws
// the same row over its bid due dates, but keeps its own selection — the two
// views are looked at for different reasons.

// Configured divisions in their listed order, anything else after them, and
// bids with no division at the end.
function divisionOrder(values) {
  const rank = new Map(FIELD_LISTS.division.map((d, i) => [d, i]));
  return [...values].sort((a, b) => {
    if (a === "Unspecified" || b === "Unspecified") {
      return (a === "Unspecified") - (b === "Unspecified");
    }
    const ra = rank.has(a) ? rank.get(a) : 99;
    const rb = rank.has(b) ? rank.get(b) : 99;
    return ra - rb || a.localeCompare(b);
  });
}

// Clicking a division while nothing is picked means "just this one". After
// that a click adds or drops one, and dropping the last shows them all again.
// An empty set means no filter at all, not "show nothing".
function pickDivision(selected, all, division) {
  if (division === null) return new Set();
  const next = new Set(selected);
  if (!selected.size) next.add(division);
  else if (next.has(division)) next.delete(division);
  else next.add(division);
  if (next.size === all.length) next.clear();
  return next;
}

function renderDivisionPills(host, { label, all, counts, selected, onPick }) {
  host.innerHTML = "";
  host.hidden = all.length < 2; // nothing to choose between

  const tag = document.createElement("span");
  tag.className = "filter-bar-label";
  tag.textContent = label;
  host.appendChild(tag);

  const pill = (text, on, n, onClick) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip plain";
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-pressed", String(on));
    const name = document.createElement("span");
    name.textContent = text;
    b.appendChild(name);
    if (n !== null) {
      // Counted against every other filter in play, so the number is what
      // picking this pill would actually give you.
      const num = document.createElement("span");
      num.className = "chip-n";
      num.textContent = n.toLocaleString();
      b.appendChild(num);
      if (n === 0 && !on) b.classList.add("is-empty");
    }
    b.addEventListener("click", onClick);
    host.appendChild(b);
  };

  pill("All", selected.size === 0, null, () => onPick(null));
  for (const d of all) pill(d, selected.has(d), counts.get(d) || 0, () => onPick(d));
}

// `pool` is every bid that passed the other filters — so the counts say what
// each division would add, not how many exist in total.
function renderDivisionBar(pool) {
  const host = document.getElementById("division-bar");
  if (!host) return;
  const col = FILTER_BY_KEY.get("division");

  const counts = new Map();
  for (const o of pool) {
    const d = col.value(o);
    counts.set(d, (counts.get(d) || 0) + 1);
  }
  // Divisions that exist on a bid somewhere, even if this pool has none.
  const seen = new Set(counts.keys());
  for (const o of loadOpps()) seen.add(col.value(o));
  const all = divisionOrder(seen);

  // The pills and the menu's Division checklist are the same set, so picking
  // in one shows up in the other.
  const selected = selectedFor("division");

  renderDivisionPills(host, {
    label: "Division",
    all,
    counts,
    selected,
    onPick: (division) => {
      const next = pickDivision(selected, all, division);
      selected.clear();
      for (const d of next) selected.add(d);
      touchColumn("division");
      render();
      updateFilterButton();
    },
  });
}

// ---------- Sorting ----------
// Click a column heading to sort by it; click again to reverse. Each column
// sorts by the value behind the cell rather than the text in it, so money
// sorts numerically and dates chronologically.

const SORT_KEYS = {
  name: (o) => (o.name || "").toLowerCase(),
  bidNumber: (o) => (o.internalBidNumber || "").toLowerCase(),
  division: (o) => (o.division || "").toLowerCase(),
  bidDue: (o) => o.bidDueDate || "",
  days: (o) => daysUntil(o.bidDueDate),
  value: oppValue,
  rank: (o) => (window.BBRankings ? BBRankings.summaryFor(o.id).avg : null),
  leadEstimator: (o) => (o.leadEstimator || "").toLowerCase(),
  status: (o) => (o.status || "").toLowerCase(),
};

// Default: soonest due first, which is what the countdown column is for.
let sortBy = "bidDue";
let sortDir = 1; // 1 ascending, -1 descending

function sortOpps(list) {
  const key = SORT_KEYS[sortBy];
  if (!key) return list;
  return [...list].sort((a, b) => {
    const x = key(a);
    const y = key(b);
    // Bids with nothing in the sorted column collect at the bottom either
    // way — a blank is not "smaller", it's just missing.
    const xEmpty = x === null || x === undefined || x === "";
    const yEmpty = y === null || y === undefined || y === "";
    if (xEmpty || yEmpty) return xEmpty && yEmpty ? 0 : xEmpty ? 1 : -1;
    if (typeof x === "number" && typeof y === "number") return (x - y) * sortDir;
    return String(x).localeCompare(String(y)) * sortDir;
  });
}

function setSort(key) {
  if (sortBy === key) sortDir = -sortDir;
  else {
    sortBy = key;
    // Text reads best A-Z; numbers and dates are usually wanted biggest or
    // soonest first, so start those the other way round.
    sortDir = key === "value" || key === "days" || key === "rank" ? -1 : 1;
  }
  markSortedHeader();
  render();
}

function markSortedHeader() {
  for (const th of document.querySelectorAll(".bids thead th[data-sort]")) {
    const active = th.dataset.sort === sortBy;
    th.classList.toggle("is-sorted", active);
    th.classList.toggle("desc", active && sortDir === -1);
    th.setAttribute(
      "aria-sort",
      active ? (sortDir === 1 ? "ascending" : "descending") : "none"
    );
  }
}

function render() {
  const opps = loadOpps();
  const query = search.value.trim().toLowerCase();

  const chip = activeChip && QUICK_FILTERS[activeChip];

  // `except` leaves one column's filter out, so the division pills can count
  // what picking each of them would give.
  const matches = (o, except) => {
    const status = o.status || "Unspecified";
    // A quick filter is an explicit request for a named set of bids, so it
    // replaces the status rules rather than being narrowed by them.
    if (chip) {
      if (!chip.match(o)) return false;
    } else if (statusFilter.size) {
      // Clicking a funnel segment is likewise an explicit "show me these",
      // so it wins over the hide list — otherwise picking Lost from the
      // funnel while Lost is hidden would return nothing and look broken.
      if (!statusFilter.has(status)) return false;
    }
    // Both of those skip the two filters that are on by default (hidden
    // statuses, the recent-year window); anything picked by hand in the
    // filter menu still applies.
    const skipDefaults = !!chip || statusFilter.size > 0;
    if (!passesColumnFilters(o, skipDefaults, except)) return false;
    if (!query) return true;
    return searchBlob(o).includes(query);
  };

  const visible = sortOpps(opps.filter((o) => matches(o)));
  lastVisibleCount = visible.length;
  // The exporter works from every bid that matched, not the page of them the
  // table draws — that is the whole point of exporting.
  lastVisible = visible;
  renderDivisionBar(opps.filter((o) => matches(o, "division")));

  // The stat strip describes every bid that matched, not just the page of
  // them the table draws — otherwise the totals would change meaning the
  // moment a filter pushed the count over the row limit.
  renderStats(visible);
  count.textContent = visible.length;

  rows.innerHTML = "";

  if (visible.length === 0) {
    empty.style.display = "block";
    empty.textContent =
      opps.length === 0
        ? "No opportunities yet — add one above."
        : "No opportunities match your search.";
    renderRowLimitNote(0, 0);
    return;
  }
  empty.style.display = "none";

  // Drawing every row of a few thousand bids costs a visible pause, and
  // nobody scrolls past the first few hundred. Sorting and filtering still
  // run over all of them, so the cap only decides what is drawn.
  const shown = visible.slice(0, ROW_LIMIT);
  renderRowLimitNote(shown.length, visible.length);

  for (const opp of shown) {
    const tr = document.createElement("tr");

    const nameTd = document.createElement("td");
    nameTd.textContent = opp.name || "—";
    // The column truncates, so keep the full name reachable on hover.
    if (opp.name) nameTd.title = opp.name;
    const mark = duplicateMark(opp);
    if (mark) nameTd.append(" ", mark);

    const numTd = document.createElement("td");
    numTd.className = "col-num";
    numTd.textContent = opp.internalBidNumber || "—";

    const divTd = document.createElement("td");
    divTd.textContent = opp.division || "—";

    const dueTd = document.createElement("td");
    dueTd.textContent = formatDueDateTime(opp.bidDueDate, opp.bidDueTime);

    const daysTd = document.createElement("td");
    if (!hasCountdown(opp)) {
      daysTd.className = "days-na"; // greyed out — the due date is next door
    } else {
      const days = daysUntil(opp.bidDueDate);
      if (days === null) {
        daysTd.textContent = "—";
      } else {
        daysTd.textContent = days;
        daysTd.className =
          days >= 10 ? "days-ok" : days >= 1 ? "days-soon" : "days-overdue";
      }
    }

    const valueTd = document.createElement("td");
    valueTd.className = "col-value";
    valueTd.textContent = currency.format(oppValue(opp));

    // Blank until somebody has been asked to rank it.
    const rankTd = document.createElement("td");
    rankTd.className = "col-rank";
    if (window.BBRankings) {
      const summary = BBRankings.summaryFor(opp.id);
      if (summary.asked.length) {
        rankTd.appendChild(BBRankings.buildRing(summary, { size: "xs" }));
      }
    }

    const pmTd = document.createElement("td");
    pmTd.className = "col-pm";
    pmTd.textContent = opp.leadEstimator || "—";
    if (opp.leadEstimator) pmTd.title = opp.leadEstimator;

    const statusTd = document.createElement("td");
    statusTd.className = "col-status";
    if (opp.status) {
      const pill = document.createElement("span");
      pill.className = `status ${statusClass(opp.status)}`;
      pill.textContent = opp.status;
      statusTd.appendChild(pill);
    } else {
      statusTd.textContent = "—";
    }

    tr.append(nameTd, numTd, divTd, dueTd, daysTd, valueTd, pmTd, statusTd, rankTd);
    tr.className = "bid-row";
    tr.addEventListener("click", () => openDetail(opp));
    rows.appendChild(tr);
  }
}

// ---------- Export ----------
// Whatever the filters, the search box and the sort currently add up to, as an
// Excel workbook or a CSV. Deliberately exports every matching bid rather than the first
// ROW_LIMIT the table draws — the row cap is there to keep the page quick to
// paint, and has nothing to do with what you asked for.

// Every company on the bid's proposal quotes — the same rule as bidToIds() —
// each named once.
function bidToNames(o) {
  const names = new Map(); // company key -> name as shown
  for (const company of bidToCompanies.get(String(o.id)) || []) {
    const name = canonicalCompany(company);
    if (name) names.set(companyKey(name), name);
  }
  return [...names.values()];
}

// [header, how to read it off a bid] — the default export.
// "Current value" is the form field of that name, not oppValue(), which
// prefers the latest proposal price.
const EXPORT_KEY_COLUMNS = [
  ["Bid number", (o) => o.internalBidNumber],
  ["Status", (o) => o.status],
  ["Division", (o) => o.division],
  ["Project name", (o) => o.name],
  ["Current value", (o) => o.budgetedProjectValue],
  ["Bid to", bidToNames],
  ["Due date", (o) => o.bidDueDate],
  ["Days until due", (o) => (hasCountdown(o) ? daysUntil(o.bidDueDate) : "")],
  ["Lead estimator", (o) => o.leadEstimator],
  ["State", (o) => o.state],
];

// The on-screen columns, in table order. These open the "every field" export.
const EXPORT_TABLE_COLUMNS = [
  ["Opportunity", (o) => o.name],
  ["Project #", (o) => o.internalBidNumber],
  ["Division", (o) => o.division],
  ["Bid due date", (o) => o.bidDueDate],
  ["Bid due time", (o) => formatTime(o.bidDueTime)],
  ["Days until due", (o) => (hasCountdown(o) ? daysUntil(o.bidDueDate) : "")],
  ["Project value", (o) => oppValue(o) || ""],
  ["Lead estimator", (o) => o.leadEstimator],
  ["Status", (o) => o.status],
  ["Ranking", (o) => {
    const avg = window.BBRankings ? BBRankings.summaryFor(o.id).avg : null;
    return avg == null ? "" : avg.toFixed(1);
  }],
];

// Everything else on the bid, appended after the columns above.
const EXPORT_EXTRA_COLUMNS = [
  ["Project manager", (o) => o.projectManager],
  ["Owner / customer", (o) => o.ownerCustomer],
  ["CM / GC", (o) => o.cm],
  ["Architect", (o) => o.architect],
  ["Engineer", (o) => o.engineer],
  ["Local unions", (o) => o.localUnions],
  ["Market segment", (o) => o.marketSegment],
  ["Industry", (o) => o.industry],
  ["Bid type", (o) => o.bidType],
  ["Delivery method", (o) => o.deliveryMethod],
  ["Requirements", (o) => o.flags],
  ["Project address", (o) => o.projectAddress],
  ["City", (o) => o.city],
  ["State", (o) => o.state],
  ["Zip code", (o) => o.zipCode],
  ["Budgeted project value", (o) => o.budgetedProjectValue],
  ["Budgeted cost", (o) => o.budgetedCost],
  ["Final price", (o) => o.finalPrice],
  ["Estimated labor hours", (o) => o.budgetedLaborHours],
  ["Estimated square footage", (o) => o.budgetedSquareFootage],
  ["Estimated project start", (o) => o.estStartDate],
  ["Estimated project end", (o) => o.estEndDate],
  ["Documents received", (o) => o.docsReceivedDate],
  ["Companies priced", (o) => quoteCompanyText.get(String(o.id)) || ""],
  ["Possible duplicate", (o) => (duplicatesFor(o).length ? "Yes" : "")],
  ["Description / notes", (o) => o.description],
];

function exportColumns(which) {
  return which === "all"
    ? EXPORT_TABLE_COLUMNS.concat(EXPORT_EXTRA_COLUMNS)
    : EXPORT_KEY_COLUMNS;
}

// One CSV cell. A value containing a comma, a quote or a newline has to be
// quoted, and any quote inside it doubled — that is the whole format.
function csvCell(value) {
  if (value == null) return "";
  const text = Array.isArray(value) ? value.join("; ") : String(value);
  return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function buildCsv(rows, columns) {
  const lines = [columns.map(([header]) => csvCell(header)).join(",")];
  for (const o of rows) {
    lines.push(columns.map(([, read]) => csvCell(read(o))).join(","));
  }
  // CRLF and a BOM: Excel opens UTF-8 as the local codepage without one, which
  // turns every accented company name into mojibake.
  return "\ufeff" + lines.join("\r\n") + "\r\n";
}

// ExcelJS is close to a megabyte, so it is only fetched the first time
// somebody asks for a workbook. Pinned, with a hash, because it handles every
// bid in the file.
const EXCELJS_URL =
  "https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js";
const EXCELJS_HASH =
  "sha384-Pqp51FUN2/qzfxZxBCtF0stpc9ONI6MYZpVqmo8m20SoaQCzf+arZvACkLkirlPz";
let excelJsLoading = null;

function loadExcelJs() {
  if (window.ExcelJS) return Promise.resolve(window.ExcelJS);
  if (!excelJsLoading) {
    excelJsLoading = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = EXCELJS_URL;
      script.integrity = EXCELJS_HASH;
      script.crossOrigin = "anonymous";
      script.onload = () => resolve(window.ExcelJS);
      script.onerror = () => {
        excelJsLoading = null; // so the next click tries again
        script.remove();
        reject(new Error("the Excel library could not be loaded"));
      };
      document.head.appendChild(script);
    });
  }
  return excelJsLoading;
}

// How a column behaves in the workbook, by header. Anything not listed is
// plain text, sized to fit what is in it.
const XLSX_COLUMN_KINDS = {
  "Current value": "money",
  "Project value": "money",
  "Budgeted project value": "money",
  "Budgeted cost": "money",
  "Final price": "money",
  "Due date": "date",
  "Bid due date": "date",
  "Estimated project start": "date",
  "Estimated project end": "date",
  "Documents received": "date",
  "Days until due": "days",
  "Estimated labor hours": "number",
  "Estimated square footage": "number",
  "Ranking": "rank",
};
const XLSX_FORMATS = {
  money: '"$"#,##0',
  date: "mm/dd/yyyy",
  days: "0",
  number: "#,##0.##",
  rank: "0.0",
};

// The status pill and countdown colours from the light theme, [text, fill].
const XLSX_STATUS_COLORS = {
  open: ["FF2F6AD6", "FFE9F0FE"],
  won: ["FF16A34A", "FFE7F5EC"],
  lost: ["FFDC2626", "FFFDECEC"],
  hold: ["FFB45309", "FFFDF0DB"],
};

// A real number or date where the column calls for one, so Excel can sort and
// total it; otherwise the text as it stands.
function xlsxValue(value, kind) {
  if (value == null || value === "") return null;
  if (kind === "date") {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
    // ExcelJS writes dates in UTC; local midnight would land on the wrong day.
    return m ? new Date(Date.UTC(+m[1], m[2] - 1, +m[3])) : String(value);
  }
  if (kind) {
    const n = Number(value);
    return Number.isFinite(n) ? n : String(value);
  }
  const text = Array.isArray(value) ? value.join("; ") : String(value);
  return text.slice(0, 32767); // the most one Excel cell can hold
}

async function buildXlsx(rows, columns) {
  const ExcelJS = await loadExcelJs();
  const book = new ExcelJS.Workbook();
  book.creator = "BidTagglia";
  const sheet = book.addWorksheet("Bids", {
    views: [{ state: "frozen", ySplit: 1, showGridLines: false }],
    pageSetup: {
      orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0,
      printTitlesRow: "1:1",
    },
  });

  const kinds = columns.map(([header]) => XLSX_COLUMN_KINDS[header]);
  const data = rows.map((o) =>
    columns.map(([, read], i) => xlsxValue(read(o), kinds[i]))
  );
  sheet.addTable({
    name: "Bids",
    ref: "A1",
    headerRow: true,
    style: { theme: "TableStyleLight1", showRowStripes: true },
    columns: columns.map(([header]) => ({ name: header, filterButton: true })),
    rows: data,
  });

  const rule = { style: "thin", color: { argb: "FFE2E6EE" } };
  const fill = (argb) => ({
    type: "pattern", pattern: "solid", fgColor: { argb },
  });

  columns.forEach(([header], i) => {
    const kind = kinds[i];
    // Wide enough for the header and its filter button, then for the longest
    // value, up to a limit past which the text wraps instead.
    let width = header.length + 7;
    for (const row of data) {
      const v = row[i];
      if (v == null) continue;
      const length =
        kind === "money" ? currency.format(v).length
        : kind === "date" ? 10
        : String(v).length;
      if (length + 4 > width) width = length + 4;
    }
    sheet.getColumn(i + 1).width = Math.min(width, 46);

    const head = sheet.getCell(1, i + 1);
    head.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FFFFFFFF" } };
    head.fill = fill("FF4D525F");
    head.alignment = {
      vertical: "middle", horizontal: kind ? "right" : "left", indent: 1,
    };

    data.forEach((row, r) => {
      const cell = sheet.getCell(r + 2, i + 1);
      cell.font = { name: "Calibri", size: 11, color: { argb: "FF2A3040" } };
      cell.border = { bottom: rule };
      cell.alignment = {
        vertical: "middle", horizontal: kind ? "right" : "left",
        indent: 1, wrapText: !kind,
      };
      if (kind) cell.numFmt = XLSX_FORMATS[kind];

      let colors = null;
      if (header === "Status" && row[i]) {
        colors = XLSX_STATUS_COLORS[statusClass(row[i])];
      } else if (kind === "days" && row[i] != null) {
        const days = row[i];
        colors = XLSX_STATUS_COLORS[days >= 10 ? "won" : days >= 1 ? "hold" : "lost"];
      }
      if (colors) {
        cell.font = { ...cell.font, bold: true, color: { argb: colors[0] } };
        cell.fill = fill(colors[1]);
      }
    });
  });
  sheet.getRow(1).height = 24;

  return book.xlsx.writeBuffer();
}

function downloadFile(content, type, filename) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoking immediately can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function exportFilename(extension) {
  const now = new Date();
  const stamp =
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-` +
    String(now.getDate()).padStart(2, "0");
  return `battag-bids-${stamp}.${extension}`;
}

// A plain-English recap of what is about to be exported, so nobody has to
// guess whether the filters came with it.
function exportScopeNote() {
  const bits = [];
  if (activeChip && QUICK_FILTERS[activeChip]) {
    bits.push(`the "${QUICK_FILTERS[activeChip].label}" filter`);
  }
  if (statusFilter.size) bits.push(`the funnel (${[...statusFilter].join(", ")})`);
  const n = activeFilterCount();
  if (n) bits.push(`${n} column filter${n === 1 ? "" : "s"}`);
  const query = search.value.trim();
  if (query) bits.push(`the search for "${query}"`);
  if (!bits.length) return "No filters are on — this is every bid currently loaded.";
  return "Includes " + bits.join(", ") + ".";
}

function openExport() {
  const modal = document.getElementById("export-modal");
  if (!modal) return;
  const total = lastVisible.length;

  document.getElementById("export-count").textContent =
    `${total.toLocaleString()} bid${total === 1 ? "" : "s"} match what is on ` +
    "screen right now.";

  // The thing people get caught out by: the table stops drawing at ROW_LIMIT.
  const warn = document.getElementById("export-warn");
  if (total > ROW_LIMIT) {
    warn.hidden = false;
    warn.textContent =
      `The table only shows the first ${ROW_LIMIT.toLocaleString()} of these — ` +
      `the export is not capped and will contain all ${total.toLocaleString()}.`;
  } else {
    warn.hidden = true;
  }

  // Earlier years arrive in the background; exporting before they land would
  // quietly produce a short file.
  const note = document.getElementById("export-note");
  note.textContent = historyLoaded
    ? exportScopeNote()
    : `${exportScopeNote()} Bids due before ${RECENT_YEAR_FROM} are still ` +
      "loading — wait a moment if you need them.";

  document.getElementById("export-go").disabled = total === 0;
  modal.hidden = false;
}

function closeExport() {
  const modal = document.getElementById("export-modal");
  if (modal) modal.hidden = true;
}

async function runExport() {
  const picked = document.querySelector('input[name="export-cols"]:checked');
  const rows = lastVisible;
  if (!rows.length) return;
  const columns = exportColumns(picked ? picked.value : "key");
  const format = document.querySelector('input[name="export-format"]:checked');

  if (format && format.value === "csv") {
    downloadFile(
      buildCsv(rows, columns), "text/csv;charset=utf-8", exportFilename("csv")
    );
  } else {
    const button = document.getElementById("export-go");
    button.disabled = true;
    button.textContent = "Preparing…";
    try {
      downloadFile(
        await buildXlsx(rows, columns),
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        exportFilename("xlsx")
      );
    } catch (error) {
      toastError(
        `Could not make the Excel file: ${error.message}. Try again, or choose CSV.`
      );
      return;
    } finally {
      button.disabled = false;
      button.textContent = "Download";
    }
  }
  closeExport();
  toastOk(`Exported ${rows.length.toLocaleString()} bids`);
}

{
  const modal = document.getElementById("export-modal");
  document.getElementById("export-opps")?.addEventListener("click", openExport);
  document.getElementById("export-close")?.addEventListener("click", closeExport);
  document.getElementById("export-cancel")?.addEventListener("click", closeExport);
  document.getElementById("export-go")?.addEventListener("click", runExport);
  modal?.addEventListener("click", (e) => {
    if (e.target === modal) closeExport();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && modal && !modal.hidden) closeExport();
  });
}

// ---------- Top-level views (nav tabs) ----------
// Each .nav-tab has data-view="x" and shows the matching #view-x section.
// Other scripts register work to run when their view is opened.

const VIEW_HOOKS = {};

function onViewOpen(view, fn) {
  VIEW_HOOKS[view] = fn;
}

function showView(view) {
  for (const tab of document.querySelectorAll(".nav-tab")) {
    tab.classList.toggle("active", tab.dataset.view === view);
  }
  for (const section of document.querySelectorAll("main .view")) {
    section.hidden = section.id !== `view-${view}`;
  }
  // These read across the whole history, not just the recent window the table
  // starts with — the calendar included, or paging back a year shows an empty
  // month.
  if (view === "reports" || view === "companies" || view === "calendar") {
    loadHistoryNow();
  }
  // Every hook loads data. None of them run for someone the invite list turned
  // away, even if they've forced the hidden page back into view — the tabs
  // then show nothing, because nothing was ever fetched.
  if (VIEW_HOOKS[view] && BBAccess.granted) VIEW_HOOKS[view]();
}

// Re-run whichever view is open (after the data behind it changed).
function refreshActiveView() {
  const tab = document.querySelector(".nav-tab.active");
  const hook = tab && VIEW_HOOKS[tab.dataset.view];
  if (hook) hook();
}

for (const tab of document.querySelectorAll(".nav-tab")) {
  tab.addEventListener("click", () => showView(tab.dataset.view));
}

// ---------- Charts ----------

// Chart.js defaults to near-black text and light grid lines, both of which
// disappear on a dark ground. Read the current theme's tokens instead so the
// charts follow it. Called before every chart is built.
function applyChartTheme() {
  if (typeof Chart === "undefined") return;
  const css = getComputedStyle(document.documentElement);
  Chart.defaults.color = css.getPropertyValue("--muted").trim();
  Chart.defaults.borderColor = css.getPropertyValue("--grid").trim();
  Chart.defaults.font.family = css.getPropertyValue("--sans").trim();
}

function renderCharts(opps) {
  renderFunnel(opps);
  applyChartTheme();
  if (typeof Chart !== "undefined") renderEstimatorChart(opps);
}

// Statuses picked by clicking funnel segments. Empty = show everything.
const statusFilter = new Set();

function toggleStatusFilter(status) {
  if (statusFilter.has(status)) statusFilter.delete(status);
  else statusFilter.add(status);
  renderFunnel(loadOpps());
  render();
}

function clearStatusFilter() {
  statusFilter.clear();
  renderFunnel(loadOpps());
  render();
}

// The "showing X, Y · Clear" line under the funnel.
function renderFunnelFilter() {
  const bar = document.getElementById("funnel-filter");
  if (!bar) return;
  bar.hidden = statusFilter.size === 0;
  if (bar.hidden) {
    bar.innerHTML = "";
    return;
  }
  bar.innerHTML = "";
  const label = document.createElement("span");
  label.textContent = `Showing ${[...statusFilter].join(", ")}`;
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "funnel-clear";
  clear.textContent = "Clear";
  clear.addEventListener("click", clearStatusFilter);
  bar.append(label, clear);
}

// Bid pipeline funnel: one segment per status, sized by total project value.
// Always drawn from every bid — the segments are the filter control, so they
// can't disappear when you pick one. Selected segments are outlined and the
// rest dim.
function renderFunnel(opps) {
  const el = document.getElementById("funnel");
  if (!el) return;
  renderFunnelFilter();

  const totals = {};
  for (const o of opps) {
    const v = oppValue(o);
    if (v <= 0) continue;
    const s = o.status || "Unspecified";
    totals[s] = (totals[s] || 0) + v;
  }

  const segs = Object.entries(totals)
    .map(([status, value]) => ({ status, value }))
    .sort((a, b) => b.value - a.value);

  if (!segs.length) {
    el.innerHTML = '<div class="chart-empty">No pipeline data yet.</div>';
    return;
  }

  const n = segs.length;
  const max = segs[0].value;
  const minW = 16; // smallest segment width (%)
  const gap = 1.4;
  const segH = 100 / n;
  const widthPct = (v) => minW + (100 - minW) * (v / max);

  const filtering = statusFilter.size > 0;

  let polys = "";
  let labels = "";
  segs.forEach((seg, i) => {
    const topW = widthPct(seg.value);
    const botW = i < n - 1 ? widthPct(segs[i + 1].value) : topW;
    const y0 = i * segH + gap / 2;
    const y1 = (i + 1) * segH - gap / 2;
    const color = STATUS_COLORS[seg.status] || "#94a3b8";
    const picked = statusFilter.has(seg.status);
    const cls =
      "funnel-seg" + (picked ? " is-picked" : filtering ? " is-dim" : "");
    const verb = picked ? "Remove" : "Filter by";
    polys +=
      `<polygon class="${cls}" data-status="${escAttr(seg.status)}" ` +
      `points="${(100 - topW) / 2},${y0} ${(100 + topW) / 2},${y0} ` +
      `${(100 + botW) / 2},${y1} ${(100 - botW) / 2},${y1}" fill="${color}">` +
      `<title>${escAttr(seg.status)}: ${currency.format(seg.value)} — click to ` +
      `${verb.toLowerCase()}</title></polygon>`;
    const top = ((i + 0.5) / n) * 100;
    labels +=
      `<div class="funnel-label${picked ? " is-picked" : filtering ? " is-dim" : ""}" ` +
      `style="top:${top}%">${escAttr(seg.status)} · ${currency.format(seg.value)}</div>`;
  });

  el.innerHTML =
    `<svg viewBox="0 0 100 100" preserveAspectRatio="none">${polys}</svg>` +
    `<div class="funnel-labels">${labels}</div>`;

  for (const poly of el.querySelectorAll(".funnel-seg")) {
    poly.addEventListener("click", () => toggleStatusFilter(poly.dataset.status));
  }
}

// Statuses are free text on the way in, so they can't go straight into markup.
function escAttr(value) {
  return String(value ?? "").replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

// Line chart: # of active opportunities per lead estimator.
function renderEstimatorChart(opps) {
  const canvas = document.getElementById("estimatorChart");
  if (!canvas) return;
  const body = canvas.parentElement;

  // Former employees, ticked off the graphs on the Users tab. Their bids are
  // still in every report, the Overdue one included — what this stops is a
  // name that left two years ago sitting at the top of the chart as though it
  // were live work.
  const hidden = window.BBUsers ? BBUsers.hiddenFromCharts() : new Set();

  const counts = {};
  for (const o of opps) {
    if (!isActive(o)) continue;
    const e = (o.leadEstimator || "").trim();
    if (!e || hidden.has(e.toLowerCase())) continue;
    counts[e] = (counts[e] || 0) + 1;
  }
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const labels = entries.map((e) => e[0]);
  const data = entries.map((e) => e[1]);

  let emptyEl = body.querySelector(".chart-empty");
  if (estimatorChart) estimatorChart.destroy();

  if (!labels.length) {
    canvas.style.display = "none";
    if (!emptyEl) {
      emptyEl = document.createElement("div");
      emptyEl.className = "chart-empty";
      emptyEl.textContent = "No active bids yet.";
      body.appendChild(emptyEl);
    }
    return;
  }
  canvas.style.display = "";
  if (emptyEl) emptyEl.remove();

  estimatorChart = new Chart(canvas, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Active opportunities",
          data,
          borderColor: "#2563eb",
          backgroundColor: "rgba(37,99,235,0.12)",
          fill: true,
          tension: 0.35,
          pointRadius: 4,
          pointBackgroundColor: "#2563eb",
          pointHoverRadius: 6,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        y: {
          beginAtZero: true,
          ticks: { precision: 0, stepSize: 1 },
          title: { display: true, text: "# of active opportunities" },
        },
        x: {
          title: { display: true, text: "Lead estimator" },
          ticks: { maxRotation: 60, minRotation: 30, autoSkip: false, font: { size: 10 } },
        },
      },
    },
  });
}

// ---------- Form field builders ----------

const modal = document.getElementById("modal");
const oppForm = document.getElementById("opp-form");

function fillDatalist(id, options) {
  const dl = document.getElementById(id);
  dl.innerHTML = "";
  for (const opt of options) {
    const o = document.createElement("option");
    o.value = opt;
    dl.appendChild(o);
  }
}

function fillSelect(id, options) {
  const sel = document.getElementById(id);
  sel.innerHTML = "";
  const blank = document.createElement("option");
  blank.value = "";
  blank.textContent = "—";
  sel.appendChild(blank);
  for (const opt of options) {
    const o = document.createElement("option");
    o.value = opt;
    o.textContent = opt;
    sel.appendChild(o);
  }
}

function fillCheckgroup(id, options) {
  const cg = document.getElementById(id);
  cg.innerHTML = "";
  for (const opt of options) {
    const label = document.createElement("label");
    label.className = "check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = opt;
    const span = document.createElement("span");
    span.textContent = opt;
    label.append(cb, span);
    cg.appendChild(label);
  }
}

// Searchable multi-select combobox: a text field that filters a dropdown of
// checkbox options; checking adds it as a chip. Stores the selection on the
// container so readForm() can pull it via container._getSelected().
// onChange (optional) fires whenever the selection changes.
function buildMultiCombo(container, options, preselected, onChange) {
  container.innerHTML = "";
  const selected = new Set(Array.isArray(preselected) ? preselected : []);
  const changed = () => onChange && onChange([...selected]);

  const control = document.createElement("div");
  control.className = "mc-control";
  const chips = document.createElement("span");
  chips.className = "mc-chips";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "mc-input";
  input.placeholder = "Search…";
  control.append(chips, input);

  const panel = document.createElement("div");
  panel.className = "mc-panel";
  panel.hidden = true;

  container.append(control, panel);

  function renderChips() {
    chips.innerHTML = "";
    for (const v of selected) {
      const chip = document.createElement("span");
      chip.className = "mc-chip";
      chip.textContent = v;
      const x = document.createElement("button");
      x.type = "button";
      x.className = "mc-chip-x";
      x.textContent = "✕";
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        selected.delete(v);
        renderChips();
        if (!panel.hidden) renderPanel();
        changed();
      });
      chip.appendChild(x);
      chips.appendChild(chip);
    }
  }

  function renderPanel() {
    const q = input.value.trim().toLowerCase();
    panel.innerHTML = "";
    const matches = options.filter((o) => o.toLowerCase().includes(q));
    if (!matches.length) {
      const none = document.createElement("div");
      none.className = "mc-none";
      none.textContent = "No matches";
      panel.appendChild(none);
      return;
    }
    for (const o of matches) {
      const row = document.createElement("label");
      row.className = "mc-option";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = selected.has(o);
      cb.addEventListener("change", () => {
        if (cb.checked) selected.add(o);
        else selected.delete(o);
        renderChips();
        changed();
      });
      const span = document.createElement("span");
      span.textContent = o;
      row.append(cb, span);
      panel.appendChild(row);
    }
  }

  function open() {
    panel.hidden = false;
    renderPanel();
  }
  function close() {
    panel.hidden = true;
  }

  control.addEventListener("click", () => {
    input.focus();
    open();
  });
  input.addEventListener("input", open);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      close();
      input.blur();
    }
  });
  document.addEventListener("click", (e) => {
    if (!container.contains(e.target)) close();
  });

  container._getSelected = () => [...selected];
  renderChips();
}

// Multi-select combobox with free entry: chips for chosen values, a text
// field that filters suggestions (previous entries) and lets you add any new
// value (click the "Add" row or press Enter). Selection on container._getSelected().
function buildMultiEntry(container, suggestions, preselected) {
  container.innerHTML = "";
  const selected = new Set(Array.isArray(preselected) ? preselected : []);
  const opts = Array.isArray(suggestions) ? suggestions : [];

  const control = document.createElement("div");
  control.className = "mc-control";
  const chips = document.createElement("span");
  chips.className = "mc-chips";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "mc-input";
  input.placeholder = "Select or add new…";
  input.autocomplete = "off";
  control.append(chips, input);

  const panel = document.createElement("div");
  panel.className = "mc-panel";
  panel.hidden = true;

  container.append(control, panel);

  function renderChips() {
    chips.innerHTML = "";
    for (const v of selected) {
      const chip = document.createElement("span");
      chip.className = "mc-chip";
      chip.textContent = v;
      const x = document.createElement("button");
      x.type = "button";
      x.className = "mc-chip-x";
      x.textContent = "✕";
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        selected.delete(v);
        renderChips();
        if (!panel.hidden) renderPanel();
      });
      chip.appendChild(x);
      chips.appendChild(chip);
    }
  }

  function add(value) {
    const v = value.trim();
    if (!v) return;
    selected.add(v);
    input.value = "";
    renderChips();
    renderPanel();
    input.focus();
  }

  function renderPanel() {
    const q = input.value.trim();
    const ql = q.toLowerCase();
    panel.innerHTML = "";

    // "Add new" row when the typed value isn't already an option/selection.
    const existing = new Set([...opts, ...selected].map((s) => s.toLowerCase()));
    if (q && !existing.has(ql)) {
      const addRow = document.createElement("div");
      addRow.className = "mc-option mc-add";
      addRow.textContent = `Add “${q}”`;
      addRow.addEventListener("mousedown", (e) => {
        e.preventDefault();
        add(q);
      });
      panel.appendChild(addRow);
    }

    for (const o of opts) {
      if (selected.has(o) || !o.toLowerCase().includes(ql)) continue;
      const row = document.createElement("div");
      row.className = "mc-option";
      row.textContent = o;
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        add(o);
      });
      panel.appendChild(row);
    }

    if (!panel.children.length) {
      const none = document.createElement("div");
      none.className = "mc-none";
      none.textContent = "Type to add…";
      panel.appendChild(none);
    }
  }

  function open() {
    panel.hidden = false;
    renderPanel();
  }
  function close() {
    panel.hidden = true;
  }

  control.addEventListener("click", () => {
    input.focus();
    open();
  });
  input.addEventListener("input", open);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      add(input.value);
    } else if (e.key === "Escape") {
      close();
      input.blur();
    }
  });
  document.addEventListener("click", (e) => {
    if (!container.contains(e.target)) close();
  });

  container._getSelected = () => [...selected];
  renderChips();
}

// Custom single-select time picker: a styled combobox with two columns —
// hours on the left, quarter-hour minutes on the right. The text input is
// free-form (any time can still be typed); clicking composes "HH:MM" (24h).
// Creates the #f-due-time input that readForm() reads.
function buildTimeCombo(container) {
  container.innerHTML = "";

  const control = document.createElement("div");
  control.className = "mc-control";
  const input = document.createElement("input");
  input.type = "text";
  input.id = "f-due-time";
  input.className = "mc-input";
  input.placeholder = "Select or type…";
  input.autocomplete = "off";
  control.appendChild(input);

  const panel = document.createElement("div");
  panel.className = "mc-panel tc-panel";
  panel.hidden = true;

  container.append(control, panel);

  let selH = null; // 0..23
  let selM = "00"; // "00" | "15" | "30" | "45"

  function parseInput() {
    const m = input.value.trim().match(/^(\d{1,2}):(\d{2})/);
    if (!m) return;
    const h = Number(m[1]);
    if (h >= 0 && h <= 23) selH = h;
    if (["00", "15", "30", "45"].includes(m[2])) selM = m[2];
  }

  function compose() {
    if (selH == null) return;
    input.value = `${String(selH).padStart(2, "0")}:${selM}`;
  }

  function hourLabel(h) {
    return String(h).padStart(2, "0");
  }

  function renderPanel() {
    parseInput();
    panel.innerHTML = "";
    const cols = document.createElement("div");
    cols.className = "tc-cols";

    const hours = document.createElement("div");
    hours.className = "tc-col tc-hours";
    for (let h = 0; h < 24; h++) {
      const row = document.createElement("div");
      row.className = "tc-opt" + (selH === h ? " is-sel" : "");
      row.textContent = hourLabel(h);
      row.addEventListener("mousedown", (e) => {
        e.preventDefault(); // keep focus; avoid blur-close race
        selH = h;
        compose();
        renderPanel();
        input.focus();
      });
      hours.appendChild(row);
    }

    const mins = document.createElement("div");
    mins.className = "tc-col tc-mins";
    for (const mm of ["00", "15", "30", "45"]) {
      const row = document.createElement("div");
      row.className = "tc-opt" + (selM === mm ? " is-sel" : "");
      row.textContent = ":" + mm;
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        selM = mm;
        if (selH == null) selH = 12; // default to noon if minute picked first
        compose();
        close();
        input.blur();
      });
      mins.appendChild(row);
    }

    cols.append(hours, mins);
    panel.appendChild(cols);
  }

  function open() {
    panel.hidden = false;
    renderPanel();
  }
  function close() {
    panel.hidden = true;
  }

  control.addEventListener("click", () => {
    input.focus();
    open();
  });
  input.addEventListener("focus", open);
  input.addEventListener("input", open);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      close();
      input.blur();
    }
  });
  document.addEventListener("click", (e) => {
    if (!container.contains(e.target)) close();
  });
}

// Statuses that require a reason written in the Description field.
const REASON_REQUIRED_STATUSES = ["No Bid", "Cancelled"];

function reasonRequired() {
  return REASON_REQUIRED_STATUSES.includes(val("f-status"));
}

// Show/hide the red "reason required" note under Description based on status.
function updateReasonMsg() {
  document.getElementById("reason-msg").hidden = !reasonRequired();
}

// Where a bid starts: it's been received and not yet worked. Bidding is set
// for you when the first price goes out (see updatePricingStatus).
// Where a new bid starts. Bidding, not the first stage — by the time someone
// is typing a bid into the tracker it is already being worked.
const DEFAULT_STATUS = "Bidding";

// The signed-in person, spelled the way the bids already spell them.
//
// Sign-in hands back a display name from Entra, which need not match what the
// estimator list uses — "Rossi, Tre" against "Tre Rossi", say. Writing the
// Entra spelling straight onto a bid is how one person ends up as two
// estimators on the Users tab and in every report, which is exactly the mess
// the name merges had to clean up. So match it to a name already in use and
// take that spelling; only fall back to the raw one if nothing matches.
function currentEstimatorName() {
  const raw = ((BBAccess.account && BBAccess.account.name) || "").trim();
  if (!raw) return "";

  const norm = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const want = norm(raw);
  if (!want) return raw;

  for (const name of FIELD_LISTS.leadEstimator) {
    if (norm(name) === want) return name;
  }
  // Not on the configured list — someone may still have bids under it.
  for (const o of loadOpps()) {
    const name = (o.leadEstimator || "").trim();
    if (name && norm(name) === want) return name;
  }
  return raw;
}

function buildForm(opp) {
  // Dropdowns
  fillSelect("f-division", FIELD_LISTS.division);
  fillSelect("f-status", FIELD_LISTS.opportunityStatus);
  // A new bid starts at DEFAULT_STATUS rather than blank, and with whoever is
  // writing it down as the lead estimator — that is who it belongs to until
  // somebody says otherwise. Both are editable; an existing bid is filled in
  // by populateForm() straight after this.
  if (!opp) {
    document.getElementById("f-status").value = DEFAULT_STATUS;
    document.getElementById("f-lead-estimator").value = currentEstimatorName();
  }
  fillSelect("f-bid-type", FIELD_LISTS.bidType);
  fillSelect("f-delivery-method", FIELD_LISTS.deliveryMethod);
  fillSelect("f-state", STATES);

  // Searchable comboboxes (single, select-or-add-new)
  fillDatalist("dl-pm", FIELD_LISTS.projectManager);
  fillDatalist("dl-lead-estimator", FIELD_LISTS.leadEstimator);
  fillDatalist("dl-industry", FIELD_LISTS.industry);
  fillDatalist("dl-market-segment", FIELD_LISTS.marketSegment);

  // Comboboxes that learn from previous entries
  for (const [key, id] of PREV_COMBOS) fillDatalist(id, distinctPrev(key));

  // Searchable multi-combobox (multi) — seeded from the opp when editing
  buildMultiCombo(
    document.getElementById("mc-local-unions"),
    FIELD_LISTS.localUnions,
    opp && opp.localUnions
  );

  // Multi-select free-entry comboboxes (chips + add new)
  buildMultiEntry(document.getElementById("mc-cm"), distinctPrev("cm"), opp && opp.cm);

  // Custom time picker (hours | quarter-hour minutes)
  buildTimeCombo(document.getElementById("tc-due-time"));

  updateReasonMsg();
}

document.getElementById("f-status").addEventListener("change", updateReasonMsg);

// The workload note depends on both fields, so watch each of them.
for (const id of ["f-lead-estimator", "f-due-date"]) {
  const el = document.getElementById(id);
  if (el) {
    el.addEventListener("input", updateWorkloadNote);
    el.addEventListener("change", updateWorkloadNote);
  }
}

// ---------- Modal ----------

// The opportunity currently being edited (null = creating a new one).
let editingId = null;

// Simple inputs/selects/datalists keyed by element id -> opp field.
const SIMPLE_FIELDS = {
  "f-name": "name",
  "f-due-date": "bidDueDate",
  "f-due-time": "bidDueTime",
  "f-division": "division",
  "f-internal-number": "internalBidNumber",
  "f-pm": "projectManager",
  "f-status": "status",
  "f-lead-estimator": "leadEstimator",
  "f-owner": "ownerCustomer",
  "f-architect": "architect",
  "f-engineer": "engineer",
  "f-market-segment": "marketSegment",
  "f-industry": "industry",
  "f-bid-type": "bidType",
  "f-delivery-method": "deliveryMethod",
  "f-description": "description",
  "f-address": "projectAddress",
  "f-city": "city",
  "f-zip": "zipCode",
  "f-state": "state",
  "f-proj-value": "budgetedProjectValue",
  "f-cost": "budgetedCost",
  "f-final-price": "finalPrice",
  "f-labor-hours": "budgetedLaborHours",
  "f-sqft": "budgetedSquareFootage",
  "f-start-date": "estStartDate",
  "f-end-date": "estEndDate",
  "f-docs-date": "docsReceivedDate",
};

// Fill the form fields from an existing opportunity (combos/time are seeded by
// buildForm; this handles the simple inputs and the requirement checkboxes).
function populateForm(opp) {
  for (const [id, key] of Object.entries(SIMPLE_FIELDS)) {
    const v = opp[key];
    document.getElementById(id).value = v == null ? "" : v;
  }
  const flags = Array.isArray(opp.flags) ? opp.flags : [];
  for (const cb of document.querySelectorAll("#cg-flags input")) {
    cb.checked = flags.includes(cb.value);
  }
  updateReasonMsg();
}

function openModal(opp) {
  oppForm.reset();
  editingId = opp && opp.id != null ? opp.id : null;
  buildForm(opp);
  if (opp) populateForm(opp);
  setupBidTo(opp);
  clearFormErrors();

  document.getElementById("modal-title").textContent = editingId
    ? "Edit Opportunity"
    : "New Opportunity";
  document.getElementById("modal-submit").textContent = editingId
    ? "Update opportunity"
    : "Save opportunity";
  // Deleting only makes sense for a bid that's already saved.
  document.getElementById("modal-delete").hidden = editingId == null;

  updateWorkloadNote();
  modal.hidden = false;
  document.getElementById("f-name").focus();
}

function closeModal() {
  modal.hidden = true;
}

document.getElementById("new-opp").addEventListener("click", () => openModal());
document.getElementById("modal-close").addEventListener("click", closeModal);
document.getElementById("modal-cancel").addEventListener("click", closeModal);

document.getElementById("modal-delete").addEventListener("click", async () => {
  if (editingId == null) return;
  const label = val("f-name") || "this bid";
  if (!confirm(`Delete “${label}”? This also removes its pricing quotes and project team, and can't be undone.`)) {
    return;
  }
  const id = editingId;
  closeModal();
  await deleteOpp(id);
});
modal.addEventListener("click", (e) => {
  if (e.target === modal) closeModal();
});

// ---------- Bid To (on the form) ----------
// The company a bid goes to is a proposal quote, not a field on the bid, but
// it is required — so a new bid is written down with its proposal. Only the
// company is needed; the price can follow on the Pricing tab. An existing bid
// that already has a proposal doesn't show this: its proposals are edited on
// the Pricing tab like any other.

const bidToSection = document.getElementById("bid-to-section");
const bidToRows = document.getElementById("bt-rows");

function addBidToRow() {
  const row = document.createElement("div");
  row.className = "bt-row";
  row.innerHTML =
    `<input type="text" class="bt-company" list="dl-quote-company" ` +
    `autocomplete="off" placeholder="Company — search or add new…" ` +
    `aria-label="Company bid to" />` +
    `<div class="input-prefix bt-price"><span>$</span>` +
    `<input type="number" min="0" step="0.01" placeholder="Price (optional)" ` +
    `aria-label="Price" /></div>` +
    `<button type="button" class="bt-remove" title="Remove">✕</button>`;
  row.querySelector(".bt-remove").addEventListener("click", () => {
    row.remove();
    syncBidToRemove();
  });
  bidToRows.appendChild(row);
  syncBidToRemove();
  return row;
}

// The last row can't be removed — there has to be somewhere to type.
function syncBidToRemove() {
  const rows = bidToRows.querySelectorAll(".bt-row");
  for (const r of rows) r.querySelector(".bt-remove").hidden = rows.length === 1;
}

function setupBidTo(opp) {
  const needed = !opp || !bidToIds().has(String(opp.id));
  bidToSection.hidden = !needed;
  bidToRows.innerHTML = "";
  if (!needed) return;
  fillDatalist("dl-quote-company", knownCompanies());
  addBidToRow();
}

document.getElementById("bt-add").addEventListener("click", () => {
  addBidToRow().querySelector(".bt-company").focus();
});

// [{ company, price }] for every row with a company in it.
function readBidTo() {
  if (bidToSection.hidden) return [];
  const out = [];
  for (const row of bidToRows.querySelectorAll(".bt-row")) {
    // Reuse the existing spelling when this company has been bid before.
    const company = canonicalCompany(row.querySelector(".bt-company").value);
    if (!company) continue;
    const raw = row.querySelector(".bt-price input").value;
    const price = raw === "" ? null : Number(raw);
    out.push({ company, price: Number.isFinite(price) ? price : null });
  }
  return out;
}

// ---------- Required-field check ----------

function clearFormErrors() {
  document.getElementById("form-error").hidden = true;
  for (const el of oppForm.querySelectorAll(".is-invalid")) {
    el.classList.remove("is-invalid");
  }
}

// The required fields the form still has empty, as REQUIRED_FIELDS entries.
function missingOnForm(opp, bidTo) {
  return REQUIRED_FIELDS.filter((f) =>
    f.key === "bidTo"
      ? !bidToSection.hidden && !bidTo.length
      : fieldMissing(opp, f.key)
  );
}

function showFormErrors(missing) {
  clearFormErrors();
  for (const f of missing) {
    const el = document.getElementById(f.input);
    const box = f.key === "bidTo" ? bidToSection : el && el.closest(".field");
    if (box) box.classList.add("is-invalid");
  }
  const note = document.getElementById("form-error");
  note.textContent =
    "Still required: " + missing.map((f) => f.label).join(", ") + ".";
  note.hidden = false;

  const first = document.getElementById(missing[0].input);
  const target =
    missing[0].key === "bidTo" ? bidToRows.querySelector(".bt-company") : first;
  if (target) {
    target.scrollIntoView({ block: "center", behavior: "smooth" });
    target.focus({ preventScroll: true });
  }
}

// Filling a field in takes its warning away straight off, rather than on the
// next save.
for (const type of ["input", "change"]) {
  oppForm.addEventListener(type, (e) => {
    const box = e.target.closest(".field, #bid-to-section");
    if (box && box.classList.contains("is-invalid")) {
      box.classList.remove("is-invalid");
    }
    if (!oppForm.querySelector(".is-invalid")) {
      document.getElementById("form-error").hidden = true;
    }
  });
}

// ---------- Detail view ----------

const detailModal = document.getElementById("detail-modal");
let detailOpp = null;

function fmtMoney(v) {
  return v == null || v === "" ? "—" : currency.format(Number(v) || 0);
}
function fmtNum(v) {
  return v == null || v === "" ? "—" : Number(v).toLocaleString();
}
function fmtList(v) {
  return Array.isArray(v) && v.length ? v.join(", ") : "—";
}
function fmtText(v) {
  return v == null || String(v).trim() === "" ? "—" : String(v);
}

// Detail layout: sections of [label, value] rows derived from the opp.
function detailSections(o) {
  return [
    ["General", [
      ["Opportunity name", fmtText(o.name)],
      ["Bid due", formatDueDateTime(o.bidDueDate, o.bidDueTime)],
      ["Division", fmtText(o.division)],
      ["Project manager", fmtText(o.projectManager)],
      ["Lead estimator", fmtText(o.leadEstimator)],
      ["Opportunity status", fmtText(o.status)],
      ["Internal bid number", fmtText(o.internalBidNumber)],
    ]],
    ["Project Team", [
      ["Owner / customer", fmtText(o.ownerCustomer)],
      ["CM / GC", fmtList(o.cm)],
      ["Architect", fmtText(o.architect)],
      ["Engineer", fmtText(o.engineer)],
      ["Local unions", fmtList(o.localUnions)],
    ]],
    ["Classification", [
      ["Market segment", fmtText(o.marketSegment)],
      ["Industry", fmtText(o.industry)],
      ["Bid type", fmtText(o.bidType)],
      ["Delivery method", fmtText(o.deliveryMethod)],
    ]],
    ["Requirements", [
      ["Requirements", fmtList(o.flags)],
      ["Description / Notes", fmtText(o.description)],
    ]],
    ["Location", [
      ["Project address", fmtText(o.projectAddress)],
      ["City", fmtText(o.city)],
      ["Zip code", fmtText(o.zipCode)],
      ["State", fmtText(o.state)],
    ]],
    ["Budget & Schedule", [
      ["Budgeted project value", fmtMoney(o.budgetedProjectValue)],
      ["Budgeted cost", fmtMoney(o.budgetedCost)],
      ["Final price", fmtMoney(o.finalPrice)],
      ["Estimated labor hours", fmtNum(o.budgetedLaborHours)],
      ["Estimated square footage", fmtNum(o.budgetedSquareFootage)],
      ["Estimated project start", formatDate(o.estStartDate)],
      ["Estimated project end", formatDate(o.estEndDate)],
      ["Documents received", formatDate(o.docsReceivedDate)],
    ]],
  ];
}

// ----- Opportunity tab (read-only fields + Edit) -----

// ---------- Status stepper ----------
// The pipeline a bid actually walks, in order. Clicking a stage moves the bid
// there — forward to advance it, back if it was moved by mistake.
//
// The outcomes below are off-ramps rather than stages: a bid leaves the
// pipeline into one of them from wherever it happens to be.

const STATUS_FLOW = ["Future Opportunity", "Budgeting", "Bidding", "Pending"];
const STATUS_OUTCOMES = ["Won", "Lost", "No Bid", "On Hold (Bid)", "Cancelled"];

async function setOppStatus(o, status) {
  if (!o || o.status === status) return;
  const previous = o.status;

  const { error } = await sb
    .from(SUPABASE_TABLE)
    .update({ status })
    .eq("id", o.id);
  if (error) {
    toastError("Could not change the status: " + error.message);
    return;
  }

  o.status = status;
  // Keep the cached row in step so the table and charts agree without a
  // full reload.
  const cached = oppsCache.find((x) => String(x.id) === String(o.id));
  if (cached) cached.status = status;
  clearSearchCache();

  renderDetail(o);
  render();
  renderCharts(oppsCache);
  renderChips();

  toastUndo(`Moved to ${status}`, async () => {
    const { error: err } = await sb
      .from(SUPABASE_TABLE)
      .update({ status: previous })
      .eq("id", o.id);
    if (err) {
      toastError("Could not undo: " + err.message);
      return;
    }
    o.status = previous;
    if (cached) cached.status = previous;
    renderDetail(o);
    render();
    renderCharts(oppsCache);
    renderChips();
  });
}

// The asterisk in the table says "look at this"; this says what to look at,
// with a way straight to the other bid.
function renderDuplicateNote(o, mount) {
  const others = duplicatesFor(o);
  if (!others.length) return;

  const box = document.createElement("div");
  box.className = "dupe-note";

  const head = document.createElement("div");
  head.className = "dupe-note-head";
  head.innerHTML = '<span class="dupe-mark">*</span>';
  const text = document.createElement("span");
  text.textContent =
    `Looks like ${others.length} other bid${others.length === 1 ? "" : "s"} ` +
    "already on file — same project number within the same division, or the " +
    "same name with the same due date or owner.";
  head.appendChild(text);
  box.appendChild(head);

  const list = document.createElement("div");
  list.className = "dupe-list";
  for (const other of others.slice(0, 6)) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "dupe-link";
    const name = document.createElement("span");
    name.className = "dupe-link-name";
    name.textContent = other.name || "Untitled";
    const when = document.createElement("span");
    when.className = "dupe-link-when";
    when.textContent = other.bidDueDate ? formatDate(other.bidDueDate) : "no due date";
    b.append(name, when);
    if (other.status) {
      const pill = document.createElement("span");
      pill.className = `status ${statusClass(other.status)}`;
      pill.textContent = other.status;
      b.appendChild(pill);
    }
    b.addEventListener("click", () => openDetail(other));
    list.appendChild(b);
  }
  if (others.length > 6) {
    const more = document.createElement("div");
    more.className = "crec-more";
    more.textContent = `+ ${others.length - 6} more`;
    list.appendChild(more);
  }
  box.appendChild(list);
  mount.appendChild(box);
}

function renderStatusStepper(o, mount) {
  const wrap = document.createElement("div");
  wrap.className = "opp-status";

  const current = o.status || "";
  const inFlow = STATUS_FLOW.indexOf(current);

  const steps = document.createElement("div");
  steps.className = "opp-steps";
  STATUS_FLOW.forEach((stage, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "opp-step";
    if (stage === current) b.classList.add("is-here");
    // Everything before the current stage reads as done — but only when the
    // bid is actually somewhere on this path.
    else if (inFlow > -1 && i < inFlow) b.classList.add("is-done");
    b.textContent = stage;
    b.title =
      stage === current ? `Already ${stage}` : `Move this bid to ${stage}`;
    b.addEventListener("click", () => setOppStatus(o, stage));
    steps.appendChild(b);
  });

  const outs = document.createElement("div");
  outs.className = "opp-outcomes";
  const label = document.createElement("span");
  label.className = "opp-outcome-label";
  label.textContent = "Close as";
  outs.appendChild(label);

  for (const status of STATUS_OUTCOMES) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `opp-outcome ${statusClass(status)}`;
    if (status === current) b.classList.add("is-here");
    b.textContent = status;
    b.addEventListener("click", () => setOppStatus(o, status));
    outs.appendChild(b);
  }

  wrap.append(steps, outs);
  mount.appendChild(wrap);
}

// ---------- Print view ----------
// A one-page bid sheet to take into a pre-bid meeting. Built as its own
// document rather than a print stylesheet over the app: the dashboard's
// modal, tabs and dark theme all have to be undone for print anyway, and a
// standalone page is far easier to keep looking deliberate.

function printEsc(v) {
  return String(v ?? "").replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

// The shared shell every printed page uses: page setup, type scale, the
// masthead, the figure strip and the two-column field grid. Callers supply
// content, so a bid sheet and a report look like the same document.
function printDocument({ title, heading, sub, aside, figures = [], body, footer }) {
  const fig = figures.length
    ? `<div class="figures">` +
      figures
        .map(
          (f) =>
            `<div class="fig"><div class="k">${printEsc(f.label)}</div>` +
            `<div class="v ${f.tone || ""}">${printEsc(f.value)}</div></div>`
        )
        .join("") +
      `</div>`
    : "";

  return `<!doctype html><html><head><meta charset="utf-8">
<title>${printEsc(title)}</title>
<style>
  @page { margin: 14mm; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font: 11px/1.5 -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    color: #1a1f2b;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  /* Masthead: the two things you need at a glance, then everything else. */
  .head {
    display: flex; justify-content: space-between; align-items: flex-start;
    gap: 24px; padding-bottom: 14px; border-bottom: 2px solid #1a1f2b;
  }
  .head h1 { font-size: 21px; line-height: 1.2; letter-spacing: -0.2px; }
  .sub { margin-top: 5px; font-size: 11px; color: #5b6474; }
  .brand { font-size: 9px; font-weight: 700; letter-spacing: 2px;
           text-transform: uppercase; color: #8a93a3; text-align: right;
           white-space: nowrap; }

  .aside { margin-top: 10px; text-align: right; white-space: nowrap; }
  .aside .d { font-size: 17px; font-weight: 700; }
  .aside .c { font-size: 10px; color: #5b6474; margin-top: 2px; }

  /* Headline figures in a row under the masthead. */
  .figures { display: flex; gap: 1px; background: #dfe3ea;
             border: 1px solid #dfe3ea; margin: 14px 0 18px; }
  .fig { flex: 1; background: #fff; padding: 9px 11px; }
  .fig .k { font-size: 8px; font-weight: 700; letter-spacing: 1px;
            text-transform: uppercase; color: #8a93a3; }
  .fig .v { font-size: 14px; font-weight: 700; margin-top: 3px; }
  .fig .v.good { color: #157f3d; }
  .fig .v.bad { color: #b91c1c; }

  /* Two columns of field blocks; wide blocks span both. */
  .body { column-count: 2; column-gap: 22px; }
  .body.single { column-count: 1; }
  section { break-inside: avoid; margin-bottom: 15px; }
  section.wide { column-span: all; }
  h2 { font-size: 9px; font-weight: 700; letter-spacing: 1.2px;
       text-transform: uppercase; color: #8a93a3;
       padding-bottom: 4px; margin-bottom: 7px; border-bottom: 1px solid #e4e7ee; }

  dl { display: grid; gap: 5px 0; }
  .f { display: grid; grid-template-columns: 92px 1fr; gap: 10px;
       align-items: baseline; }
  dt { font-size: 9.5px; color: #78818f; }
  dd { font-size: 10.5px; font-weight: 500; overflow-wrap: anywhere; }

  table { width: 100%; border-collapse: collapse; }
  th { font-size: 8px; font-weight: 700; letter-spacing: 0.8px;
       text-transform: uppercase; color: #8a93a3; text-align: left;
       padding: 5px 7px; border-bottom: 1px solid #cfd5e0; }
  td { font-size: 10px; padding: 5px 7px; border-bottom: 1px solid #eef0f5; }
  tbody tr:nth-child(even) td { background: #fafbfd; }
  .n { text-align: right; font-variant-numeric: tabular-nums; }
  .good { color: #157f3d; }
  .bad { color: #b91c1c; }

  /* A win rate drawn as a bar behind the number reads faster than a column
     of percentages. */
  .rate { position: relative; }
  /* Anchored right so the bar grows back from the figure it belongs to —
     the column is right-aligned, and a bar starting at the far left reads
     as unrelated to the number. */
  .rate i { position: absolute; right: 0; top: 50%; transform: translateY(-50%);
            height: 15px; background: #e6eefb; border-radius: 2px; z-index: 0; }
  .rate span { position: relative; z-index: 1; padding: 0 3px; }

  .notes { white-space: pre-wrap; font-size: 10px; line-height: 1.55; }

  footer { margin-top: 16px; padding-top: 8px; border-top: 1px solid #e4e7ee;
           font-size: 8.5px; color: #98a0ae; display: flex;
           justify-content: space-between; }
</style></head><body>

<div class="head">
  <div>
    <h1>${printEsc(heading)}</h1>
    ${sub ? `<div class="sub">${printEsc(sub)}</div>` : ""}
  </div>
  <div>
    <div class="brand">battag.bid</div>
    ${aside || ""}
  </div>
</div>

${fig}
${body}

<footer>
  <span>${printEsc(footer || heading)}</span>
  <span>Printed ${printEsc(new Date().toLocaleString())}</span>
</footer>
</body></html>`;
}

// Open a generated document in its own window and send it to the printer.
function openPrintWindow(html) {
  const w = window.open("", "_blank");
  if (!w) {
    toastError("Your browser blocked the print window — allow pop-ups for this site.");
    return;
  }
  w.document.write(html);
  w.document.close();
  // Wait for layout before printing, or the dialog can open on a blank page.
  w.addEventListener("load", () => {
    w.focus();
    w.print();
  });
}

function printBid(o) {
  const quotes = quotesCache
    .filter((q) => String(q.opportunity_id) === String(o.id))
    .sort((a, b) => (b.price || 0) - (a.price || 0));

  const field = (label, value) =>
    `<div class="f"><dt>${printEsc(label)}</dt><dd>${printEsc(value)}</dd></div>`;

  const block = (title, rows) => {
    const filled = rows.filter(([, v]) => v && v !== "\u2014");
    if (!filled.length) return "";
    return (
      `<section><h2>${printEsc(title)}</h2><dl>` +
      filled.map(([l, v]) => field(l, v)).join("") +
      `</dl></section>`
    );
  };

  const days = daysUntil(o.bidDueDate);
  const countdown =
    days === null || !hasCountdown(o)
      ? ""
      : days < 0
        ? `${Math.abs(days)} days past due`
        : days === 0
          ? "Due today"
          : `${days} days remaining`;

  const quoteRows = quotes.length
    ? `<section class="wide"><h2>Pricing</h2><table>
         <thead><tr><th>Company</th><th>Type</th><th class="n">Price</th>
         <th>Sent</th><th>Status</th></tr></thead><tbody>` +
      quotes
        .map(
          (q) =>
            `<tr><td>${printEsc(q.company || "\u2014")}</td>` +
            `<td>${q.type === "budgetary" ? "Budgetary" : "Proposal"}</td>` +
            `<td class="n">${printEsc(q.price == null ? "\u2014" : currency.format(q.price))}</td>` +
            `<td>${printEsc(q.price_sent_on ? formatDate(q.price_sent_on) : "\u2014")}</td>` +
            `<td>${printEsc(q.status || "\u2014")}</td></tr>`
        )
        .join("") +
      `</tbody></table></section>`
    : "";

  const body = `<div class="body">
  ${block("Project team", [
    ["CM / GC", fmtList(o.cm)],
    ["Architect", o.architect],
    ["Engineer", o.engineer],
    ["Project manager", o.projectManager],
    ["Local unions", fmtList(o.localUnions)],
  ])}
  ${block("Location", [
    ["Address", o.projectAddress],
    ["City", o.city],
    ["State", o.state],
    ["Zip", o.zipCode],
  ])}
  ${block("Classification", [
    ["Market segment", o.marketSegment],
    ["Industry", o.industry],
    ["Bid type", o.bidType],
    ["Delivery", o.deliveryMethod],
    ["Requirements", fmtList(o.flags)],
  ])}
  ${block("Budget & schedule", [
    ["Budgeted value", o.budgetedProjectValue ? fmtMoney(o.budgetedProjectValue) : ""],
    ["Budgeted cost", o.budgetedCost ? fmtMoney(o.budgetedCost) : ""],
    ["Final price", o.finalPrice ? fmtMoney(o.finalPrice) : ""],
    ["Labor hours", o.budgetedLaborHours ? fmtNum(o.budgetedLaborHours) : ""],
    ["Square footage", o.budgetedSquareFootage ? fmtNum(o.budgetedSquareFootage) : ""],
    ["Starts", o.estStartDate ? formatDate(o.estStartDate) : ""],
    ["Ends", o.estEndDate ? formatDate(o.estEndDate) : ""],
    ["Docs received", o.docsReceivedDate ? formatDate(o.docsReceivedDate) : ""],
  ])}
  ${quoteRows}
  ${
    o.description
      ? `<section class="wide"><h2>Description / Notes</h2>
         <div class="notes">${printEsc(o.description)}</div></section>`
      : ""
  }
</div>`;

  openPrintWindow(
    printDocument({
      title: o.name || "Bid",
      heading: o.name || "Opportunity",
      sub: [o.internalBidNumber, o.division, o.status].filter(Boolean).join("  \u00b7  "),
      aside:
        `<div class="aside"><div class="d">` +
        `${printEsc(formatDueDateTime(o.bidDueDate, o.bidDueTime))}</div>` +
        (countdown ? `<div class="c">${printEsc(countdown)}</div>` : "") +
        `</div>`,
      figures: [
        { label: "Project value", value: currency.format(oppValue(o)) },
        { label: "Lead estimator", value: o.leadEstimator || "\u2014" },
        { label: "Owner / customer", value: o.ownerCustomer || "\u2014" },
      ],
      body,
      footer: o.name || "",
    })
  );
}

// ---------- Who a bid was won or lost for ----------
// A bid has two different kinds of company on it. The ones we priced — every
// company on a proposal quote — are competing with each other: only one of
// them can win the job. The ones named on the bid itself (the CM/GC, the
// owner, the architect, the engineer) are not competing at all; if the job is
// won, it is won with all of them.
//
// So "did this company win this bid" is not simply the bid's status.

const COMPANY_BID_FIELDS = ["cm", "ownerCustomer", "architect", "engineer"];

// The companies named on the bid itself, as canonical keys.
function companiesOnBid(o) {
  const keys = new Set();
  for (const field of COMPANY_BID_FIELDS) {
    const value = o[field];
    const names = Array.isArray(value) ? value : [value];
    for (const name of names) {
      const key = companyKey(canonicalCompany(name));
      if (key) keys.add(key);
    }
  }
  return keys;
}

// "Won" | "Lost" | null (still undecided) — for one company on one bid.
function outcomeForCompany(o, key) {
  if (o.status === "Lost") return "Lost";
  if (o.status !== "Won") return null;

  const winner = quoteWinners.get(String(o.id));
  // Nothing marked on any quote — every bid imported from the old tracker is
  // in this state, and the whole history would otherwise read as zero wins.
  // Fall back to the bid's own status, which is what this used to do.
  if (!winner) return "Won";

  if (winner === key) return "Won";
  // Someone else's proposal took it. A company we merely priced to did not win
  // the job; a company attached to the bid itself still did.
  return companiesOnBid(o).has(key) ? "Won" : "Lost";
}

// Every bid a company is attached to at all — priced to, or named on the bid.
function bidsForCompany(name) {
  const key = companyKey(canonicalCompany(name));
  if (!key) return [];

  const quoted = new Set();
  for (const q of quotesCache) {
    if (companyKey(canonicalCompany(q.company)) === key) {
      quoted.add(String(q.opportunity_id));
    }
  }
  return loadOpps().filter(
    (o) => quoted.has(String(o.id)) || companiesOnBid(o).has(key)
  );
}

// A company's won and lost bids, by count and by value. Shared by the
// Companies tab and the Ranking tab, so the two can't tell different stories.
function companyRecord(name) {
  const key = companyKey(canonicalCompany(name));
  const bids = bidsForCompany(name);
  // Won/lost for THEM, which is not the same as the bid's own status: when
  // one proposal is marked Won, the companies on the other proposals lost
  // it, while the CM, owner and the rest won it alongside us.
  const won = bids.filter((o) => outcomeForCompany(o, key) === "Won");
  const lost = bids.filter((o) => outcomeForCompany(o, key) === "Lost");
  const value = (list) =>
    list.reduce(
      (s, o) => s + (Number(o.finalPrice) || Number(o.budgetedProjectValue) || 0),
      0
    );
  return { bids, won, lost, wonValue: value(won), lostValue: value(lost) };
}

// ---------- Track record ----------
// Win/loss history against whoever this bid involves, shown on the bid itself.
// Reports can already work this out, but the useful moment is while you are
// looking at the job — not in a report opened separately, if at all.

// One card per company on this bid — the owner, each CM/GC, and every company
// it was bid to — with our won/lost record alongside them by count and by
// value. A company in more than one of those roles (a GC that is also who we
// priced, usually) gets one card listing both, not two copies of the same
// numbers. The numbers are companyRecord()'s, the same as the Companies tab.
function renderTrackRecord(o, mount) {
  const entries = new Map(); // company key -> { name, roles }
  const add = (name, role) => {
    const display = canonicalCompany(name);
    const key = companyKey(display);
    if (!key) return;
    const entry = entries.get(key) || { name: display, roles: [] };
    if (!entry.roles.includes(role)) entry.roles.push(role);
    entries.set(key, entry);
  };
  const asList = (v) => (Array.isArray(v) ? v : [v]);

  for (const name of asList(o.ownerCustomer)) add(name, "Owner");
  for (const name of asList(o.cm)) add(name, "CM / GC");
  for (const q of quotesCache) {
    if (String(q.opportunity_id) === String(o.id)) add(q.company, "Bid to");
  }
  if (!entries.size) return;

  const sec = document.createElement("section");
  sec.className = "detail-section";
  const h = document.createElement("h3");
  h.textContent = "Track record";
  sec.appendChild(h);

  const wrap = document.createElement("div");
  wrap.className = "record-grid";
  // The bids behind whichever card is open, under the cards.
  const panel = document.createElement("div");
  panel.className = "record-bids";
  panel.hidden = true;
  let openKey = null;

  for (const [key, { name, roles }] of entries) {
    const r = companyRecord(name);
    const decided = r.won.length + r.lost.length;
    const rate = decided ? Math.round((r.won.length / decided) * 100) : null;
    const card = document.createElement("div");
    card.className =
      "record-card " +
      (rate === null ? "none" : rate >= 50 ? "good" : rate >= 25 ? "mid" : "poor");
    card.innerHTML =
      `<div class="record-top"><span class="record-name"></span>` +
      `<span class="record-rate">${rate === null ? "—" : rate + "%"}</span></div>` +
      `<div class="record-role"></div>` +
      `<div class="record-bar"><span style="width:${rate || 0}%"></span></div>` +
      (decided
        ? `<div class="record-tally"><span class="good">${r.won.length} won</span>` +
          ` · <span class="bad">${r.lost.length} lost</span>` +
          ` <span class="record-of">of ${decided} decided</span></div>` +
          `<div class="record-tally record-money">` +
          `<span class="good" title="${currency.format(r.wonValue)}">` +
          `${compactCurrency.format(r.wonValue)} won</span>` +
          ` · <span class="bad" title="${currency.format(r.lostValue)}">` +
          `${compactCurrency.format(r.lostValue)} lost</span></div>`
        : `<div class="record-tally record-of">No decided bids yet</div>`);
    // Company and owner names are free text, so set them as text, not markup.
    card.querySelector(".record-name").textContent = name;
    card.querySelector(".record-name").title = name;
    card.querySelector(".record-role").textContent = roles.join(" · ");

    // Click (or Enter) to list every bid these numbers were made from.
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-expanded", "false");
    card.title = `Show every bid with ${name}`;
    const toggle = () => {
      const opening = openKey !== key;
      openKey = opening ? key : null;
      for (const c of wrap.children) {
        c.classList.remove("is-open");
        c.setAttribute("aria-expanded", "false");
      }
      if (opening) {
        card.classList.add("is-open");
        card.setAttribute("aria-expanded", "true");
        renderRecordBids(panel, o, name, r);
      }
      panel.hidden = !opening;
    };
    card.addEventListener("click", toggle);
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    });
    wrap.appendChild(card);
  }

  sec.append(wrap, panel);
  mount.appendChild(sec);
}

// The bids behind one track-record card: every bid the company is on, with how
// each went for THEM — which is not always the bid's own status, since a bid
// we won through another company's proposal is a loss for this one.
const RECORD_BID_LIMIT = 200;

function renderRecordBids(panel, current, name, record) {
  const key = companyKey(canonicalCompany(name));
  const rows = record.bids
    .map((b) => ({ b, outcome: outcomeForCompany(b, key) }))
    .sort((x, y) =>
      String(y.b.bidDueDate || "").localeCompare(String(x.b.bidDueDate || ""))
    );
  const counts = {
    all: rows.length,
    Won: rows.filter((x) => x.outcome === "Won").length,
    Lost: rows.filter((x) => x.outcome === "Lost").length,
    open: rows.filter((x) => !x.outcome).length,
  };
  let filter = "all";

  const draw = () => {
    panel.innerHTML = "";

    const head = document.createElement("div");
    head.className = "record-bids-head";
    const title = document.createElement("strong");
    title.textContent = name;
    head.appendChild(title);
    const filters = document.createElement("div");
    filters.className = "record-bids-filters";
    for (const [value, label] of [
      ["all", "All"],
      ["Won", "Won"],
      ["Lost", "Lost"],
      ["open", "Undecided"],
    ]) {
      if (value !== "all" && !counts[value]) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = `record-filter${filter === value ? " is-active" : ""}`;
      b.textContent = `${label} ${counts[value]}`;
      b.addEventListener("click", () => {
        filter = value;
        draw();
      });
      filters.appendChild(b);
    }
    head.appendChild(filters);
    panel.appendChild(head);

    const list = rows.filter((x) =>
      filter === "all" ? true : filter === "open" ? !x.outcome : x.outcome === filter
    );
    const ul = document.createElement("div");
    ul.className = "record-bid-list";
    for (const { b, outcome } of list.slice(0, RECORD_BID_LIMIT)) {
      const self = String(b.id) === String(current.id);
      const row = document.createElement("button");
      row.type = "button";
      row.className = "record-bid";
      row.disabled = self;
      row.title = self ? "The bid you're looking at" : "Open this bid";

      const nm = document.createElement("span");
      nm.className = "record-bid-name";
      nm.textContent = (b.name || "Untitled") + (self ? " (this bid)" : "");
      const due = document.createElement("span");
      due.className = "record-bid-due";
      due.textContent = b.bidDueDate ? formatDate(b.bidDueDate) : "—";
      const value = document.createElement("span");
      value.className = "record-bid-value";
      value.textContent = currency.format(
        Number(b.finalPrice) || Number(b.budgetedProjectValue) || 0
      );
      const pill = document.createElement("span");
      // Their outcome when decided; otherwise where the bid stands.
      const shown = outcome || b.status || "—";
      pill.className = `status ${statusClass(shown)}`;
      pill.textContent = shown;
      if (outcome === "Lost" && b.status === "Won") {
        pill.title = "We won this bid through another company's proposal";
      }
      row.append(nm, due, value, pill);
      if (!self) {
        row.addEventListener("click", () => {
          openDetail(b);
          // Opened from partway down another bid: start this one at the top.
          detailModal.querySelector(".modal").scrollTop = 0;
        });
      }
      ul.appendChild(row);
    }
    panel.appendChild(ul);

    if (list.length > RECORD_BID_LIMIT) {
      const more = document.createElement("p");
      more.className = "record-bids-more";
      more.textContent =
        `Showing the latest ${RECORD_BID_LIMIT} of ${list.length.toLocaleString()} — ` +
        "the Companies tab has the full history.";
      panel.appendChild(more);
    }
  };
  draw();
}

function renderDetail(o) {
  document.getElementById("detail-title").textContent = o.name || "Opportunity";
  const pane = document.getElementById("pane-opportunity");
  pane.innerHTML = "";

  const bar = document.createElement("div");
  bar.className = "pane-actions";
  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "btn-primary inline";
  editBtn.textContent = "Edit";
  editBtn.addEventListener("click", () => {
    const opp = detailOpp;
    closeDetail();
    openModal(opp);
  });
  const printBtn = document.createElement("button");
  printBtn.type = "button";
  printBtn.className = "btn-ghost sm";
  printBtn.textContent = "Print";
  printBtn.addEventListener("click", () => printBid(o));
  bar.append(editBtn, printBtn);
  // The ranking ring and the Request ranking button.
  if (window.BBRankings) BBRankings.decorateDetail(o, bar);
  pane.appendChild(bar);

  renderDuplicateNote(o, pane);
  renderStatusStepper(o, pane);
  renderTrackRecord(o, pane);

  for (const [title, fields] of detailSections(o)) {
    const sec = document.createElement("section");
    sec.className = "detail-section";
    const h = document.createElement("h3");
    h.textContent = title;
    sec.appendChild(h);

    const grid = document.createElement("div");
    grid.className = "detail-grid";
    for (const [label, value] of fields) {
      const cell = document.createElement("div");
      cell.className = "detail-cell";
      const l = document.createElement("div");
      l.className = "detail-label";
      l.textContent = label;
      const v = document.createElement("div");
      v.className = "detail-value";
      v.textContent = value;
      cell.append(l, v);
      grid.appendChild(cell);
    }
    sec.appendChild(grid);
    pane.appendChild(sec);
  }
}

// ----- Tabs -----

function switchTab(name) {
  for (const tab of document.querySelectorAll("#detail-tabs .detail-tab")) {
    tab.classList.toggle("is-active", tab.dataset.tab === name);
  }
  for (const id of ["opportunity", "pricing", "team"]) {
    document.getElementById(`pane-${id}`).hidden = id !== name;
  }
  document.getElementById("detail-body").dataset.tab = name;
  if (name === "pricing") renderPricing();
  else if (name === "team") renderTeam();
}

document.getElementById("detail-tabs").addEventListener("click", (e) => {
  const tab = e.target.closest(".detail-tab");
  if (tab) switchTab(tab.dataset.tab);
});

function openDetail(opp) {
  detailOpp = opp;
  renderDetail(opp);
  switchTab("opportunity");
  detailModal.hidden = false;
}

function closeDetail() {
  detailModal.hidden = true;
  detailOpp = null;
  // Adding or removing a proposal can change a bid's project value.
  if (pricingDirty) {
    pricingDirty = false;
    refreshOpps();
  } else {
    refreshActiveView(); // team/quote edits the open view may care about
  }
}

document.getElementById("detail-close").addEventListener("click", closeDetail);
document.getElementById("detail-cancel").addEventListener("click", closeDetail);
detailModal.addEventListener("click", (e) => {
  if (e.target === detailModal) closeDetail();
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!detailModal.hidden) closeDetail();
  else if (!modal.hidden) closeModal();
});

// ---------- Pricing tab ----------

const PRICING_TABLE = "pricing_quotes";
const MEMBERS_TABLE = "project_members";
// Who was asked to rank a bid, and what they gave it. See rankings.js.
const RANKINGS_TABLE = "bid_rankings";

// A table that hasn't been created yet: PGRST205 from PostgREST, 42P01 from
// Postgres. Lets a feature whose migration hasn't been run stay out of the way.
function isMissingTable(error) {
  return !!error && (error.code === "PGRST205" || error.code === "42P01");
}

async function fetchPricing(oppId) {
  const { data, error } = await sb
    .from(PRICING_TABLE)
    .select("*")
    .eq("opportunity_id", String(oppId))
    .order("created_at", { ascending: true });
  if (error) {
    console.error("Pricing load error:", error.message);
    return [];
  }
  return data || [];
}

// Set when a quote is added or removed, so closing the detail view knows to
// recompute project values.
let pricingDirty = false;

async function addPricing(row) {
  const { error } = await sb.from(PRICING_TABLE).insert(row);
  if (error) {
    toastError("Could not save price: " + error.message);
    return false;
  }
  pricingDirty = true;
  return true;
}

// The status a bid is moved on from automatically when a price is submitted:
// Bidding only (the old tracker's "Pursuing"). A Future Opportunity or a
// Budgeting job sending a number out is a budget, not the bid going in, and
// anything later — Won, Lost, on hold — is a decision the app shouldn't
// overrule.
const AUTO_ADVANCE_FROM = new Set(["Bidding"]);

// A price out of the door is the moment the bid is waiting on someone else,
// so move it to Pending — and say so, since changing something the person
// didn't ask to change needs to be visible.
async function advanceOnSubmit() {
  if (!detailOpp || !AUTO_ADVANCE_FROM.has(detailOpp.status)) return;
  const previous = detailOpp.status;
  await setOppStatus(detailOpp, "Pending");
  if (detailOpp.status === "Pending") {
    toast(`Price submitted — moved this bid from ${previous} to Pending`);
  }
}

async function updatePricingStatus(id, status) {
  // Won is not just a status on one quote — it decides the bid.
  if (status === "Won") return setQuoteWon(id);

  const { error } = await sb.from(PRICING_TABLE).update({ status }).eq("id", id);
  if (error) {
    toastError(
      error.message.includes("pricing_quotes_status_check")
        ? `The database doesn't allow "${status}" yet — run ` +
          "supabase_budget_complete.sql in the Supabase SQL editor."
        : "Could not update status: " + error.message
    );
    return;
  }
  renderPricing();
  if (status === "Sent") await advanceOnSubmit();
}

// Marking a proposal Won is the one place the whole bid is decided:
//   * that quote becomes Won
//   * every other proposal on the bid becomes Lost — only one can win it
//   * the bid itself becomes Won
// Budgetary quotes are left alone; they aren't competing for the job.
async function setQuoteWon(id) {
  const quote = quotesCache.find((q) => String(q.id) === String(id));
  if (!quote) return;
  const oppId = String(quote.opportunity_id);

  const { error } = await sb
    .from(PRICING_TABLE)
    .update({ status: "Won" })
    .eq("id", id);
  if (error) {
    toastError("Could not mark this price won: " + error.message);
    return;
  }

  // Every other proposal on this bid lost it. Done one by one rather than in
  // a single .neq() so a quote already marked Withdrawn is left as it is —
  // withdrawn is a different thing from lost.
  const alsoRan = quotesCache.filter(
    (q) =>
      String(q.opportunity_id) === oppId &&
      String(q.id) !== String(id) &&
      q.type === "proposal" &&
      q.status !== "Withdrawn"
  );
  for (const other of alsoRan) {
    const { error: err } = await sb
      .from(PRICING_TABLE)
      .update({ status: "Lost" })
      .eq("id", other.id);
    if (err) console.error("Could not mark a losing quote:", err.message);
  }

  // The prices and the winner lookup both come out of the quotes.
  pricingDirty = true;
  await fetchQuotes();
  renderPricing();

  if (detailOpp && String(detailOpp.id) === oppId && detailOpp.status !== "Won") {
    await setOppStatus(detailOpp, "Won");
  }

  const who = canonicalCompany(quote.company) || "This price";
  toastOk(
    alsoRan.length
      ? `${who} won — the other ${alsoRan.length} ` +
        `proposal${alsoRan.length === 1 ? "" : "s"} marked lost`
      : `${who} won`
  );
}

async function updatePricing(id, patch) {
  const { error } = await sb.from(PRICING_TABLE).update(patch).eq("id", id);
  if (error) {
    toastError("Could not save price: " + error.message);
    return false;
  }
  // The price or its sent-on date may have changed which quote counts as the
  // most recent proposal, so project values need recomputing.
  pricingDirty = true;
  return true;
}

// Deletes now offer an undo instead of a confirm dialog: one less click when
// it was intended, still recoverable when it wasn't. The row is read back
// first so it can be put returned — the id is not enough, the whole row is.
async function deletePricing(id) {
  const { data: row } = await sb
    .from(PRICING_TABLE)
    .select("*")
    .eq("id", id)
    .maybeSingle();

  const { error } = await sb.from(PRICING_TABLE).delete().eq("id", id);
  if (error) {
    toastError("Could not delete price: " + error.message);
    return;
  }
  pricingDirty = true;
  renderPricing();

  if (!row) return;
  const { id: _drop, ...values } = row; // let the database assign a fresh id
  toastUndo(`Deleted the ${row.company || "price"} quote`, async () => {
    const { error: err } = await sb.from(PRICING_TABLE).insert(values);
    if (err) {
      toastError("Could not restore the quote: " + err.message);
      return;
    }
    pricingDirty = true;
    renderPricing();
    toastOk("Quote restored");
  });
}

const QUOTE_STATUSES = ["Draft", "Sent", "Won", "Budget Complete", "Lost", "Withdrawn"];

// Where the add/edit quote form is mounted in the Pricing tab (set by
// renderPricing, read by each row's Edit button).
let quoteFormMount = null;

function renderQuoteRow(q) {
  const tr = document.createElement("tr");
  if (q.status === "Won") tr.className = "quote-won";

  const company = document.createElement("td");
  company.className = "quote-company";
  company.textContent = q.company || "—";

  const type = document.createElement("td");
  type.textContent = q.type === "budgetary" ? "Budgetary" : "Proposal";

  const price = document.createElement("td");
  price.className = "num";
  price.textContent = fmtMoney(q.price);

  const sent = document.createElement("td");
  sent.textContent = q.price_sent_on ? formatDate(q.price_sent_on) : "—";

  const statusTd = document.createElement("td");
  const bar = document.createElement("div");
  bar.className = "statusbar";

  // Top: Lost / Withdrawn / Delete
  const actions = document.createElement("div");
  actions.className = "status-actions";
  for (const s of ["Lost", "Withdrawn"]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "status-btn" + (q.status === s ? " is-active" : "");
    b.textContent = s;
    b.addEventListener("click", () => updatePricingStatus(q.id, s));
    actions.appendChild(b);
  }
  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "status-btn";
  edit.textContent = "Edit";
  edit.addEventListener("click", () => {
    if (!quoteFormMount) return;
    showQuoteForm(q.type, quoteFormMount, q);
    quoteFormMount.scrollIntoView({ block: "nearest" });
  });
  actions.appendChild(edit);

  const del = document.createElement("button");
  del.type = "button";
  del.className = "status-btn danger";
  del.textContent = "Delete";
  del.addEventListener("click", () => deletePricing(q.id));
  actions.appendChild(del);

  // Bottom: the steps a price walks. A proposal ends Won; a budgetary
  // number isn't competing for the job, so it ends Budget Complete instead —
  // the budget is done, which decides nothing about the bid.
  const steps = document.createElement("div");
  steps.className = "status-steps";
  const stages =
    q.type === "proposal"
      ? ["Draft", "Sent", "Won"]
      : ["Draft", "Sent", "Budget Complete"];
  for (const s of stages) {
    const b = document.createElement("button");
    b.type = "button";
    b.className =
      "chev" + (q.status === s ? " is-active" : "") +
      (s === "Won" || s === "Budget Complete" ? " win" : "");
    b.textContent = s;
    if (s === "Won") {
      b.title =
        "Mark this company as the winner: every other proposal on this bid " +
        "is marked lost and the bid moves to Won.";
    } else if (s === "Budget Complete") {
      b.title = "The budget for this company is finished.";
    }
    b.addEventListener("click", () => updatePricingStatus(q.id, s));
    steps.appendChild(b);
  }

  bar.append(actions, steps);
  statusTd.appendChild(bar);

  tr.append(company, type, price, sent, statusTd);
  if (q.notes) tr.title = q.notes;
  return tr;
}

function renderQuoteGroup(label, quotes) {
  const det = document.createElement("details");
  det.className = "quote-group";
  det.open = true;

  const sum = document.createElement("summary");
  sum.innerHTML = `<strong>${label}</strong> <span class="quote-count">(${quotes.length})</span>`;
  det.appendChild(sum);

  if (!quotes.length) {
    const none = document.createElement("div");
    none.className = "quote-none";
    none.textContent = "No prices yet.";
    det.appendChild(none);
    return det;
  }

  const table = document.createElement("table");
  table.className = "quote-table";
  const thead = document.createElement("thead");
  thead.innerHTML =
    "<tr><th>Company Name</th><th>Type of Price</th>" +
    "<th class='num'>Price</th><th>Price Sent On</th><th>Status</th></tr>";
  const tb = document.createElement("tbody");
  for (const q of quotes) tb.appendChild(renderQuoteRow(q));
  table.append(thead, tb);
  det.appendChild(table);
  return det;
}

// Add a price, or edit one: pass the existing quote as `quote` and the form
// opens prefilled and saves an update instead of an insert.
function showQuoteForm(type, mount, quote) {
  const labelText = type === "proposal" ? "Proposal" : "Budgetary";
  const editing = !!quote;
  mount.innerHTML = "";
  const card = document.createElement("div");
  card.className = "quote-form";
  card.innerHTML = `
    <h4>${editing ? "Edit" : "Add"} ${labelText} Price</h4>
    <div class="quote-grid">
      <label>Company
        <input type="text" data-f="company" list="dl-quote-company" autocomplete="off"
               placeholder="Search or add new…" />
      </label>
      <label>Price<input type="number" min="0" step="0.01" data-f="price" /></label>
      <label>Price sent on<input type="date" data-f="price_sent_on" /></label>
      <label class="full">Notes<textarea rows="3" data-f="notes"></textarea></label>
    </div>
    <div class="quote-form-actions">
      <button type="button" class="btn-ghost" data-act="cancel">Cancel</button>
      <button type="button" class="btn-primary" data-act="save">
        ${editing ? "Save changes" : "Save price"}
      </button>
    </div>`;
  mount.appendChild(card);
  fillDatalist("dl-quote-company", knownCompanies());

  const field = (f) => card.querySelector(`[data-f="${f}"]`);
  if (editing) {
    field("company").value = quote.company || "";
    field("price").value = quote.price ?? "";
    field("price_sent_on").value = quote.price_sent_on || "";
    field("notes").value = quote.notes || "";
  }

  card.querySelector('[data-act="cancel"]').addEventListener("click", () => {
    mount.innerHTML = "";
  });
  card.querySelector('[data-act="save"]').addEventListener("click", async () => {
    // Reuse the existing spelling when this company has been bid before.
    const company = canonicalCompany(field("company").value);
    if (!company) {
      field("company").focus();
      return;
    }
    rememberCompany(company);
    const priceRaw = field("price").value;
    const values = {
      company,
      price: priceRaw === "" ? null : Number(priceRaw),
      price_sent_on: field("price_sent_on").value || null,
      notes: field("notes").value.trim() || null,
    };

    // A sent-on date means the price has gone out: a Draft saved with one
    // becomes Sent, exactly as if Sent had been clicked. Anything already
    // past Draft keeps its status.
    const submitted =
      !!values.price_sent_on && (!editing || quote.status === "Draft");

    if (editing) {
      const patch = submitted ? { ...values, status: "Sent" } : values;
      if (!(await updatePricing(quote.id, patch))) return;
    } else {
      const added = await addPricing({
        opportunity_id: String(detailOpp.id),
        type,
        ...values,
        status: submitted ? "Sent" : "Draft",
      });
      if (!added) return;
    }
    mount.innerHTML = "";
    renderPricing();
    if (submitted) await advanceOnSubmit();
  });
  field("company").focus();
}

async function renderPricing() {
  const pane = document.getElementById("pane-pricing");
  pane.innerHTML = "";
  if (!detailOpp) return;

  const bar = document.createElement("div");
  bar.className = "price-actions";
  const propBtn = document.createElement("button");
  propBtn.type = "button";
  propBtn.className = "price-btn";
  propBtn.textContent = "Add Proposal Price";
  const budBtn = document.createElement("button");
  budBtn.type = "button";
  budBtn.className = "price-btn";
  budBtn.textContent = "Add Budgetary Price";
  bar.append(propBtn, budBtn);
  pane.appendChild(bar);

  const mount = document.createElement("div");
  pane.appendChild(mount);
  // Row-level Edit buttons render below this, so they reach the form through
  // the shared mount rather than being threaded the element.
  quoteFormMount = mount;
  propBtn.addEventListener("click", () => showQuoteForm("proposal", mount));
  budBtn.addEventListener("click", () => showQuoteForm("budgetary", mount));

  const heading = document.createElement("div");
  heading.className = "pricing-report-label";
  heading.textContent = "Pricing Report";
  pane.appendChild(heading);

  const groups = document.createElement("div");
  pane.appendChild(groups);

  const quotes = await fetchPricing(detailOpp.id);
  groups.appendChild(
    renderQuoteGroup("Proposal", quotes.filter((q) => q.type === "proposal"))
  );
  groups.appendChild(
    renderQuoteGroup("Budgetary", quotes.filter((q) => q.type === "budgetary"))
  );
}

// ---------- Project Team tab ----------

const TEAM_ROLES = ["Estimator", "Sponsor", "Lead Estimator", "Project Manager"];

async function fetchMembers(oppId) {
  const { data, error } = await sb
    .from(MEMBERS_TABLE)
    .select("*")
    .eq("opportunity_id", String(oppId))
    .order("created_at", { ascending: true });
  if (error) {
    console.error("Members load error:", error.message);
    return [];
  }
  return data || [];
}

async function addMember(row) {
  const { error } = await sb.from(MEMBERS_TABLE).insert(row);
  if (error) toastError("Could not add member: " + error.message);
}

async function deleteMember(id) {
  const { error } = await sb.from(MEMBERS_TABLE).delete().eq("id", id);
  if (error) {
    toastError("Could not remove member: " + error.message);
    return;
  }
  renderTeam();
}

function renderMemberRow(m) {
  const row = document.createElement("div");
  row.className = "team-row";

  const name = document.createElement("span");
  name.className = "team-name";
  name.textContent = m.name;

  const role = document.createElement("span");
  role.className = "team-role";
  role.textContent = m.role || "—";

  const x = document.createElement("button");
  x.type = "button";
  x.className = "x";
  x.title = "Remove member";
  x.textContent = "✕";
  x.addEventListener("click", () => deleteMember(m.id));

  row.append(name, role, x);
  return row;
}

async function renderTeam() {
  const pane = document.getElementById("pane-team");
  pane.innerHTML = "";
  if (!detailOpp) return;

  const form = document.createElement("div");
  form.className = "team-add";
  form.innerHTML = `
    <div class="field">
      <label for="tm-name">Member</label>
      <input type="text" id="tm-name" list="dl-members" placeholder="Search or add…" autocomplete="off" />
      <datalist id="dl-members"></datalist>
    </div>
    <div class="field">
      <label for="tm-role">Role</label>
      <select id="tm-role"></select>
    </div>
    <button type="button" class="btn-primary inline" id="tm-add">Add member</button>`;
  pane.appendChild(form);

  const sel = form.querySelector("#tm-role");
  sel.appendChild(new Option("Select role…", ""));
  for (const r of TEAM_ROLES) sel.appendChild(new Option(r, r));

  const nameInput = form.querySelector("#tm-name");
  form.querySelector("#tm-add").addEventListener("click", async () => {
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.focus();
      return;
    }
    await addMember({
      opportunity_id: String(detailOpp.id),
      name,
      role: sel.value || null,
    });
    renderTeam();
  });

  const list = document.createElement("div");
  list.className = "team-list";
  pane.appendChild(list);

  const members = await fetchMembers(detailOpp.id);
  if (!members.length) {
    const none = document.createElement("div");
    none.className = "quote-none";
    none.textContent = "No team members yet.";
    list.appendChild(none);
  } else {
    for (const m of members) list.appendChild(renderMemberRow(m));
  }
}

// ---------- Reading the form ----------

function val(id) {
  return document.getElementById(id).value.trim();
}

function numOrNull(id) {
  const raw = document.getElementById(id).value;
  if (raw === "") return null;
  const n = parseFloat(raw);
  return isNaN(n) ? null : n;
}

function checkedValues(cgId) {
  return [...document.getElementById(cgId).querySelectorAll("input:checked")].map(
    (cb) => cb.value
  );
}

// ---------- Actions ----------

// The Bid To companies from the form, as Draft proposal quotes.
async function addBidToQuotes(id, bidTo) {
  if (!bidTo.length) return;
  const { error } = await sb.from(PRICING_TABLE).insert(
    bidTo.map(({ company, price }) => ({
      opportunity_id: String(id),
      type: "proposal",
      company,
      price,
      status: "Draft",
    }))
  );
  if (error) {
    toastError(
      "The bid saved, but its Bid To company didn't: " + error.message +
      ". Add it on the bid's Pricing tab."
    );
    return;
  }
  for (const { company } of bidTo) rememberCompany(company);
}

async function addOpp(opp, bidTo = []) {
  const { data, error } = await sb
    .from(SUPABASE_TABLE)
    .insert(toRow(opp))
    .select("id")
    .single();
  if (error) {
    toastError("Could not save opportunity: " + error.message);
    return;
  }
  await addBidToQuotes(data.id, bidTo);
  await refreshOpps();
}

async function updateOpp(id, opp, bidTo = []) {
  const { error } = await sb.from(SUPABASE_TABLE).update(toRow(opp)).eq("id", id);
  if (error) {
    toastError("Could not update opportunity: " + error.message);
    return;
  }
  await addBidToQuotes(id, bidTo);
  await refreshOpps();
  // Its due date may have moved it out of the recent window.
  if (await syncOppRow(id)) afterOppsChanged();
}

// Removes the bid and its child rows (pricing quotes, project team, rankings),
// which have no FK cascade — they're keyed on the stringified opportunity id.
async function deleteOpp(id) {
  const oppId = String(id);
  for (const table of [PRICING_TABLE, MEMBERS_TABLE, RANKINGS_TABLE]) {
    const { error } = await sb.from(table).delete().eq("opportunity_id", oppId);
    // No rankings table yet means no rankings to delete.
    if (error && !(table === RANKINGS_TABLE && isMissingTable(error))) {
      toastError("Could not delete opportunity: " + error.message);
      return;
    }
  }

  const { error } = await sb.from(SUPABASE_TABLE).delete().eq("id", id);
  if (error) {
    toastError("Could not delete opportunity: " + error.message);
    return;
  }
  forgetOppRow(id);
  await refreshOpps();
}

function readForm() {
  return {
    name: val("f-name"),
    bidDueDate: val("f-due-date"),
    bidDueTime: val("f-due-time"),
    division: val("f-division"),
    internalBidNumber: val("f-internal-number"),
    projectManager: val("f-pm"),
    status: val("f-status"),
    leadEstimator: val("f-lead-estimator"),

    ownerCustomer: val("f-owner"),
    cm: document.getElementById("mc-cm")._getSelected(),
    architect: val("f-architect"),
    engineer: val("f-engineer"),
    localUnions: document.getElementById("mc-local-unions")._getSelected(),

    marketSegment: val("f-market-segment"),
    industry: val("f-industry"),
    bidType: val("f-bid-type"),
    deliveryMethod: val("f-delivery-method"),

    flags: checkedValues("cg-flags"),
    description: val("f-description"),

    projectAddress: val("f-address"),
    city: val("f-city"),
    zipCode: val("f-zip"),
    state: val("f-state"),

    budgetedProjectValue: numOrNull("f-proj-value"),
    budgetedCost: numOrNull("f-cost"),
    finalPrice: numOrNull("f-final-price"),
    budgetedLaborHours: numOrNull("f-labor-hours"),
    budgetedSquareFootage: numOrNull("f-sqft"),
    estStartDate: val("f-start-date"),
    estEndDate: val("f-end-date"),
    docsReceivedDate: val("f-docs-date"),
  };
}

// Enter inside a field used to submit the whole form, which saved the bid and
// closed the modal out from under you — from a keystroke meant for the field
// you were in. Only the Save button submits now. Textareas keep their
// newlines, and the comboboxes that use Enter themselves have already dealt
// with it by the time this runs.
oppForm.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const el = e.target;
  if (el instanceof HTMLTextAreaElement) return;
  if (el instanceof HTMLButtonElement) return; // Save, Cancel, Delete
  e.preventDefault();
});

// Saving is a button click rather than a form submit. Submitting the form is
// what prompts the browser to offer to save the project address for autofill,
// which it did on every single bid — and the handler only ever called
// preventDefault anyway, so nothing about it needed to be a submit.
function saveOppForm() {
  const opp = readForm();
  const bidTo = readBidTo();

  // Every required field, listed together, rather than one complaint per
  // click. Applies to editing an old bid too: saving it is when the gaps the
  // Omissions report lists get filled.
  const missing = missingOnForm(opp, bidTo);
  if (missing.length) {
    showFormErrors(missing);
    return;
  }

  // No Bid / Cancelled require a reason in the description.
  if (reasonRequired() && !val("f-description")) {
    updateReasonMsg();
    document.getElementById("f-description").focus();
    return;
  }

  if (editingId != null) updateOpp(editingId, opp, bidTo);
  else addOpp(opp, bidTo);

  closeModal();
}

document.getElementById("modal-submit").addEventListener("click", saveOppForm);

// Belt and braces: nothing submits this form now, but if something ever does
// — a stray button without type="button", say — it must not navigate.
oppForm.addEventListener("submit", (e) => {
  e.preventDefault();
  saveOppForm();
});

for (const th of document.querySelectorAll(".bids thead th[data-sort]")) {
  th.tabIndex = 0;
  th.addEventListener("click", () => setSort(th.dataset.sort));
  th.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setSort(th.dataset.sort);
    }
  });
}
markSortedHeader();

// ---- Column filter menu ----
{
  const btn = document.getElementById("status-toggle");
  const menu = document.getElementById("status-menu");
  if (btn && menu) {
    const close = () => {
      menu.hidden = true;
      btn.setAttribute("aria-expanded", "false");
    };
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (menu.hidden) {
        renderFilterMenu(); // rebuild so newly-seen values appear
        menu.hidden = false;
        btn.setAttribute("aria-expanded", "true");
      } else {
        close();
      }
    });
    menu.addEventListener("click", (e) => e.stopPropagation());
    document.addEventListener("click", close);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !menu.hidden) close();
    });
    updateFilterButton();
  }
}

// Re-rendering every row on every keystroke is fine at a few dozen bids and
// not at a few thousand, so wait for a pause in typing.
let searchTimer = null;
search.addEventListener("input", () => {
  // Search is meant to reach every bid in the database, so the first keystroke
  // stops waiting out the cooldown and pulls the earlier years in now. Without
  // this, searching in the first few seconds silently misses everything due
  // before RECENT_YEAR_FROM.
  if (search.value.trim()) loadHistoryNow();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(render, 150);
});

// ---------- Live / Snapshot switch ----------
// Switches the bid tables the page reads between the live ones and the
// pre-merge copies taken on 27 Oct 2026, so the merged prices can be checked
// against what was there before them. The mechanics are in supabase.js; this
// is the control and the warning that goes with it.

async function setUpDbSwitch() {
  const host = document.getElementById("db-switch");
  const input = document.getElementById("db-switch-input");
  const label = document.getElementById("db-switch-label");
  const note = document.getElementById("db-switch-note");
  if (!host || !input) return;

  const on = snapshotOn();

  // The switch only appears if there is something to switch to. Asking for a
  // single row is the cheapest way to find out, and naming the copy directly
  // reads the same table whichever mode the page is in.
  const { error } = await sb
    .from(`${SNAPSHOT_PREFIX}pricing_quotes`)
    .select("id")
    .limit(1);
  if (error) {
    // No snapshot in this database — leave the switch hidden rather than
    // offering a comparison that would come back empty.
    if (on) setSnapshot(false);
    return;
  }

  input.checked = on;
  label.textContent = on ? "Snapshot" : "Live data";
  note.textContent = on
    ? `showing ${SNAPSHOT_LABEL} — read-only`
    : "switch to compare against the pre-merge prices";
  host.classList.toggle("is-snapshot", on);
  host.hidden = false;

  if (on) {
    // Hard to miss, on purpose: every number on the page is historical while
    // this is on, and a save will be refused.
    document.body.classList.add("snapshot-mode");
    document.title = `[Snapshot] ${document.title}`;
  }

  input.addEventListener("change", () => setSnapshot(input.checked));
}

// The first and only unprompted read of bid data — held behind the gate so an
// uninvited account never pulls it into the browser at all.
BBAccess.ready.then(refreshOpps);

// Behind the same gate, but not behind the bid read — the switch should appear
// while the thousands of rows it affects are still arriving.
BBAccess.ready.then(setUpDbSwitch);
