// job-agent-coordinator pilot client.
// Requires config.js (see config.example.js) and the schema in
// ../supabase/schema.sql applied to the Supabase project.
//
// Views (hash routes, no reload):
//   #/                      agent: seekers this agent is connected to
//   #/s/<seekerId>/<tab>    agent: one seeker, tab = availability | board
//   #/me/<tab>              seeker: own availability / progress
// The view follows the user's rows: a seekers row gives the seeker view,
// an agents row the agent view, both rows give both views with a switch
// in the app bar. New sign-ins can only join as agents.

const { supabaseUrl, supabaseAnonKey } = window.SS_CONFIG || {};
if (!supabaseUrl || !supabaseAnonKey) {
  // Fail loudly: a silent death here leaves the login form doing a native
  // submit (page reload) with no request ever sent.
  document.getElementById("login-message").textContent =
    "設定ファイル（config.js）が読み込めていません。管理者に連絡してください。";
  throw new Error("Missing Supabase config in config.js");
}
// Not named `supabase`: the vendored UMD build (supabase.js) declares a
// global `var supabase`, and a top-level `const supabase` in this classic
// script is a SyntaxError that stops the whole file from running.
const supabaseClient = window.supabase.createClient(supabaseUrl, supabaseAnonKey);

// Development aid (pilot only): the seeker can open a read-only view of what
// one connected agent sees, without signing in as that agent. Shown only
// when config.js sets agentPreview: true; off by default and never meant for
// the product version.
const AGENT_PREVIEW_ENABLED = window.SS_CONFIG.agentPreview === true;

// The preview is read-only. Besides hiding every action, each function that
// writes (or opens a form that writes) starts with this check, so nothing
// is sent while the preview is shown even if a control were reached.
function blockedInPreview(action) {
  if (!preview) return false;
  console.warn("agent preview is read-only; blocked:", action);
  return true;
}

const $ = (id) => document.getElementById(id);
const WEEKDAYS_JA = ["日", "月", "火", "水", "木", "金", "土"];
const TABS = ["availability", "board"];
const RETRY_HINT = "画面を再読み込みしてもう一度お試しください。";

let currentUser = null;
let own = { seeker: null, agent: null }; // the user's own seekers / agents rows
let view = null;            // "seeker" | "agent" (from the route)
let currentSeeker = null;   // { id, display_name, availability_url } shown in the detail view
let agentSeekers = null;    // cached { list, error } of seekers this agent is connected to
let agentNames = new Map(); // seeker view: agent id -> display_name (for hold chips)
let routeToken = 0;         // ignore results of superseded route renders
let lastDetailKey = null;   // reset forms when the shown seeker / view changes
let nameFormMode = null;    // "join" | "name" | "rename"
let currentTab = null;      // tab shown in the detail view
// Agent preview (AGENT_PREVIEW_ENABLED): while it is shown, view is "agent"
// but the signed-in user is the seeker. preview = { agentId } of the agent
// whose view is reproduced; previewAgents caches the seeker's connected
// agents ({ list, error }) while the preview is open.
let preview = null;
let previewAgents = null;

// Tentative holds (仮押さえ), table public.holds. Slots come from the
// seeker's availability.json, holds from Supabase; they are merged at
// render time. status: held | confirmed | declined. A hold blocks a slot
// when it is confirmed, or held and not yet expired (expires_at, 48 h after
// creation, set by the database; evaluated lazily here). The seeker answers
// held holds (rpc respond_to_hold); declined holds no longer block and are
// listed separately for 7 days after the response.
// Agents get their own holds with details and other agents' holds only as
// anonymous busy blocks (rpc seeker_busy_blocks: date and times only).
let availabilityRequest = 0; // ignore responses from superseded fetches
let recordsRequest = 0;
let availabilityData = null; // last availability.json payload
let activeHolds = [];        // held + confirmed holds with details (agent: own; seeker: all)
let declinedHolds = [];      // declined in the last 7 days, same visibility
let busyBlocks = [];         // agent view: other agents' holds, { date, start, end, busy: true }
let holdFormSlot = null;     // { date, start, end } of the slot the open hold form belongs to
let declineFormHold = null;  // hold the open decline form belongs to
const DECLINED_DAYS = 7;

// Double-submit guard: one run per key at a time. While an action runs its
// buttons are disabled (and, with a label, the first one shows it); they are
// restored afterwards. A second click or Enter during the request is ignored,
// so a record or hold is never created twice and the second request never
// produces a misleading error.
const runningActions = new Set();
async function guarded(key, buttons, action, label = null) {
  if (runningActions.has(key)) return;
  runningActions.add(key);
  const saved = buttons.filter(Boolean).map((b) => ({ b, disabled: b.disabled, text: b.textContent }));
  for (const { b } of saved) b.disabled = true;
  if (label && saved[0]) saved[0].b.textContent = label;
  try {
    await action();
  } finally {
    runningActions.delete(key);
    for (const { b, disabled, text } of saved) {
      b.disabled = disabled;
      b.textContent = text;
    }
  }
}
const SENDING = "送信中…";
const submitButton = (form) => form.querySelector('button[type="submit"]');

// Errors: Postgres / PostgREST text never reaches the screen.
function friendlyError(prefix, error) {
  if (error) console.error(prefix, error);
  return prefix + RETRY_HINT;
}

const seekerLabel = (s) => (s?.display_name ? `${s.display_name}さん` : "名前未設定の求職者");
const agentLabel = (id) => {
  const name = agentNames.get(id);
  return name ? `${name}さん` : "名前未設定のエージェント";
};

// ------------------------------------------------------------------ session

async function refreshSession() {
  const { data: { session } } = await supabaseClient.auth.getSession();
  const user = session?.user ?? null;
  if ((user?.id ?? null) !== (currentUser?.id ?? null)) {
    agentSeekers = null;
    agentNames = new Map();
    lastDetailKey = null;
    preview = null;
    previewAgents = null;
  }
  currentUser = user;
  $("app-message").textContent = "";
  $("login-section").classList.toggle("hidden", Boolean(currentUser));
  $("session-section").classList.toggle("hidden", !currentUser);
  if (!currentUser) {
    hideScreens();
    return;
  }
  $("current-user").textContent = currentUser.email;
  if (!(await loadOwnRows())) {
    hideScreens();
    $("current-role").textContent = "";
    $("app-message").textContent = friendlyError("利用者情報を読み込めませんでした。");
    return;
  }
  await route();
}

// The database rows decide the views; nothing is kept in localStorage.
async function loadOwnRows() {
  const [seeker, agent] = await Promise.all([
    supabaseClient.from("seekers").select("id, display_name, availability_url").eq("id", currentUser.id).maybeSingle(),
    supabaseClient.from("agents").select("id, display_name").eq("id", currentUser.id).maybeSingle(),
  ]);
  if (seeker.error || agent.error) {
    console.error("own rows", seeker.error, agent.error);
    return false;
  }
  own = { seeker: seeker.data, agent: agent.data };
  return true;
}

// ------------------------------------------------------------------ routing

function parseRoute(hash) {
  const h = String(hash || "");
  if (h === "#/" ) return { view: "agent", list: true };
  if (h === "#/preview") return { view: "agent", preview: true };
  let p = /^#\/preview\/([0-9a-fA-F-]{36})\/(availability|board)$/.exec(h);
  if (p) return { view: "agent", preview: true, agentId: p[1].toLowerCase(), tab: p[2] };
  let m = /^#\/me\/(availability|board)$/.exec(h);
  if (m) return { view: "seeker", tab: m[1] };
  m = /^#\/s\/([0-9a-fA-F-]{36})\/(availability|board)$/.exec(h);
  if (m) return { view: "agent", seekerId: m[1].toLowerCase(), tab: m[2] };
  return null;
}

const defaultRoute = () => (own.seeker ? "#/me/availability" : "#/");
const tabRoute = (tab) =>
  preview ? `#/preview/${preview.agentId}/${tab}` :
  view === "seeker" ? `#/me/${tab}` : `#/s/${currentSeeker.id}/${tab}`;

