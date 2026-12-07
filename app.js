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
  if (request !== availabilityRequest) return;
  renderAvailability(data);
}

function renderAvailability(data) {
  $("availability-updated").textContent = "最終更新：" + formatGeneratedAt(data.generated_at);
  const container = $("availability-days");
  container.innerHTML = "";
  for (const day of data.days) {
    const section = document.createElement("section");
    section.className = "avail-day";
    section.dataset.date = day.date;
    const h = document.createElement("h3");
    const [y, m, d] = String(day.date).split("-").map(Number);
    const weekday = WEEKDAYS_JA[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
    h.textContent = `${m}/${d}（${weekday}）`;
    section.appendChild(h);
    const slots = Array.isArray(day.slots) ? day.slots : [];
    if (slots.length === 0) {
      const none = document.createElement("span");
      none.className = "avail-none";
      none.textContent = "空きがありません";
      section.appendChild(none);
    }
    for (const slot of slots) {
      const chip = document.createElement("span");
      chip.className = "avail-slot";
      chip.textContent = `${slot.start}–${slot.end}`;
      section.appendChild(chip);
    }
    container.appendChild(section);
  }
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
  for (const r of data) {
    const tr = document.createElement("tr");
    for (const key of ["company", "role", "stage", "next_date", "memo"]) {
      const td = document.createElement("td");
      td.textContent = r[key] ?? "";
      tr.appendChild(td);
    }
    const td = document.createElement("td");
    const btn = document.createElement("button");
    btn.type = "button";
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
