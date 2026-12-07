// job-agent-coordinator progress board.
// Requires config.js (see config.example.js) and the schema in
// ../supabase/schema.sql applied to the Supabase project.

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

const $ = (id) => document.getElementById(id);
const ROLE_STORAGE_KEY = "job-agent-coordinator-role";

let currentUser = null;
let currentRole = null;     // "seeker" | "agent"
let currentSeekerId = null; // seeker whose records the board shows / writes
let activeTab = null;       // "availability" | "board"; null until first entry after login

// Published by the availability demo generator next to the public demo page.
const AVAILABILITY_URL = "https://lithium3812.github.io/ss-demo-8f3k2/availability.json";
const WEEKDAYS_JA = ["日", "月", "火", "水", "木", "金", "土"];
let availabilityRequest = 0; // ignore responses from superseded fetches

// Tentative holds (仮押さえ), table public.holds. Slots come from
// availability.json, holds from Supabase; they are merged at render time.
// A hold is active while expires_at > now (48 h after creation, set by the
// database); expiry is evaluated lazily here, there is no cron.
let availabilityData = null; // last availability.json payload
let activeHolds = [];        // last fetched holds (filtered again at render)
let holdFormSlot = null;     // { date, start, end } of the slot the open hold form belongs to

async function refreshSession() {
  const { data: { session } } = await supabaseClient.auth.getSession();
  if ((session?.user?.id ?? null) !== (currentUser?.id ?? null)) activeTab = null;
  currentUser = session?.user ?? null;

  $("login-section").classList.toggle("hidden", Boolean(currentUser));
  $("session-section").classList.toggle("hidden", !currentUser);
  $("role-section").classList.add("hidden");
  $("tab-nav").classList.add("hidden");
  $("availability-section").classList.add("hidden");
  $("board-section").classList.add("hidden");
  $("hold-form-section").classList.add("hidden");
  if (!currentUser) return;

  $("current-user").textContent = currentUser.email;
  currentRole = await detectRole(currentUser);
  if (!currentRole) {
    // First sign-in: no seekers/agents row yet. Ask for the role once;
    // chooseRole() creates the matching row.
    $("role-section").classList.remove("hidden");
    return;
  }
  localStorage.setItem(ROLE_STORAGE_KEY, currentRole);
  await enterBoard();
}

// The database row is the source of truth for the role; localStorage only
// mirrors it. A row exists only after the user picked a role once.
async function detectRole(user) {
  const [seeker, agent] = await Promise.all([
    supabaseClient.from("seekers").select("id").eq("id", user.id).maybeSingle(),
    supabaseClient.from("agents").select("id").eq("id", user.id).maybeSingle(),
  ]);
  if (seeker.data) return "seeker";
  if (agent.data) return "agent";
  return null;
}

async function chooseRole(role) {
  const table = role === "seeker" ? "seekers" : "agents";
  const { error } = await supabaseClient.from(table).insert({ id: currentUser.id });
  if (error) {
    $("role-message").textContent = "登録に失敗しました: " + error.message;
    return;
  }
  currentRole = role;
  localStorage.setItem(ROLE_STORAGE_KEY, role);
  $("role-section").classList.add("hidden");
  await enterBoard();
}

// Default tab right after login is availability; later session refreshes
// (onAuthStateChange) keep whichever tab the user is on.
function showTab(tab) {
  activeTab = tab;
  for (const btn of document.querySelectorAll("#tab-nav [data-tab]")) {
    btn.setAttribute("aria-selected", String(btn.dataset.tab === tab));
  }
  $("availability-section").classList.toggle("hidden", tab !== "availability");
  $("board-section").classList.toggle("hidden", tab !== "board");
  if (tab === "availability") loadAvailability();
}