function hideScreens() {
  closeHoldForm();
  closeDeclineForm();
  closeDocs();
  $("docs-button").classList.add("hidden");
  $("seeker-docs-button").classList.add("hidden");
  for (const id of ["preview-bar", "join-section", "list-section", "detail-head", "tab-nav",
    "availability-section", "board-section"]) {
    $(id).classList.add("hidden");
  }
}

async function route() {
  const token = ++routeToken;
  hideScreens();
  if (!currentUser) return;
  if (!own.seeker && !own.agent) {
    view = null;
    renderAppbar();
    showNameForm("join");
    return;
  }
  const r = parseRoute(location.hash);
  if (r?.preview) {
    await routePreview(r, token);
    return;
  }
  preview = null;
  previewAgents = null;
  if (!r || (r.view === "seeker" && !own.seeker) || (r.view === "agent" && !own.agent)) {
    location.replace(defaultRoute()); // fires hashchange -> route()
    return;
  }
  view = r.view;
  renderAppbar();
  if (view === "agent" && !own.agent.display_name) {
    showNameForm("name");
    return;
  }
  if (r.list) {
    await showSeekerList(token);
    return;
  }
  if (view === "seeker") {
    currentSeeker = own.seeker;
  } else {
    const res = await getAgentSeekers();
    if (token !== routeToken) return;
    const seeker = (res.list || []).find((s) => s.id === r.seekerId);
    if (!seeker) {
      location.replace("#/"); // not one of this agent's seekers
      return;
    }
    currentSeeker = seeker;
  }
  showDetail(r.tab);
}

function renderAppbar() {
  $("current-role").textContent =
    preview ? "求職者としてログイン中（エージェントの見え方を表示中）" :
    view === "agent" ? "エージェントとしてログイン中" :
    view === "seeker" ? "求職者としてログイン中" : "";
  const both = Boolean(own.seeker && own.agent);
  $("view-switch").classList.toggle("hidden", !both || !view || Boolean(preview));
  $("view-switch").textContent = view === "agent" ? "求職者として表示" : "エージェントとして表示";
  $("preview-button").classList.toggle("hidden", !(AGENT_PREVIEW_ENABLED && own.seeker && view === "seeker"));
}

// ------------------------------------------------------------ agent preview

// The seeker's connected agents (seeker_agents + agents rows the seeker can
// read), sorted by name.
async function getPreviewAgents() {
  if (previewAgents && !previewAgents.error) return previewAgents;
  const links = await supabaseClient.from("seeker_agents").select("agent_id").eq("seeker_id", own.seeker.id);
  if (links.error) {
    console.error("seeker_agents", links.error);
    return (previewAgents = { list: null, error: true });
  }
  const ids = (links.data ?? []).map((l) => l.agent_id);
  if (ids.length === 0) return (previewAgents = { list: [], error: false });
  const agents = await supabaseClient.from("agents").select("id, display_name").in("id", ids);
  if (agents.error) {
    console.error("agents", agents.error);
    return (previewAgents = { list: null, error: true });
  }
  const list = (agents.data ?? []).sort((a, b) =>
    String(a.display_name ?? "").localeCompare(String(b.display_name ?? ""), "ja"));
  return (previewAgents = { list, error: false });
}

const agentOptionLabel = (a) => (a.display_name ? `${a.display_name}さん` : "名前未設定のエージェント");

// #/preview picks the first agent; #/preview/<agentId>/<tab> shows that
// agent's view of the seeker's own data. Only for a seeker, and only when
// the preview is enabled in config.js.
async function routePreview(r, token) {
  if (!AGENT_PREVIEW_ENABLED || !own.seeker) {
    preview = null;
    previewAgents = null;
    location.replace(defaultRoute());
    return;
  }
  const res = await getPreviewAgents();
  if (token !== routeToken) return;
  if (res.error || res.list.length === 0) {
    preview = null;
    view = "seeker";
    renderAppbar();
    // Already on the preview route: the button would only lead back here.
    $("preview-button").classList.add("hidden");
    showPreviewBar(null, res.error
      ? friendlyError("エージェントの一覧を読み込めませんでした。")
      : "つながっているエージェントがまだいないため、見え方を表示できません。");
    return;
  }
  const agent = res.list.find((a) => a.id === r.agentId);
  if (!agent) {
    location.replace(`#/preview/${res.list[0].id}/${r.tab ?? "availability"}`);
    return;
  }
  view = "agent";
  preview = { agentId: agent.id };
  currentSeeker = own.seeker;
  renderAppbar();
  showPreviewBar(res.list, "");
  showDetail(r.tab);
}

function showPreviewBar(agents, message) {
  $("preview-bar").classList.remove("hidden");
  $("preview-message").textContent = message;
  $("preview-agent-field").classList.toggle("hidden", !agents);
  const select = $("preview-agent");
  select.innerHTML = "";
  for (const a of agents ?? []) {
    const option = document.createElement("option");
    option.value = a.id;
    option.textContent = agentOptionLabel(a);
    option.selected = a.id === preview?.agentId;
    select.appendChild(option);
  }
}

// ------------------------------------------------------- join / agent name

function showNameForm(mode) {
  nameFormMode = mode;
  const titles = { join: "エージェントとして参加する", name: "お名前を設定してください", rename: "表示名の変更" };
  $("join-title").textContent = titles[mode];
  $("join-submit").textContent = mode === "join" ? "参加する" : "保存";
  $("join-cancel").classList.toggle("hidden", mode !== "rename");
  $("join-message").textContent = "";
  $("join-name").value = mode === "rename" ? (own.agent?.display_name ?? "") : "";
  $("join-section").classList.remove("hidden");
}

async function submitNameForm() {
  if (blockedInPreview("submitNameForm")) return;
  const name = $("join-name").value.trim();
  if (!name) {
    $("join-message").textContent = "お名前を入力してください。";
    return;
  }
  let failed = false;
  if (nameFormMode === "join") {
    // Creates the agents row only; the database connects it to the seeker.
    const { error } = await supabaseClient.from("agents").insert({ id: currentUser.id, display_name: name });
    failed = Boolean(error) && friendlyError("登録できませんでした。", error);
  } else {
    const { data, error } = await supabaseClient
      .from("agents").update({ display_name: name }).eq("id", currentUser.id).select("id");
    if (error || !data || data.length === 0) failed = friendlyError("保存できませんでした。", error);
  }
  if (failed) {
    $("join-message").textContent = failed;
    return;
  }
  agentSeekers = null;
  if (!(await loadOwnRows())) {
    $("join-message").textContent = friendlyError("利用者情報を読み込めませんでした。");
    return;
  }
  if (location.hash === "#/") await route();
  else location.hash = "#/";
}

// ------------------------------------------------------- agent: seeker list

async function getAgentSeekers() {
  if (agentSeekers && !agentSeekers.error) return agentSeekers;
  const links = await supabaseClient.from("seeker_agents").select("seeker_id").eq("agent_id", currentUser.id);
  if (links.error) {
    console.error("seeker_agents", links.error);
    return (agentSeekers = { list: null, error: true });
  }
  const ids = (links.data ?? []).map((l) => l.seeker_id);
  if (ids.length === 0) return (agentSeekers = { list: [], error: false });
  const seekers = await supabaseClient.from("seekers").select("id, display_name, availability_url").in("id", ids);
  if (seekers.error) {
    console.error("seekers", seekers.error);
    return (agentSeekers = { list: null, error: true });
  }
  const list = (seekers.data ?? []).sort((a, b) =>
    String(a.display_name ?? "").localeCompare(String(b.display_name ?? ""), "ja"));
  return (agentSeekers = { list, error: false });
}

