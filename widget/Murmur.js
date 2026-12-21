// Murmur habits widget for Scriptable (iPhone)
//
// Setup
// 1. Install Scriptable from the App Store.
// 2. In Scriptable, tap +, paste this whole file, and name the script "Murmur".
// 3. Run it once inside Scriptable. It asks for your Murmur email and password,
//    signs in to Supabase, and keeps only the session (never the password) in the
//    iPhone Keychain.
// 4. Add a Scriptable widget to the Home Screen (medium or large is best),
//    long-press it, Edit Widget, and pick the "Murmur" script.
//
// Using it
// - Each row shows the habit, a ring that is filled when it's done today, and
//   progress/goal for its window.
// - Medium and large: tap a row to tick or un-tick that habit for today. iOS
//   opens Scriptable for a moment to do it and shows the updated list.
// - Small widgets can only have one tap target in iOS, so a tap opens Murmur.
// - Run the script in Scriptable with no widget to preview it or sign out.

const SUPABASE_URL = "https://anpppsamiaukfdodcynm.supabase.co";
// The anon key from config.js. It is public by design; row-level security
// protects the data, and every request below is made as you, signed in.
const ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFucHBwc2FtaWF1a2Zkb2RjeW5tIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTAyNDg2MjEsImV4cCI6MjEwNTgyNDYyMX0.RxK8Gqaz6rf5DXyhF0W0pOdFwYbeSKAkJH64nrSiCBI";
const APP_URL = "https://brendantipney.github.io/Murmur/";
const KC_KEY = "murmur.session";
const CACHE = "murmur-widget-cache.json";
const ROWS = { small: 4, medium: 4, large: 10, extraLarge: 10 };

const BG = Color.dynamic(new Color("#0F3D3E"), new Color("#0B2A2B"));
const INK = Color.white();
const DIM = new Color("#FFFFFF", 0.7);
const ACCENT = new Color("#7FD1C2");

// ---------- dates (local calendar days, as the app stores them) ----------
const pad = n => String(n).padStart(2, "0");
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
function daysAgo(n) {
  const d = new Date();
  d.setHours(12, 0, 0, 0); // noon, so DST changes never skip a day
  d.setDate(d.getDate() - n);
  return dayKey(d);
}
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(v)));

// ---------- auth ----------
class AuthError extends Error {}

function loadSession() {
  return Keychain.contains(KC_KEY) ? JSON.parse(Keychain.get(KC_KEY)) : null;
}

async function tokenRequest(grant, body) {
  const r = new Request(`${SUPABASE_URL}/auth/v1/token?grant_type=${grant}`);
  r.method = "POST";
  r.headers = { apikey: ANON_KEY, "Content-Type": "application/json" };
  r.body = JSON.stringify(body);
  const j = await r.loadJSON();
  const code = r.response.statusCode;
  if (code === 400 || code === 401) throw new AuthError(j.error_description || j.msg || "Sign-in failed");
  if (code !== 200) throw new Error(`Supabase auth returned ${code}`);
  const s = {
    access: j.access_token,
    refresh: j.refresh_token,
    expires: Date.now() + j.expires_in * 1000,
    userId: j.user.id,
  };
  Keychain.set(KC_KEY, JSON.stringify(s));
  return s;
}

async function signIn() {
  const a = new Alert();
  a.title = "Sign in to Murmur";
  a.message = "Your password is used once to sign in and is not saved.";
  a.addTextField("Email");
  a.addSecureTextField("Password");
  a.addAction("Sign in");
  a.addCancelAction("Cancel");
  if ((await a.presentAlert()) === -1) return null;
  return tokenRequest("password", { email: a.textFieldValue(0).trim(), password: a.textFieldValue(1) });
}

// Returns a usable session, refreshing it if it expires within 5 minutes.
// Returns null if there is none or it was revoked (sign in again in the app).
async function session() {
  const s = loadSession();
  if (!s) return null;
  if (Date.now() < s.expires - 5 * 60 * 1000) return s;
  try {
    return await tokenRequest("refresh_token", { refresh_token: s.refresh });
  } catch (e) {
    if (e instanceof AuthError) { Keychain.remove(KC_KEY); return null; }
    throw e;
  }
}

// ---------- REST ----------
async function rest(s, path, { method = "GET", body, prefer } = {}) {
  const r = new Request(`${SUPABASE_URL}/rest/v1/${path}`);
  r.method = method;
  r.headers = {
    apikey: ANON_KEY,
    Authorization: `Bearer ${s.access}`,
    "Content-Type": "application/json",
    ...(prefer ? { Prefer: prefer } : {}),
  };
  if (body) r.body = JSON.stringify(body);
  if (method === "GET") {
    const j = await r.loadJSON();
    if (r.response.statusCode !== 200) throw new Error(`Supabase returned ${r.response.statusCode}`);
    return j;
  }
  await r.load();
  const code = r.response.statusCode;
  if (code < 200 || code >= 300) throw new Error(`Supabase returned ${code}`);
}

async function getHabits(s) {
  const habits = await rest(s,
    "habits?select=id,name,created,window_days,target_days&deleted_ms=is.null&order=created.asc,id.asc");
  const rules = habits.map(h => {
    const win = clamp(h.window_days ?? 27, 3, 365);
    return { h, win, goal: clamp(h.target_days ?? win, 1, win) };
  });
  const today = dayKey(new Date());
  const maxWin = Math.max(3, ...rules.map(r => r.win));
  const from = daysAgo(maxWin - 1);

  // Ticked days within the longest window, a page at a time (PostgREST caps rows).
  const done = {};
  for (let offset = 0; ; offset += 1000) {
    const page = await rest(s,
      `habit_days?select=habit_id,day&done=is.true&day=gte.${from}&day=lte.${today}` +
      `&order=day.asc,habit_id.asc&limit=1000&offset=${offset}`);
    for (const d of page) (done[d.habit_id] ??= new Set()).add(d.day);
    if (page.length < 1000) break;
  }

  return rules.map(({ h, win, goal }) => {
    const days = done[h.id] ?? new Set();
    const start = daysAgo(win - 1);
    let progress = 0;
    for (const d of days) if (d >= start && d <= today) progress++;
    return { id: h.id, name: h.name, doneToday: days.has(today), progress, goal };
  });
}

