import { getStore } from "@netlify/blobs";

const TZ = "Asia/Kolkata";   // warehouse time zone
const KEEP_DAYS = 3;         // days of history kept (older data is purged daily)
const RECENT = 35;           // scans shown on screen
const STORE = "pickputaway2";

const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const enc = encodeURIComponent;
const okMode = (m) => m === "PICK" || m === "PUTAWAY";
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");

function parts(ms) {
  const p = fmt.formatToParts(new Date(ms)), g = (t) => p.find((x) => x.type === t).value;
  return { iso: `${g("year")}-${g("month")}-${g("day")}`, dt: `${g("day")}-${g("month")}-${g("year")} ${g("hour")}:${g("minute")}:${g("second")}` };
}
function lastDays() { const a = []; for (let i = 0; i < KEEP_DAYS; i++) a.push(parts(Date.now() - i * 864e5).iso); return a; }
function parse(q) {
  const p = String(q).split("&");
  if (p.length !== 8 || p.some((x) => !x.trim())) return null;
  return { ean: p[0], style: p[1], grid: p[2], master: p[3], wh: p[4], mfd: p[5], serial: p[6], mrp: p[7] };
}
const kmode = (k) => k.split("/")[2].split("-")[1]; // P or U

async function keysFor(s, days, m) {
  const out = [];
  for (const d of days) {
    const { blobs } = await s.list({ prefix: `d/${d}/` });
    for (const b of blobs) out.push(b.key); // ascending order = newest first
  }
  return out;
}

export async function handle(req, s) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  try {
    // One scan = one request. Saved immediately.
    if (req.method === "POST" && path === "/api/scan") {
      const b = await req.json();
      if (!okMode(b.mode) || !b.bin || !b.user || !b.qr || !b.cid) return json({ error: "bad request" }, 400);
      const f = parse(b.qr);
      if (!f) return json({ status: "invalid" });
      const now = Date.now();
      let t = Number(b.t);
      if (!(t > 0) || Math.abs(now - t) > 864e5 || t > now + 3e5) t = now;
      const { iso, dt } = parts(t);
      const cid = String(b.cid).replace(/[^A-Za-z0-9]/g, "").slice(0, 24);
      const ukey = `u/${b.mode}/${enc(b.qr)}`;
      const dkey = `d/${iso}/${String(9999999999999 - t).padStart(13, "0")}-${b.mode === "PICK" ? "P" : "U"}-${cid}`;
      let ex = await s.get(ukey, { type: "json" });
      if (ex !== null && ex.cid !== cid) return json({ status: "dup" });
      if (ex === null) {
        // write the duplicate-guard key and the record at the same time (faster)
        const [r] = await Promise.all([
          s.set(ukey, JSON.stringify({ cid, dkey }), { onlyIfNew: true }),
          s.setJSON(dkey, { mode: b.mode, bin: String(b.bin), qr: b.qr, ...f, user: String(b.user), dt, ts: t }),
        ]);
        if (r && r.modified === false) {
          const cur = await s.get(ukey, { type: "json" });
          if (cur && cur.cid !== cid) { await s.delete(dkey); return json({ status: "dup" }); }
        }
      } else {
        await s.setJSON(ex.dkey, { mode: b.mode, bin: String(b.bin), qr: b.qr, ...f, user: String(b.user), dt, ts: t });
      }
      return json({ status: "ok", dt });
    }
    // Last 35 scans + counts for a date (or last 3 days)
    if (req.method === "GET" && path === "/api/recent") {
      const date = url.searchParams.get("date"), m = url.searchParams.get("m");
      const keys = await keysFor(s, validDate(date) ? [date] : lastDays());
      const counts = { pick: 0, put: 0 };
      for (const k of keys) kmode(k) === "P" ? counts.pick++ : counts.put++;
      const want = m === "PICK" ? "P" : m === "PUTAWAY" ? "U" : null;
      const pick = (want ? keys.filter((k) => kmode(k) === want) : keys).slice(0, RECENT);
      const records = (await Promise.all(pick.map((k) => s.get(k, { type: "json" })))).filter(Boolean);
      return json({ records, counts });
    }
    // All keys for a date (used by the CSV download)
    if (req.method === "GET" && path === "/api/keys") {
      const date = url.searchParams.get("date");
      return json({ keys: await keysFor(s, validDate(date) ? [date] : lastDays()) });
    }
    if (req.method === "POST" && path === "/api/get") {
      const b = await req.json();
      const ks = (Array.isArray(b.keys) ? b.keys : []).filter((k) => typeof k === "string" && k.startsWith("d/")).slice(0, 100);
      return json({ records: (await Promise.all(ks.map((k) => s.get(k, { type: "json" })))).filter(Boolean) });
    }
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500);
  }
}

export default async (req) => handle(req, getStore({ name: STORE, consistency: "strong" }));
export const config = { path: "/api/*" };