async function showSeekerList(token) {
  $("list-section").classList.remove("hidden");
  $("my-name").textContent = own.agent?.display_name ?? "";
  $("seeker-list").innerHTML = "";
  $("list-empty").classList.add("hidden");
  $("list-message").textContent = "";
  agentSeekers = null; // the list always shows the current links
  const res = await getAgentSeekers();
  if (token !== routeToken) return;
  if (res.error) {
    $("list-message").textContent = friendlyError("求職者の一覧を読み込めませんでした。");
    return;
  }
  if (res.list.length === 0) {
    $("list-empty").classList.remove("hidden");
    return;
  }
  const ids = res.list.map((s) => s.id);
  // Summaries: own held / confirmed / recently declined holds; latest record
  // and the nearest upcoming 予定あり over the seeker's progress records
  // (shared with every connected agent).
  const [holds, records] = await Promise.all([
    supabaseClient.from("holds").select("seeker_id, status")
      .eq("agent_id", currentUser.id).in("seeker_id", ids).or(holdsVisibleFilter()),
    supabaseClient.from("progress_records").select("seeker_id, company, stage, status, next_at, updated_at")
      .in("seeker_id", ids).order("updated_at", { ascending: false }),
  ]);
  if (token !== routeToken) return;
  if (holds.error || records.error) {
    $("list-message").textContent = friendlyError("一部の情報を読み込めませんでした。", holds.error || records.error);
  }
  const now = Date.now();
  for (const s of res.list) {
    const mine = (holds.data ?? []).filter((h) => h.seeker_id === s.id);
    const counts = {
      held: mine.filter((h) => h.status === "held").length,
      confirmed: mine.filter((h) => h.status === "confirmed").length,
      declined: mine.filter((h) => h.status === "declined").length,
    };
    const recs = (records.data ?? []).filter((r) => r.seeker_id === s.id);
    const next = recs
      .map((r) => ({ r, at: scheduledAt(r, now) }))
      .filter((x) => x.at && !x.at.past)
      .sort((a, b) => a.at.date.getTime() - b.at.date.getTime())[0]?.r;
    $("seeker-list").appendChild(seekerRow(s, counts, recs[0], next, !records.error, now));
  }
}

function seekerRow(seeker, counts, latest, next, recordsLoaded, now) {
  const a = document.createElement("a");
  a.className = "seeker-row";
  a.href = `#/s/${seeker.id}/availability`;
  a.dataset.seekerId = seeker.id;
  const head = document.createElement("div");
  head.className = "seeker-row-head";
  const name = document.createElement("span");
  name.className = "seeker-name";
  name.textContent = seekerLabel(seeker);
  head.appendChild(name);
  const badges = [
    ["held", "", "仮押さえ中"],
    ["confirmed", " is-confirmed", "確定"],
    ["declined", " is-declined", "お断り"],
  ];
  for (const [key, modifier, label] of badges) {
    if (counts[key] > 0) {
      const badge = document.createElement("span");
      badge.className = "hold-badge" + modifier;
      badge.textContent = `${label} ${counts[key]}件`;
      head.appendChild(badge);
    }
  }
  a.appendChild(head);
  if (recordsLoaded) {
    const line = document.createElement("div");
    line.className = "seeker-row-line";
    if (latest) {
      line.append("最新の進捗：" + latest.company + " ", stageBadge(latest.stage));
      const status = statusSpan(latest, now);
      if (status) line.append(" ", status);
    } else {
      line.textContent = "進捗の記録はまだありません";
    }
    a.appendChild(line);
    if (next) {
      const n = document.createElement("div");
      n.className = "seeker-row-line muted";
      n.textContent = `次回：${next.company} ${next.stage} ${recordStatusText(next, now).text}`;
      a.appendChild(n);
    }
  }
  return a;
}

// ------------------------------------------------------------ detail view

function showDetail(tab) {
  const isAgent = view === "agent";
  currentTab = tab;
  const key = `${view}:${preview?.agentId ?? ""}:${currentSeeker.id}`;
  if (key !== lastDetailKey) {
    lastDetailKey = key;
    availabilityData = null;
    activeHolds = [];
    declinedHolds = [];
    busyBlocks = [];
    $("availability-days").innerHTML = "";
    $("records-body").innerHTML = "";
    resetForm();
    $("record-form-message").textContent = "";
    $("board-message").textContent = "";
    $("availability-message").textContent = "";
  }
  const label = seekerLabel(currentSeeker);
  $("detail-head").classList.toggle("hidden", !isAgent);
  // The preview has no seeker list to go back to; the preview bar's
  // 求職者画面に戻る takes its place.
  $("back-link").classList.toggle("hidden", Boolean(preview));
  $("detail-title").textContent = label;
  $("availability-heading").textContent = isAgent ? `${label}の空き時間` : "あなたの空き時間";
  $("availability-legend").classList.toggle("hidden", !isAgent);
  $("board-heading").textContent = isAgent ? `${label}の選考進捗` : "あなたの選考進捗";
  $("board-lead").textContent = isAgent
    ? `記録した進捗は、${label}と、${label}とつながっているエージェント全員に共有されます。`
    : "エージェントが記録した進捗です（閲覧のみ）。";
  $("record-form-card").classList.toggle("hidden", !isAgent || Boolean(preview));
  // 履歴書類: in the app bar on the seeker's own screen, next to the
  // seeker's name on an agent's screen.
  $("docs-button").classList.toggle("hidden", isAgent || !currentSeeker.availability_url);
  $("seeker-docs-button").classList.toggle("hidden", !isAgent || !currentSeeker.availability_url);

  $("tab-nav").classList.remove("hidden");
  for (const btn of document.querySelectorAll("#tab-nav [data-tab]")) {
    btn.setAttribute("aria-selected", String(btn.dataset.tab === tab));
  }
  $("availability-section").classList.toggle("hidden", tab !== "availability");
  $("board-section").classList.toggle("hidden", tab !== "board");
  if (tab === "availability") loadAvailability();
  else loadRecords();
}

// --------------------------------------------------------------- documents

// The seeker's PDFs, at fixed names next to the seeker's availability.json.
// Pilot: one seeker whose files the seeker uploads by hand; the product
// version needs per-seeker document management.
const DOCUMENTS = [
  { file: "resume.pdf", label: "履歴書（PDF）" },
  { file: "cv.pdf", label: "職務経歴書（PDF）" },
];
let docsRequest = 0;

// Resolved against the page too, so a relative availability_url works as it
// does for fetch().
function documentUrl(seeker, file) {
  try {
    return new URL(file, new URL(seeker.availability_url, window.location.href)).href;
  } catch {
    return null;
  }
}

// The query string gets past the GitHub Pages CDN cache (max-age=600), as for
// availability.json; the same URL is used for the check and the download.
const bustCache = (url) => url + (url.includes("?") ? "&" : "?") + "t=" + Date.now();

// "found" / "missing" (404) / "error" (anything else: offline, 5xx).
async function documentStatus(url) {
  try {
    const res = await fetch(url, { method: "HEAD", cache: "no-store" });
    if (res.ok) return "found";
    if (res.status === 404) return "missing";
    console.error("document check failed", url, res.status);
    return "error";
  } catch (err) {
    console.error("document check failed", url, err);
    return "error";
  }
}

async function openDocs() {
  if ($("docs-dialog").open || !currentSeeker?.availability_url) return;
  const request = ++docsRequest;
  const seeker = currentSeeker;
  $("docs-title").textContent = view === "agent" ? `${seekerLabel(seeker)}の履歴書類` : "あなたの履歴書類";
  $("docs-list").innerHTML = "";
  $("docs-message").textContent = "読み込み中…";
  $("docs-dialog").showModal();
  const docs = DOCUMENTS
    .map((d) => ({ ...d, url: documentUrl(seeker, d.file) }))
    .filter((d) => d.url)
    .map((d) => ({ ...d, url: bustCache(d.url) }));
  const statuses = await Promise.all(docs.map((d) => documentStatus(d.url)));
  if (request !== docsRequest || !$("docs-dialog").open) return;
  const available = docs.filter((_, i) => statuses[i] === "found");
  $("docs-message").textContent =
    statuses.includes("error") ? "履歴書類を読み込めませんでした。時間をおいて再度お試しください。" :
    available.length ? "" : "履歴書類はまだ登録されていません。";
  for (const d of available) {
    const a = document.createElement("a");
    a.className = "btn btn-secondary btn-block";
    a.href = d.url;
    a.download = d.file;
    a.textContent = d.label;
    $("docs-list").appendChild(a);
  }
}