// Flip today's tick for one habit. Reads the current row first, so a stale
// widget can't un-tick something by mistake. Un-ticking writes done: false.
async function toggle(s, habitId) {
  const today = dayKey(new Date());
  const id = encodeURIComponent(habitId);
  const rows = await rest(s, `habit_days?select=done&habit_id=eq.${id}&day=eq.${today}`);
  const doneNow = rows.length > 0 && rows[0].done === true;
  await rest(s, "habit_days?on_conflict=habit_id,day", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: [{ habit_id: habitId, day: today, user_id: s.userId, done: !doneNow, updated_ms: Date.now() }],
  });
}

// ---------- cache, so the widget still shows something offline ----------
const fm = FileManager.local();
const cachePath = fm.joinPath(fm.cacheDirectory(), CACHE);
function readCache() {
  if (!fm.fileExists(cachePath)) return null;
  const c = JSON.parse(fm.readString(cachePath));
  return c.day === dayKey(new Date()) ? c.habits : null; // yesterday's ticks are wrong today
}
const writeCache = habits => fm.writeString(cachePath, JSON.stringify({ day: dayKey(new Date()), habits }));

// ---------- drawing ----------
function addText(stack, str, font, color) {
  const t = stack.addText(str);
  t.font = font;
  t.textColor = color;
  t.lineLimit = 1;
  return t;
}

function build(family, habits, note) {
  const w = new ListWidget();
  w.backgroundColor = BG;
  w.setPadding(14, 16, 14, 16);
  w.url = APP_URL;
  w.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);
  const small = family === "small";

  const head = w.addStack();
  head.centerAlignContent();
  addText(head, "Habits", Font.boldRoundedSystemFont(small ? 15 : 17), INK);
  head.addSpacer();
  if (habits && habits.length) {
    const n = habits.filter(h => h.doneToday).length;
    addText(head, small ? `${n}/${habits.length}` : `${n} of ${habits.length} today`,
      Font.semiboldRoundedSystemFont(13), DIM);
  }
  w.addSpacer(small ? 8 : 10);

  if (!habits) {
    addText(w, note ?? "Loading…", Font.mediumRoundedSystemFont(13), DIM).lineLimit = 3;
    w.addSpacer();
    return w;
  }
  if (!habits.length) {
    addText(w, "No habits yet. Add one in Murmur.", Font.mediumRoundedSystemFont(13), DIM).lineLimit = 2;
    w.addSpacer();
    return w;
  }

  const max = ROWS[family] ?? 4;
  const shown = habits.length > max ? habits.slice(0, max - 1) : habits;
  const runUrl = URLScheme.forRunningScript();
  for (const h of shown) {
    const row = w.addStack();
    row.centerAlignContent();
    if (!small) row.url = `${runUrl}?toggle=${encodeURIComponent(h.id)}`;
    const sym = SFSymbol.named(h.doneToday ? "checkmark.circle.fill" : "circle");
    const img = row.addImage(sym.image);
    img.imageSize = new Size(small ? 15 : 20, small ? 15 : 20);
    img.tintColor = h.doneToday ? ACCENT : DIM;
    row.addSpacer(small ? 6 : 10);
    addText(row, h.name, Font.mediumRoundedSystemFont(small ? 13 : 15), INK);
    row.addSpacer();
    const met = h.progress >= h.goal;
    addText(row, `${h.progress}/${h.goal}`,
      Font.semiboldMonospacedSystemFont(small ? 12 : 14), met ? ACCENT : DIM);
    w.addSpacer(small ? 5 : 8);
  }
  if (shown.length < habits.length) {
    addText(w, `+${habits.length - shown.length} more in Murmur`, Font.mediumRoundedSystemFont(12), DIM);
  }
  if (note) addText(w, note, Font.mediumRoundedSystemFont(11), DIM);
  w.addSpacer();
  return w;
}

// ---------- main ----------
async function main() {
  const family = config.widgetFamily ?? "large";

  if (config.runsInWidget) {
    let w;
    try {
      const s = await session();
      if (!s) {
        w = build(family, null, "Open Scriptable and run the Murmur script to sign in.");
      } else {
        const habits = await getHabits(s);
        writeCache(habits);
        w = build(family, habits);
      }
    } catch (e) {
      const cached = readCache();
      w = build(family, cached, cached ? "Offline, showing last update" : "Couldn't reach Murmur. Will retry.");
    }
    Script.setWidget(w);
    return;
  }

  // Inside the app: tapped row, or run by hand.
  let s = await session();
  if (!s) s = await signIn();
  if (!s) return;

  const params = args.queryParameters ?? {};
  if (params.toggle) {
    await toggle(s, params.toggle);
  } else if (loadSession()) {
    const a = new Alert();
    a.title = "Murmur widget";
    a.addAction("Preview widget");
    a.addDestructiveAction("Sign out");
    a.addCancelAction("Close");
    const pick = await a.presentAlert();
    if (pick === 1) {
      Keychain.remove(KC_KEY);
      if (fm.fileExists(cachePath)) fm.remove(cachePath);
      return;
    }
    if (pick === -1) return;
  }

  const habits = await getHabits(s);
  writeCache(habits);
  await build("large", habits).presentLarge();
}

await main();
Script.complete();