async function loadAvailability() {
  const request = ++availabilityRequest;
  $("availability-message").textContent = "";
  const holdsPromise = fetchActiveHolds(); // never rejects
  let data;
  try {
    // no-store skips the browser cache; the query string also gets past the
    // GitHub Pages CDN cache (max-age=600).
    const res = await fetch(AVAILABILITY_URL + "?t=" + Date.now(), { cache: "no-store" });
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
  activeHolds = holds.holds;
  renderAvailability();
  if (holds.error) {
    $("availability-message").textContent = "仮押さえを読み込めませんでした: " + holds.error;
  }
}

// RLS does the filtering: the seeker and their approved agents see the
// seeker's holds, everyone else sees none.
async function fetchActiveHolds() {
  try {
    const { data, error } = await supabaseClient
      .from("holds")
      .select("*")
      .gt("expires_at", new Date().toISOString())
      .order("date")
      .order("start_time");
    if (error) return { holds: [], error: error.message };
    return { holds: (data ?? []).map(normalizeHold), error: null };
  } catch (err) {
    return { holds: [], error: String(err?.message ?? err) };
  }
}

// Postgres returns time columns as "HH:MM:SS"; availability.json uses "HH:MM".
function normalizeHold(h) {
  return { ...h, date: String(h.date), start: String(h.start_time).slice(0, 5), end: String(h.end_time).slice(0, 5) };
}

function isActiveHold(h) {
  return new Date(h.expires_at).getTime() > Date.now();
}

const toMinutes = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm ?? ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
const fromMinutes = (min) =>
  `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

// Split a free slot into free / held segments using the day's active holds.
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
  const holds = activeHolds.filter(isActiveHold);
  const days = data.days.map((day) => ({
    date: String(day.date),
    slots: Array.isArray(day.slots) ? day.slots : [],
  }));
  // A hold whose day is no longer in availability.json is still listed.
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
    const dayHolds = holds.filter((hold) => hold.date === day.date);
    if (day.slots.length === 0) {
      const none = document.createElement("span");
      none.className = "avail-none";
      none.textContent = "空きがありません";
      section.appendChild(none);
    }
    const shown = new Set();
    for (const slot of day.slots) {
      const row = document.createElement("div");
      row.className = "avail-row";
      for (const seg of splitSlot(slot, dayHolds)) {
        if (seg.hold) {
          shown.add(seg.hold.id);
          row.appendChild(holdChip(seg.hold));
        } else {
          row.appendChild(freeChip(day.date, slot, seg));
        }
      }
      section.appendChild(row);
    }
    // Holds that no longer fall inside any current free slot (e.g. the
    // calendar changed after the hold was placed).
    const outside = dayHolds.filter((hold) => !shown.has(hold.id));
    if (outside.length > 0) {
      const row = document.createElement("div");
      row.className = "avail-row";
      const label = document.createElement("span");
      label.className = "avail-row-label";
      label.textContent = "空き時間外の仮押さえ：";
      row.appendChild(label);
      for (const hold of outside) row.appendChild(holdChip(hold));
      section.appendChild(row);
    }
    container.appendChild(section);
  }
}

// Free part of a slot. Agents can click it to open the hold form.
function freeChip(date, slot, seg) {
  const text = `${seg.start}–${seg.end}`;
  if (currentRole !== "agent") {
    const chip = document.createElement("span");
    chip.className = "avail-slot";
    chip.textContent = text;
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

function holdChip(hold) {
  const chip = document.createElement("span");
  chip.className = "hold-chip";
  chip.dataset.holdId = hold.id;
  // Split into spans for layout only; the chip's textContent stays
  // "仮押さえ中 HH:MM–HH:MM 企業（期限 M/D HH:MM）[ メモ：…][解除|取消]".
  const part = (className, text) => {
    const span = document.createElement("span");
    span.className = className;
    span.textContent = text;
    return span;
  };
  chip.append(
    part("hold-badge", "仮押さえ中"), " ",
    part("hold-time", `${hold.start}–${hold.end}`), " ",
    part("hold-company", hold.company),
    part("hold-expiry", `（期限 ${formatJstShort(hold.expires_at)}）`),
  );
  if (hold.memo) {
    const memo = document.createElement("span");
    memo.className = "hold-memo";
    memo.textContent = " メモ：" + hold.memo;
    chip.appendChild(memo);
  }
  let verb = null;
  if (currentRole === "seeker") verb = "解除";
  else if (currentRole === "agent" && hold.agent_id === currentUser?.id) verb = "取消";
  if (verb) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-small";
    btn.textContent = verb;
    btn.addEventListener("click", () => deleteHold(hold, verb));
    chip.appendChild(btn);
  }
  return chip;
}

async function deleteHold(hold, verb) {
  const what = `${formatDayHeading(hold.date)} ${hold.start}–${hold.end} ${hold.company}`;
  if (!window.confirm(`${what} の仮押さえを${verb}しますか？`)) return;
  // .select() returns the deleted rows, so a delete that RLS filtered out
  // (zero rows, no error) is reported instead of silently "succeeding".
  const { data, error } = await supabaseClient.from("holds").delete().eq("id", hold.id).select("id");
  let message;
  if (error) message = `${verb}に失敗しました: ` + error.message;
  else if (!data || data.length === 0) message = `${verb}できませんでした（権限がないか、既に削除されています）。`;
  else message = `仮押さえを${verb}しました。`;
  await loadAvailability();
  $("availability-message").textContent = message;
}

function openHoldForm(date, slot, seg) {
  if (!currentSeekerId) {
    $("availability-message").textContent = "承認された求職者がまだいないため、仮押さえできません。";
    return;
  }
  holdFormSlot = { date, start: slot.start, end: slot.end };
  $("hold-form").reset();
  $("hold-form-error").textContent = "";
  $("hold-form-slot").textContent = `${formatDayHeading(date)} 空き ${slot.start}–${slot.end}`;
  $("hold-date").value = date;
  $("hold-start").value = seg.start;
  $("hold-end").value = defaultHoldEnd(seg.start, seg.end);
  $("hold-form-section").classList.remove("hidden");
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
  holdFormSlot = null;
  $("hold-form-section").classList.add("hidden");
  $("hold-form-error").textContent = "";
}

// Client-side checks; the database enforces range, company and overlap again.
function validateHold(slot, start, end, company) {
  if (!company) return "企業名を入力してください。";
  const s = toMinutes(start);
  const e = toMinutes(end);
  if (Number.isNaN(s) || Number.isNaN(e)) return "開始・終了時刻を入力してください。";
  if (e <= s) return "終了時刻は開始時刻より後にしてください。";
  if (s < toMinutes(slot.start) || e > toMinutes(slot.end)) {
    return `空き時間（${slot.start}–${slot.end}）の範囲内で指定してください。`;
  }
  const clash = activeHolds.find((h) =>
    isActiveHold(h) && h.date === slot.date && toMinutes(h.start) < e && s < toMinutes(h.end));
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

async function enterBoard() {
  $("tab-nav").classList.remove("hidden");
  showTab(activeTab ?? "availability");
  currentSeekerId = await resolveSeekerId();
  if (!currentSeekerId) {
    $("board-message").textContent =
      "承認された求職者がまだいません。求職者に承認されると、ここに進捗が表示されます。";
  }
  await loadRecords();
}

// Whose records does the form write to? For the seeker it is themselves.
// For an agent it is the seeker who approved them, resolved through the
// seeker_agents approval link (the pilot has exactly one seeker).
async function resolveSeekerId() {
  if (currentRole === "seeker") return currentUser.id;
  const { data, error } = await supabaseClient
    .from("seeker_agents")
    .select("seeker_id")
    .eq("agent_id", currentUser.id)
    .limit(1);
  if (error || !data || data.length === 0) return null;
  return data[0].seeker_id;
}

// RLS does the filtering: the seeker reads their own records, an approved
// agent reads the records of the seeker(s) who approved them, everyone
// else reads nothing.
async function loadRecords() {
  const { data, error } = await supabaseClient
    .from("progress_records")
    .select("*")
    .order("updated_at", { ascending: false });
  if (error) {
    $("board-message").textContent = "読み込みに失敗しました: " + error.message;
    return;
  }
  const body = $("records-body");
  body.innerHTML = "";
  if (data.length === 0) {
    const tr = document.createElement("tr");
    tr.className = "empty-row";
    const td = document.createElement("td");
    td.colSpan = 6;
    td.textContent = "まだ記録がありません";
    tr.appendChild(td);
    body.appendChild(tr);
  }
  // Each row is drawn as a card by styles.css; the classes only place cells.
  const cellClass = { company: "rec-company", role: "rec-role", stage: "rec-stage", next_date: "rec-next", memo: "rec-memo" };
  for (const r of data) {
    const tr = document.createElement("tr");
    for (const key of ["company", "role", "stage", "next_date", "memo"]) {
      const td = document.createElement("td");
      td.className = cellClass[key];
      if (key === "stage" && r.stage) {
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.dataset.stage = r.stage;
        badge.textContent = r.stage;
        td.appendChild(badge);
      } else {
        td.textContent = r[key] ?? "";
      }
      tr.appendChild(td);
    }
    const td = document.createElement("td");
    td.className = "rec-actions";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-small btn-secondary";
    btn.textContent = "編集";
    btn.addEventListener("click", () => fillForm(r));
    td.appendChild(btn);
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

function fillForm(r) {
  $("record-id").value = r.id;
  $("record-company").value = r.company;
  $("record-role").value = r.role ?? "";
  $("record-stage").value = r.stage;
  $("record-next-date").value = r.next_date ?? "";
  $("record-memo").value = r.memo ?? "";
  $("form-title").textContent = "編集";
  $("form-cancel").classList.remove("hidden");
}

function resetForm() {
  $("record-form").reset();
  $("record-id").value = "";
  $("form-title").textContent = "新規追加";
  $("form-cancel").classList.add("hidden");
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("login-email").value;
  const { error } = await supabaseClient.auth.signInWithOtp({
    email,
    options: {
      emailRedirectTo: window.location.origin + window.location.pathname,
    },
  });
  $("login-message").textContent = error
    ? "送信に失敗しました: " + error.message
    : "ログインリンクを送信しました。メールを確認してください。";
});

$("logout-button").addEventListener("click", async () => {
  await supabaseClient.auth.signOut();
  currentRole = null;
  currentSeekerId = null;
  localStorage.removeItem(ROLE_STORAGE_KEY);
  await refreshSession();
});

for (const btn of document.querySelectorAll("#tab-nav [data-tab]")) {
  btn.addEventListener("click", () => showTab(btn.dataset.tab));
}

$("role-seeker").addEventListener("click", () => chooseRole("seeker"));
$("role-agent").addEventListener("click", () => chooseRole("agent"));

$("form-cancel").addEventListener("click", resetForm);

$("hold-cancel").addEventListener("click", closeHoldForm);

$("hold-start").addEventListener("change", () => {
  if (!holdFormSlot) return;
  $("hold-end").value = defaultHoldEnd($("hold-start").value, holdFormSlot.end);
});

$("hold-form").addEventListener("submit", async (e) => {
  e.preventDefault();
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
  if (!currentSeekerId) {
    $("hold-form-error").textContent = "求職者が特定できません。";
    return;
  }
  const { data, error } = await supabaseClient
    .from("holds")
    .insert({
      seeker_id: currentSeekerId,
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
    $("hold-form-error").textContent = error.code === "23P01"
      ? "既存の仮押さえと時間が重なっています。最新の状態を表示しました。"
      : "仮押さえに失敗しました: " + error.message;
    // Show whatever is held now (e.g. a hold placed meanwhile).
    await loadAvailability();
    return;
  }
  closeHoldForm();
  await loadAvailability();
  $("availability-message").textContent =
    `仮押さえしました（期限 ${formatJstShort(data.expires_at)}）。`;
});

$("record-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const payload = {
    company: $("record-company").value,
    role: $("record-role").value || null,
    stage: $("record-stage").value,
    next_date: $("record-next-date").value || null,
    memo: $("record-memo").value || null,
    updated_by: currentUser.id,
  };
  const id = $("record-id").value;
  let result;
  if (id) {
    result = await supabaseClient.from("progress_records").update(payload).eq("id", id);
  } else {
    if (!currentSeekerId) {
      $("board-message").textContent = "求職者が特定できません。";
      return;
    }
    result = await supabaseClient
      .from("progress_records")
      .insert({ ...payload, seeker_id: currentSeekerId });
  }
  if (result.error) {
    $("board-message").textContent = "保存に失敗しました: " + result.error.message;
    return;
  }
  $("board-message").textContent = "保存しました。";
  resetForm();
  await loadRecords();
});

supabaseClient.auth.onAuthStateChange(() => refreshSession());
refreshSession();