function closeDocs() {
  $("docs-dialog").close();
}

// ------------------------------------------------------------ availability

async function loadAvailability() {
  const request = ++availabilityRequest;
  const seeker = currentSeeker;
  $("availability-message").textContent = "";
  if (!seeker.availability_url) {
    availabilityData = null;
    $("availability-updated").textContent = "";
    $("availability-days").innerHTML = "";
    $("availability-message").textContent = view === "agent"
      ? `${seekerLabel(seeker)}の空き時間はまだ共有されていません。`
      : "空き時間の共有が設定されていません。";
    return;
  }
  const holdsPromise = fetchHolds(seeker.id); // never rejects
  let data;
  try {
    // no-store skips the browser cache; the query string also gets past the
    // GitHub Pages CDN cache (max-age=600).
    const url = seeker.availability_url;
    const res = await fetch(url + (url.includes("?") ? "&" : "?") + "t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    data = await res.json();
    if (!data || !Array.isArray(data.days)) throw new Error("unexpected format");
  } catch (err) {
    if (request !== availabilityRequest) return;
    console.error("availability fetch failed", err);
    $("availability-updated").textContent = "";
    $("availability-days").innerHTML = "";
    $("availability-message").textContent = "空き時間を読み込めませんでした。時間をおいて再度お試しください。";
    return;
  }
  const holds = await holdsPromise;
  if (request !== availabilityRequest) return;
  availabilityData = data;
  activeHolds = holds.holds.filter((h) => h.status !== "declined");
  declinedHolds = holds.holds.filter((h) => h.status === "declined");
  busyBlocks = holds.busy;
  renderAvailability();
  if (holds.error) {
    $("availability-message").textContent = "仮押さえを読み込めませんでした。時間をおいて再度お試しください。";
  }
}

// Filtered explicitly by seeker (and, for agents, by owner). RLS stays the
// enforcement: an agent can only read its own holds in detail anyway.
// Agent preview: the seeker reads all of the seeker's holds (as on the
// seeker screen) and splitForPreview reproduces the chosen agent's view.
async function fetchHolds(seekerId) {
  const isAgent = view === "agent";
  const previewAgentId = preview?.agentId ?? null;
  const realAgent = isAgent && !previewAgentId;
  try {
    let q = supabaseClient
      .from("holds")
      .select("id, seeker_id, agent_id, date, start_time, end_time, company, memo, expires_at, status, responded_at, decline_reason")
      .eq("seeker_id", seekerId)
      .or(holdsVisibleFilter());
    if (realAgent) q = q.eq("agent_id", currentUser.id);
    q = q.order("date").order("start_time");
    const busyQ = realAgent
      ? supabaseClient.rpc("seeker_busy_blocks", { target_seeker: seekerId })
      : Promise.resolve({ data: [], error: null });
    const namesQ = isAgent ? Promise.resolve() : loadAgentNames();
    const [h, b] = await Promise.all([q, busyQ, namesQ]);
    if (h.error || b.error) console.error("holds", h.error, b.error);
    if (previewAgentId) {
      const split = splitForPreview(h.data ?? [], previewAgentId);
      return {
        holds: split.own.map(normalizeHold),
        busy: split.busy.map(normalizeBusy),
        error: Boolean(h.error),
      };
    }
    return {
      holds: (h.data ?? []).map(normalizeHold),
      busy: (b.data ?? []).map(normalizeBusy),
      error: Boolean(h.error || b.error),
    };
  } catch (err) {
    console.error("holds", err);
    return { holds: [], busy: [], error: true };
  }
}

// Agent preview: what the agent agentId would receive, from the seeker's
// rows (already limited by holdsVisibleFilter).
//   own:  the agent's own holds with details, every status (the holds
//         select policy "seeker or owning agent reads holds").
//   busy: other agents' held (unexpired) and confirmed (today or later,
//         JST) holds as date and times only (rpc seeker_busy_blocks).
//         Other agents' declined holds never reach the agent.
// Keep this in step with that policy and function: if either changes, the
// preview has to change too (see README, エージェントの見え方).
function splitForPreview(rows, agentId) {
  return {
    own: rows.filter((h) => h.agent_id === agentId),
    busy: rows
      .filter((h) => h.agent_id !== agentId && h.status !== "declined")
      .map((h) => ({ date: h.date, start_time: h.start_time, end_time: h.end_time })),
  };
}

async function loadAgentNames() {
  const { data, error } = await supabaseClient.from("agents").select("id, display_name");
  if (error) {
    console.error("agents", error);
    return;
  }
  agentNames = new Map((data ?? []).filter((a) => a.display_name).map((a) => [a.id, a.display_name]));
}

// Postgres returns time columns as "HH:MM:SS"; availability.json uses "HH:MM".
function normalizeHold(h) {
  return { ...h, date: String(h.date), start: String(h.start_time).slice(0, 5), end: String(h.end_time).slice(0, 5) };
}

function normalizeBusy(b) {
  const start = String(b.start_time).slice(0, 5);
  const end = String(b.end_time).slice(0, 5);
  return { busy: true, date: String(b.date), start, end, key: `busy:${b.date}:${start}:${end}` };
}

// Holds worth showing: held and unexpired, confirmed for today or later
// (JST), declined within the last DECLINED_DAYS days.
function holdsVisibleFilter() {
  const now = new Date();
  const weekAgo = new Date(now.getTime() - DECLINED_DAYS * 24 * 60 * 60 * 1000);
  return [
    `and(status.eq.held,expires_at.gt."${now.toISOString()}")`,
    `and(status.eq.confirmed,date.gte.${todayJst()})`,
    `and(status.eq.declined,responded_at.gt."${weekAgo.toISOString()}")`,
  ].join(",");
}

// Does this item take the time? Busy blocks are already filtered by the
// database; declined holds never block.
function isBlocking(h) {
  if (h.busy) return true;
  if (h.status === "confirmed") return true;
  return h.status === "held" && new Date(h.expires_at).getTime() > Date.now();
}

const itemKey = (h) => (h.busy ? h.key : h.id);

const toMinutes = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm ?? ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
const fromMinutes = (min) =>
  `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

// Split a free slot into free / held segments using the day's active holds
// and busy blocks.
function splitSlot(slot, dayHolds) {
  const slotStart = toMinutes(slot.start);
  const slotEnd = toMinutes(slot.end);
  const segments = [];
  let cursor = slotStart;
  const sorted = [...dayHolds].sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
  for (const hold of sorted) {
    const hs = Math.max(toMinutes(hold.start), cursor);
    const he = Math.min(toMinutes(hold.end), slotEnd);
    if (he <= hs) continue;
    if (hs > cursor) segments.push({ start: fromMinutes(cursor), end: fromMinutes(hs) });
    segments.push({ start: fromMinutes(hs), end: fromMinutes(he), hold });
    cursor = he;
  }
  if (cursor < slotEnd) segments.push({ start: fromMinutes(cursor), end: fromMinutes(slotEnd) });
  return segments;
}

// Does the item lie wholly within the day's free slots (possibly across
// adjacent slots)?
function withinSlots(item, slots) {
  const start = toMinutes(item.start);
  const end = toMinutes(item.end);
  let covered = 0;
  for (const slot of slots) {
    covered += Math.max(0, Math.min(end, toMinutes(slot.end)) - Math.max(start, toMinutes(slot.start)));
  }
  return covered >= end - start;
}

// Marks a hold or busy block that is only partly inside the free time.
function partialLabel() {
  const label = document.createElement("span");
  label.className = "partial-label";
  label.textContent = "一部が空き時間外";
  return label;
}

function formatDayHeading(date) {
  const [y, m, d] = String(date).split("-").map(Number);
  const weekday = WEEKDAYS_JA[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${m}/${d}（${weekday}）`;
}

function renderAvailability() {
  const data = availabilityData;
  if (!data) return;
  $("availability-updated").textContent = "最終更新：" + formatGeneratedAt(data.generated_at);
  const container = $("availability-days");
  container.innerHTML = "";
  const holds = activeHolds.filter(isBlocking);
  const items = holds.concat(busyBlocks);
  const days = data.days.map((day) => ({
    date: String(day.date),
    slots: Array.isArray(day.slots) ? day.slots : [],
  }));
  // A hold (with details) whose day is no longer in availability.json is
  // still listed.
  for (const hold of holds) {
    if (!days.some((day) => day.date === hold.date)) days.push({ date: hold.date, slots: [] });
  }
  days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  for (const day of days) {
    const section = document.createElement("section");
    section.className = "avail-day";
    section.dataset.date = day.date;
    const h = document.createElement("h3");
    h.textContent = formatDayHeading(day.date);
    section.appendChild(h);
    const dayItems = items.filter((item) => item.date === day.date);
    if (day.slots.length === 0) {
      const none = document.createElement("span");
      none.className = "avail-none";
      none.textContent = "空きがありません";
      section.appendChild(none);
    }
    // Each hold or busy block is drawn once. One that lies wholly within the
    // free slots is drawn in its slot as before; one that only partly
    // overlaps them (e.g. the calendar changed after it was placed, or it
    // spans two slots) is drawn in the first slot it touches and marked
    // 一部が空き時間外, with its full time. The free segments around it are
    // still cut by every slot it touches.
    const shown = new Set();
    for (const slot of day.slots) {
      const row = document.createElement("div");
      row.className = "avail-row";
      for (const seg of splitSlot(slot, dayItems)) {
        if (seg.hold) {
          const key = itemKey(seg.hold);
          if (shown.has(key)) continue; // already drawn in an earlier slot
          shown.add(key);
          const partial = !withinSlots(seg.hold, day.slots);
          row.appendChild(seg.hold.busy ? busyChip(seg.hold, partial) : holdChip(seg.hold, partial));
        } else {
          row.appendChild(freeChip(day.date, slot, seg));
        }
      }
      if (row.childElementCount > 0) section.appendChild(row);
    }
    // Holds that no longer fall inside any current free slot (e.g. the
    // calendar changed after the hold was placed). Holds with details only.
    const outside = dayItems.filter((item) => !item.busy && !shown.has(item.id));
    if (outside.length > 0) {
      const row = document.createElement("div");
      row.className = "avail-row";
      const label = document.createElement("span");
      label.className = "avail-row-label";
      label.textContent = "空き時間外の仮押さえ・確定：";
      row.appendChild(label);
      for (const hold of outside) row.appendChild(holdChip(hold));
      section.appendChild(row);
    }
    container.appendChild(section);
  }
  renderDeclined(container);
}

// Declined holds: read-only list at the bottom, not drawn inside slots.
function renderDeclined(container) {
  if (declinedHolds.length === 0) return;
  const section = document.createElement("section");
  section.className = "avail-day declined-list";
  const h = document.createElement("h3");
  h.textContent = view === "seeker"
    ? `お断りした仮押さえ（${DECLINED_DAYS}日間表示）`
    : `お断りされた仮押さえ（${DECLINED_DAYS}日間表示）`;
  section.appendChild(h);
  const row = document.createElement("div");
  row.className = "avail-row";
  for (const hold of declinedHolds) row.appendChild(holdChip(hold));
  section.appendChild(row);
  container.appendChild(section);
}

// Free part of a slot. Agents can click it to open the hold form, unless
// the time has already passed (greyed out, not clickable).
function freeChip(date, slot, seg) {
  const text = `${seg.start}–${seg.end}`;
  const past = earliestHoldStart(date) >= toMinutes(seg.end);
  if (view !== "agent" || past || preview) {
    const chip = document.createElement("span");
    chip.className = "avail-slot" + (past ? " is-past" : "");
    chip.textContent = text;
    if (past && view === "agent") chip.title = "過ぎた時間は仮押さえできません";
    return chip;
  }
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "avail-slot";
  btn.textContent = text;
  btn.title = "この空き時間を仮押さえする";
  btn.addEventListener("click", () => openHoldForm(date, slot, seg));
  return btn;
}

// Another agent's hold: time only. Not clickable; no company, memo, agent
// or expiry (the data never reaches the client).
function busyChip(block, partial = false) {
  const chip = document.createElement("span");
  chip.className = "busy-chip";
  chip.textContent = `予定あり ${block.start}–${block.end}`;
  if (partial) chip.append(" ", partialLabel());
  return chip;
}

// Hold with details. held: amber, expiry; confirmed: green, confirmed at;
// declined: grey, with the reason (read-only).
// Seeker actions: held -> 確定する / お断りする; confirmed -> 解除.
// Agent actions: own held -> 取消 (confirmed and declined: none).
function holdChip(hold, partial = false) {
  const status = hold.status || "held";
  const chip = document.createElement("span");
  chip.className = "hold-chip" + (status === "held" ? "" : ` is-${status}`);
  chip.dataset.holdId = hold.id;
  chip.dataset.status = status;
  // Split into spans for layout only; the chip's textContent reads e.g.
  // "仮押さえ中 HH:MM–HH:MM [一部が空き時間外 ]企業（期限 M/D HH:MM）[ エージェント][ メモ：…][buttons]".
  const part = (className, text) => {
    const span = document.createElement("span");
    span.className = className;
    span.textContent = text;
    return span;
  };
  const badge = { held: "仮押さえ中", confirmed: "確定", declined: "お断り" }[status] ?? "仮押さえ中";
  const time = status === "declined"
    ? `${formatDayHeading(hold.date)} ${hold.start}–${hold.end}`
    : `${hold.start}–${hold.end}`;
  chip.append(part("hold-badge", badge), " ", part("hold-time", time), " ");
  if (partial) chip.append(partialLabel(), " ");
  chip.append(part("hold-company", hold.company));
  if (status === "held") chip.append(part("hold-expiry", `（期限 ${formatJstShort(hold.expires_at)}）`));
  else if (status === "confirmed") chip.append(part("hold-expiry", `（確定 ${formatJstShort(hold.responded_at)}）`));
  if (view === "seeker") chip.append(" ", part("hold-agent", agentLabel(hold.agent_id)));
  if (status === "declined") {
    chip.append(part("hold-memo", " 理由：" + (hold.decline_reason || "（記載なし）")));
  } else if (hold.memo) {
    chip.append(part("hold-memo", " メモ：" + hold.memo));
  }

  const buttons = [];
  const button = (text, className, onClick) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-small" + className;
    btn.textContent = text;
    btn.addEventListener("click", onClick);
    buttons.push(btn);
  };
  // Requests on one hold run one at a time (see guarded).
  const send = (action) => () => guarded(`hold:${hold.id}`, buttons, action);
  if (view === "seeker" && status === "held") {
    button("確定する", " btn-confirm", send(() => confirmHold(hold)));
    button("お断りする", "", () => openDeclineForm(hold));
  } else if (view === "seeker" && status === "confirmed") {
    button("解除", "", send(() => deleteHold(hold, "解除")));
  } else if (view === "agent" && !preview && status === "held" && hold.agent_id === currentUser?.id) {
    button("取消", "", send(() => deleteHold(hold, "取消")));
  }
  if (buttons.length > 0) {
    const actions = document.createElement("span");
    actions.className = "hold-actions";
    actions.append(...buttons);
    chip.appendChild(actions);
  }
  return chip;
}

const holdSummary = (hold) => `${formatDayHeading(hold.date)} ${hold.start}–${hold.end} ${hold.company}`;

// Seeker: 解除 (confirmed holds only; the agent is emailed by the
// database). Agent: 取消 (own held holds; no mail).
async function deleteHold(hold, verb) {
  if (blockedInPreview("deleteHold")) return;
  const question = hold.status === "confirmed"
    ? `${holdSummary(hold)} の確定済みの仮押さえを解除しますか？エージェントにメールで通知されます。`
    : `${holdSummary(hold)} の仮押さえを${verb}しますか？`;
  if (!window.confirm(question)) return;
  // .select() returns the deleted rows, so a delete that RLS filtered out
  // (zero rows, no error) is reported instead of silently "succeeding".
  const { data, error } = await supabaseClient.from("holds").delete().eq("id", hold.id).select("id");
  let message;
  if (error) message = friendlyError(`${verb}できませんでした。`, error);
  else if (!data || data.length === 0) {
    message = `${verb}できませんでした。すでに解除・取消されているか、状態が変わった可能性があります。最新の状態を表示しました。`;
  } else if (hold.status === "confirmed") {
    message = "確定済みの仮押さえを解除しました。エージェントにメールでお知らせします。";
  } else message = `仮押さえを${verb}しました。`;
  await loadAvailability();
  $("availability-message").textContent = message;
}

// Seeker answers a held hold. Errors (expired, already answered, ...) get
// one fixed message; the database text is never shown.
async function respondToHold(hold, decision, reason) {
  if (blockedInPreview("respondToHold")) return false;
  const { error } = await supabaseClient.rpc("respond_to_hold", {
    p_hold_id: hold.id,
    p_decision: decision,
    p_reason: reason ?? null,
  });
  if (error) console.error("respond_to_hold", error);
  return !error;
}

const RESPOND_FAILED = "回答できませんでした。期限切れか、すでに回答済みの可能性があります。最新の状態を表示しました。";

async function confirmHold(hold) {
  if (blockedInPreview("confirmHold")) return;
  if (!window.confirm(`${holdSummary(hold)} の仮押さえを確定しますか？エージェントにメールで通知されます。`)) return;
  const ok = await respondToHold(hold, "confirmed");
  await loadAvailability();
  $("availability-message").textContent = ok
    ? "仮押さえを確定しました。エージェントにメールでお知らせします。Googleカレンダーへの登録はご自身で行ってください。"
    : RESPOND_FAILED;
}

function openDeclineForm(hold) {
  if (blockedInPreview("openDeclineForm")) return;
  if ($("decline-form-section").open) return;
  declineFormHold = hold;
  $("decline-form").reset();
  $("decline-form-error").textContent = "";
  $("decline-form-hold").textContent = holdSummary(hold);
  $("decline-form-section").showModal();
  $("decline-reason").focus();
}

// The forms are modal dialogs. 閉じる, Esc and route changes all close the
// dialog; its close event (below) clears the form's state.
function closeDeclineForm() {
  $("decline-form-section").close();
}

function openHoldForm(date, slot, seg) {
  if (blockedInPreview("openHoldForm")) return;
  if ($("hold-form-section").open) return;
  // The page may have stayed open while this free time passed (tab switches
  // no longer redraw it). Redraw instead of opening a form with no valid start.
  const earliest = earliestHoldStart(date);
  if (earliest >= toMinutes(seg.end)) {
    renderAvailability();
    $("availability-message").textContent = "この空き時間はもう過ぎています。表示を更新しました。";
    return;
  }
  holdFormSlot = { date, start: slot.start, end: slot.end };
  $("hold-form").reset();
  $("hold-form-error").textContent = "";
  $("hold-form-slot").textContent = `${formatDayHeading(date)} 空き ${slot.start}–${slot.end}`;
  // Today the default start is the next 5-minute mark after now.
  const start = fromMinutes(Math.max(toMinutes(seg.start), earliest));
  $("hold-date").value = date;
  $("hold-start").value = start;
  $("hold-end").value = defaultHoldEnd(start, seg.end);
  $("hold-form-section").showModal();
  $("hold-company").focus();
}

// Default end: start + 60 minutes, kept within the free part being held.
function defaultHoldEnd(start, limit) {
  const s = toMinutes(start);
  if (Number.isNaN(s)) return "";
  const end = Math.min(s + 60, toMinutes(limit), 24 * 60 - 1);
  return fromMinutes(end);
}

function closeHoldForm() {
  $("hold-form-section").close();
}

// Client-side checks; the database enforces range, company and overlap again.
// Only the agent's own holds carry a company; busy blocks are named generically.
function validateHold(slot, start, end, company) {
  if (!company) return "企業名を入力してください。";
  const s = toMinutes(start);
  const e = toMinutes(end);
  if (Number.isNaN(s) || Number.isNaN(e)) return "開始・終了時刻を入力してください。";
  if (e <= s) return "終了時刻は開始時刻より後にしてください。";
  if (startsInPast(slot.date, s)) return "過ぎた時刻には仮押さえできません。開始時刻を現在より後にしてください。";
  if (s < toMinutes(slot.start) || e > toMinutes(slot.end)) {
    return `空き時間（${slot.start}–${slot.end}）の範囲内で指定してください。`;
  }
  const clash = activeHolds.concat(busyBlocks).find((h) =>
    isBlocking(h) && h.date === slot.date && toMinutes(h.start) < e && s < toMinutes(h.end));
  if (clash?.busy) return `ほかの予定（${clash.start}–${clash.end}）と重なっています。`;
  if (clash) return `既存の仮押さえ（${clash.start}–${clash.end} ${clash.company}）と重なっています。`;
  return null;
}

// "2026-12-10T14:00:00+00:00" -> "12/10 23:00" in JST.
function formatJstShort(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value ?? "");
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo", month: "numeric", day: "numeric",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}

// "2026-12-08T02:29:00+09:00" -> "2026/12/08 02:29" in JST.
function formatGeneratedAt(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value ?? "");
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  return `${parts.year}/${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}

// Minutes since 00:00 JST, now.
function nowMinutesJst() {
  const p = jstParts(new Date());
  return Number(p.hour) * 60 + Number(p.minute);
}

// Holds may not start in the past: not on an earlier day, and today not at
// or before the current minute. Checked here only for now; the database
// check is planned as the first migration once migrations are applied by
// CI (Step 3).
function startsInPast(date, startMinutes) {
  const today = todayJst();
  return date < today || (date === today && startMinutes <= nowMinutesJst());
}

// Earliest start offered on a date, in minutes: none on past days, the next
// 5-minute mark after now today (the time inputs step by 5 minutes), any
// time on later days.
function earliestHoldStart(date) {
  const today = todayJst();
  if (date < today) return Infinity;
  if (date > today) return 0;
  return Math.floor(nowMinutesJst() / 5) * 5 + 5;
}

// Today's date in JST as "YYYY-MM-DD".
function todayJst() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

// ------------------------------------------------------------------- board

// Progress status (status / next_at, see schema.sql "Progress status").
// Terminal stages carry neither; every other stage has a status, and
// next_at is set exactly when the status is scheduled. Stored as codes,
// labelled here.
const TERMINAL_STAGES = new Set(["内定", "見送り", "辞退"]);
const STATUS_LABELS = { unscheduled: "日程調整中", scheduled: "予定あり", awaiting_result: "結果待ち" };
const STATUS_VALUES = Object.keys(STATUS_LABELS);

// JST calendar / clock parts of a Date, as zero-padded strings.
function jstParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute };
}

// A scheduled record's datetime, or null. A JST time of exactly 00:00 is
// the "time unknown" marker (bare dates from the 2026-12-10 backfill; the form
// rejects 00:00): it counts as past only once that JST day has ended.
// Otherwise the record is past from its start time.
function scheduledAt(r, now = Date.now()) {
  if (!r || TERMINAL_STAGES.has(r.stage) || r.status !== "scheduled" || !r.next_at) return null;
  const date = new Date(r.next_at);
  if (Number.isNaN(date.getTime())) return null;
  const p = jstParts(date);
  const marker = p.hour === "00" && p.minute === "00";
  const endsAt = marker ? date.getTime() + 24 * 60 * 60 * 1000 : date.getTime();
  return { date, parts: p, marker, past: endsAt <= now };
}

// The status text shown next to the stage badge, everywhere a record is
// shown. state drives the styling (data-state); null means show nothing.
function recordStatusText(r, now = Date.now()) {
  const none = { text: "", state: null };
  if (!r || TERMINAL_STAGES.has(r.stage)) return none;
  if (r.status === "unscheduled") return { text: STATUS_LABELS.unscheduled, state: "unscheduled" };
  if (r.status === "awaiting_result") return { text: STATUS_LABELS.awaiting_result, state: "awaiting" };
  const at = scheduledAt(r, now);
  if (!at) return none;
  const { parts: p, marker } = at;
  const time = `${p.hour}:${p.minute}`;
  if (at.past) {
    const md = `${Number(p.month)}/${Number(p.day)}`;
    return { text: marker ? `${md} 終了・結果待ち` : `${md} ${time} 終了・結果待ち`, state: "finished" };
  }
  const day = formatDayHeading(`${p.year}-${p.month}-${p.day}`);
  return { text: marker ? day : `${day}${time}〜`, state: "scheduled" };
}

function stageBadge(stage) {
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.dataset.stage = stage;
  badge.textContent = stage;
  return badge;
}

function statusSpan(r, now) {
  const { text, state } = recordStatusText(r, now);
  if (!text) return null;
  const span = document.createElement("span");
  span.className = "rec-status";
  span.dataset.state = state;
  span.textContent = text;
  return span;
}

// All of the seeker's records, for the seeker and for every connected
// agent. No attribution: updated_by is not selectable through the API.
async function loadRecords() {
  const request = ++recordsRequest;
  const isAgent = view === "agent";
  const { data, error } = await supabaseClient
    .from("progress_records")
    .select("id, company, role, stage, status, next_at, memo, updated_at")
    .eq("seeker_id", currentSeeker.id)
    .order("updated_at", { ascending: false });
  if (request !== recordsRequest) return;
  if (error) {
    $("board-message").textContent = friendlyError("進捗を読み込めませんでした。", error);
    return;
  }
  $("board-message").textContent = "";
  const body = $("records-body");
  body.innerHTML = "";
  if (data.length === 0) {
    const tr = document.createElement("tr");
    tr.className = "empty-row";
    const td = document.createElement("td");
    td.colSpan = 5;
    td.textContent = preview ? "まだ記録がありません。"
      : isAgent ? "まだ記録がありません。下のフォームから追加できます。"
      : "エージェントが記録すると、ここに表示されます。";
    tr.appendChild(td);
    body.appendChild(tr);
  }
  // Each row is drawn as a card by styles.css; the classes only place cells.
  // The stage cell holds the badge and the status text together.
  const now = Date.now();
  const cellClass = { company: "rec-company", role: "rec-role", stage: "rec-stage", memo: "rec-memo" };
  for (const r of data) {
    const tr = document.createElement("tr");
    for (const key of ["company", "role", "stage", "memo"]) {
      const td = document.createElement("td");
      td.className = cellClass[key];
      if (key === "stage" && r.stage) {
        td.appendChild(stageBadge(r.stage));
        const status = statusSpan(r, now);
        if (status) td.append(" ", status);
      } else {
        td.textContent = r[key] ?? "";
      }
      tr.appendChild(td);
    }
    const td = document.createElement("td");
    td.className = "rec-actions";
    if (isAgent && !preview) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-small btn-secondary";
      btn.textContent = "編集";
      btn.addEventListener("click", () => fillForm(r));
      td.appendChild(btn);
    }
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

const checkedStatus = () => document.querySelector('input[name="record-status"]:checked')?.value ?? null;

function setStatus(value) {
  for (const input of document.querySelectorAll('input[name="record-status"]')) {
    input.checked = input.value === value;
  }
}

// Stored next_at -> "YYYY-MM-DDTHH:MM" (JST wall clock) for datetime-local.
function toJstLocalInput(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const p = jstParts(date);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

// Field visibility follows the stage and the status. Hidden fields are
// cleared, so the payload never carries a value the user cannot see.
function syncRecordForm() {
  const terminal = TERMINAL_STAGES.has($("record-stage").value);
  $("record-status-field").classList.toggle("hidden", terminal);
  if (terminal) setStatus(null);
  const scheduled = !terminal && checkedStatus() === "scheduled";
  $("record-next-at-field").classList.toggle("hidden", !scheduled);
  if (!scheduled) {
    $("record-next-at").value = "";
    $("record-next-at-hint").classList.add("hidden");
  }
}

// Client checks; the database CHECKs enforce the same rules (23514).
// Past datetimes are allowed (editing an old record's memo must work).
function validateRecord(stage, status, nextAt) {
  if (TERMINAL_STAGES.has(stage)) return null;
  if (!STATUS_VALUES.includes(status)) return "状況を選んでください。";
  if (status !== "scheduled") return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(nextAt)) return "日時を入力してください。";
  if (nextAt.slice(11) === "00:00") return "時刻を入力してください。";
  return null;
}

function fillForm(r) {
  if (blockedInPreview("fillForm")) return;
  $("record-id").value = r.id;
  $("record-company").value = r.company;
  $("record-role").value = r.role ?? "";
  $("record-stage").value = r.stage;
  setStatus(TERMINAL_STAGES.has(r.stage) ? null : r.status);
  syncRecordForm();
  if (checkedStatus() === "scheduled" && r.next_at) {
    const local = toJstLocalInput(r.next_at);
    $("record-next-at").value = local;
    // 00:00 marker (date without a time): saving needs a real time.
    $("record-next-at-hint").classList.toggle("hidden", local.slice(11) !== "00:00");
  }
  $("record-memo").value = r.memo ?? "";
  $("form-title").textContent = "編集";
  $("form-cancel").classList.remove("hidden");
  $("record-form-message").textContent = "";
}

function resetForm() {
  $("record-form").reset();
  $("record-id").value = "";
  $("form-title").textContent = currentSeeker ? `${seekerLabel(currentSeeker)}の進捗を追加` : "進捗を追加";
  $("form-cancel").classList.add("hidden");
  syncRecordForm();
}

// ------------------------------------------------------------------ events

$("login-form").addEventListener("submit", (e) => {
  e.preventDefault();
  guarded("login", [submitButton(e.target)], sendLoginLink, SENDING);
});

async function sendLoginLink() {
  const email = $("login-email").value;
  const { error } = await supabaseClient.auth.signInWithOtp({
    email,
    options: {
      emailRedirectTo: window.location.origin + window.location.pathname,
    },
  });
  if (error) console.error("signInWithOtp", error);
  $("login-message").textContent = error
    ? "ログインリンクを送信できませんでした。時間をおいてもう一度お試しください。"
    : "ログインリンクを送信しました。メールを確認してください。";
}

$("logout-button").addEventListener("click", async () => {
  await supabaseClient.auth.signOut();
  own = { seeker: null, agent: null };
  view = null;
  currentSeeker = null;
  history.replaceState(null, "", window.location.pathname + window.location.search);
  await refreshSession();
});

$("docs-button").addEventListener("click", openDocs);
$("seeker-docs-button").addEventListener("click", openDocs);
$("docs-close").addEventListener("click", closeDocs);
$("docs-dialog").addEventListener("close", () => {
  docsRequest++;
  $("docs-list").innerHTML = "";
  $("docs-message").textContent = "";
});

// The app bar has two rows and grows when its text or buttons wrap on a
// narrow screen. The tabs stick just below it, so keep --appbar-h equal to
// the bar's real height. Without ResizeObserver the CSS default stays.
if (typeof ResizeObserver === "function") {
  const appbar = document.querySelector(".appbar");
  new ResizeObserver(() => {
    if (appbar.offsetHeight > 0) {
      document.documentElement.style.setProperty("--appbar-h", `${appbar.offsetHeight}px`);
    }
  }).observe(appbar);
}

$("view-switch").addEventListener("click", () => {
  location.hash = view === "agent" ? "#/me/availability" : "#/";
});
$("preview-button").addEventListener("click", () => {
  location.hash = "#/preview";
});
$("preview-exit").addEventListener("click", () => {
  location.hash = "#/me/availability";
});
$("preview-agent").addEventListener("change", (e) => {
  location.hash = `#/preview/${e.target.value}/${currentTab ?? "availability"}`;
});

for (const btn of document.querySelectorAll("#tab-nav [data-tab]")) {
  btn.addEventListener("click", () => {
    if (TABS.includes(btn.dataset.tab) && currentSeeker) location.hash = tabRoute(btn.dataset.tab);
  });
}

$("join-form").addEventListener("submit", (e) => {
  e.preventDefault();
  guarded("join", [submitButton(e.target), $("join-cancel")], submitNameForm, SENDING);
});
$("join-cancel").addEventListener("click", () => route());
$("my-name-edit").addEventListener("click", () => {
  $("list-section").classList.add("hidden");
  showNameForm("rename");
});
$("list-reload").addEventListener("click", () => route());

$("form-cancel").addEventListener("click", resetForm);

// Changing the stage of an existing record clears its status and datetime:
// they described the previous stage and must be chosen again.
$("record-stage").addEventListener("change", () => {
  if ($("record-id").value) setStatus(null);
  syncRecordForm();
});
for (const input of document.querySelectorAll('input[name="record-status"]')) {
  input.addEventListener("change", syncRecordForm);
}
$("record-next-at").addEventListener("input", () => $("record-next-at-hint").classList.add("hidden"));

$("hold-cancel").addEventListener("click", closeHoldForm);
$("decline-cancel").addEventListener("click", closeDeclineForm);
$("hold-form-section").addEventListener("close", () => {
  holdFormSlot = null;
  $("hold-form-error").textContent = "";
});
// While a form is being sent, 閉じる is disabled and Esc does nothing, so the
// send cannot finish into (and close) a form opened in the meantime.
$("hold-form-section").addEventListener("cancel", (e) => {
  if (runningActions.has("hold-form")) e.preventDefault();
});
$("decline-form-section").addEventListener("cancel", (e) => {
  if (declineFormHold && runningActions.has(`hold:${declineFormHold.id}`)) e.preventDefault();
});
$("decline-form-section").addEventListener("close", () => {
  declineFormHold = null;
  $("decline-form-error").textContent = "";
});

// The reason is optional; the database trims it, collapses control
// characters and limits it to 200 characters.
$("decline-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const hold = declineFormHold;
  if (!hold) return;
  // Same key as the hold's own buttons: 確定する cannot run meanwhile.
  guarded(`hold:${hold.id}`, [submitButton(e.target), $("decline-cancel")], () => submitDecline(hold), SENDING);
});

async function submitDecline(hold) {
  if (blockedInPreview("submitDecline")) return;
  const reason = $("decline-reason").value.replace(/\s+/g, " ").trim();
  if (reason.length > 200) {
    $("decline-form-error").textContent = "理由は200字以内で入力してください。";
    return;
  }
  if (view !== "seeker") {
    closeDeclineForm();
    return;
  }
  const ok = await respondToHold(hold, "declined", reason || null);
  // Reload first: the open form keeps the page behind it blocked until the
  // list no longer offers this hold.
  await loadAvailability();
  closeDeclineForm();
  $("availability-message").textContent = ok
    ? "仮押さえをお断りしました。エージェントにメールでお知らせします。"
    : RESPOND_FAILED;
}

$("hold-start").addEventListener("change", () => {
  if (!holdFormSlot) return;
  $("hold-end").value = defaultHoldEnd($("hold-start").value, holdFormSlot.end);
});

$("hold-form").addEventListener("submit", (e) => {
  e.preventDefault();
  guarded("hold-form", [submitButton(e.target), $("hold-cancel")], submitHoldForm, SENDING);
});

async function submitHoldForm() {
  if (blockedInPreview("submitHoldForm")) return;
  const slot = holdFormSlot;
  if (!slot) return;
  const start = $("hold-start").value.slice(0, 5);
  const end = $("hold-end").value.slice(0, 5);
  const company = $("hold-company").value.trim();
  const memo = $("hold-memo").value.trim();
  const invalid = validateHold(slot, start, end, company);
  if (invalid) {
    $("hold-form-error").textContent = invalid;
    return;
  }
  if (view !== "agent" || !currentSeeker) {
    closeHoldForm();
    location.hash = "#/";
    return;
  }
  const { data, error } = await supabaseClient
    .from("holds")
    .insert({
      seeker_id: currentSeeker.id,
      agent_id: currentUser.id,
      date: slot.date,
      start_time: start,
      end_time: end,
      company,
      memo: memo || null,
    })
    .select()
    .single();
  if (error) {
    if (error.code === "23P01") console.error("hold overlap", error);
    $("hold-form-error").textContent = error.code === "23P01"
      ? "ほかの予定と時間が重なっています。最新の状態を表示しました。"
      : friendlyError("仮押さえできませんでした。", error);
    // Show whatever is held now (e.g. a hold placed meanwhile).
    await loadAvailability();
    return;
  }
  await loadAvailability();
  closeHoldForm();
  $("availability-message").textContent =
    `仮押さえしました（期限 ${formatJstShort(data.expires_at)}）。`;
}

$("record-form").addEventListener("submit", (e) => {
  e.preventDefault();
  guarded("record-form", [submitButton(e.target), $("form-cancel")], submitRecordForm, SENDING);
});

async function submitRecordForm() {
  if (blockedInPreview("submitRecordForm")) return;
  if (view !== "agent" || !currentSeeker) {
    $("record-form-message").textContent = "求職者を選び直してください。";
    location.hash = "#/";
    return;
  }
  const stage = $("record-stage").value;
  const status = TERMINAL_STAGES.has(stage) ? null : checkedStatus();
  const nextAt = $("record-next-at").value.slice(0, 16);
  const invalid = validateRecord(stage, status, nextAt);
  if (invalid) {
    $("record-form-message").textContent = invalid;
    return;
  }
  const payload = {
    company: $("record-company").value,
    role: $("record-role").value || null,
    stage,
    status,
    // Asia/Tokyo wall clock with an explicit offset, never browser-local.
    next_at: status === "scheduled" ? `${nextAt}:00+09:00` : null,
    memo: $("record-memo").value || null,
    // updated_by is set by the database (trigger), never by the client.
  };
  const id = $("record-id").value;
  let message = "保存しました。";
  let ok = true;
  if (id) {
    const { data, error } = await supabaseClient
      .from("progress_records").update(payload).eq("id", id).eq("seeker_id", currentSeeker.id).select("id");
    if (error) { ok = false; message = friendlyError("保存できませんでした。", error); }
    else if (!data || data.length === 0) { ok = false; message = "保存できませんでした。最新の状態を表示しました。"; }
  } else {
    const { error } = await supabaseClient
      .from("progress_records")
      .insert({ ...payload, seeker_id: currentSeeker.id });
    if (error) { ok = false; message = friendlyError("保存できませんでした。", error); }
  }
  if (ok) resetForm();
  await loadRecords();
  $("record-form-message").textContent = message;
}

window.addEventListener("hashchange", () => {
  if (currentUser) route();
});

// Re-render only when the signed-in user changes. supabase-js also reports
// SIGNED_IN each time the browser tab becomes visible again, and
// TOKEN_REFRESHED about once an hour, for the same user; re-rendering then
// closed an open hold / decline form and lost what was typed in it.
supabaseClient.auth.onAuthStateChange((event, session) => {
  if ((session?.user?.id ?? null) === (currentUser?.id ?? null)) return;
  refreshSession();
});
refreshSession();
