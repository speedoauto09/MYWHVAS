import { getStore } from "@netlify/blobs";

const TZ = "Asia/Kolkata";   // warehouse time zone
const KEEP_DAYS = 3;         // days of scan history kept (older scans are purged daily)
const RECENT = 35;           // scans shown on screen
const STORE = "pickputaway2";

const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const enc = encodeURIComponent;
const okMode = (m) => m === "PICK" || m === "PUTAWAY" || m === "COUNT";
const LET = { PICK: "P", PUTAWAY: "U", COUNT: "C" };
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
// A bin or employee id must never be a material QR (QRs contain "&")
const BIN_MAX = 10, USER_MAX = 19; // bin up to 10 characters, employee ID under 20 characters
const goodId = (x, max) => typeof x === "string" && x.trim() !== "" && x.length <= max && !x.includes("&");
const clean = (x) => String(x || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 24);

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
const kmode = (k) => k.split("/")[2].split("-")[1]; // P, U or C
const dk = (iso, t, letter, id) => `d/${iso}/${String(9999999999999 - t).padStart(13, "0")}-${letter}-${id}`;

async function keysFor(s, days) {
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
  const GET = req.method === "GET", POST = req.method === "POST";
  try {
    // One scan = one request. Saved immediately.
    if (POST && path === "/api/scan") {
      const b = await req.json();
      if (!okMode(b.mode) || !b.bin || !b.user || !b.qr || !b.cid || (b.mode === "COUNT" && !b.sid)) return json({ error: "bad request" }, 400);
      if (!goodId(b.bin, BIN_MAX) || !goodId(b.user, USER_MAX)) return json({ error: "bad bin or employee id" }, 400);
      const f = parse(b.qr);
      if (!f) return json({ status: "invalid" });
      const now = Date.now();
      let t = Number(b.t);
      if (!(t > 0) || Math.abs(now - t) > 864e5 || t > now + 3e5) t = now;
      const { iso, dt } = parts(t);
      const cid = clean(b.cid), sid = b.mode === "COUNT" ? clean(b.sid) : "";
      const ukey = b.mode === "COUNT" ? `u/COUNT/${sid}/${enc(b.qr)}` : `u/${b.mode}/${enc(b.qr)}`;
      const dkey = dk(iso, t, LET[b.mode], cid);
      const rec = { mode: b.mode, bin: String(b.bin), qr: b.qr, ...f, user: String(b.user), dt, ts: t };
      if (b.mode === "COUNT") { rec.sid = sid; rec.res = ["MATCH", "EXTRA", "NOSYS"].includes(b.res) ? b.res : ""; }
      const ex = await s.get(ukey, { type: "json" });
      if (ex !== null && ex.cid !== cid) return json({ status: "dup" });
      if (ex === null) {
        const [r] = await Promise.all([s.set(ukey, JSON.stringify({ cid, dkey }), { onlyIfNew: true }), s.setJSON(dkey, rec)]);
        if (r && r.modified === false) {
          const cur = await s.get(ukey, { type: "json" });
          if (cur && cur.cid !== cid) { await s.delete(dkey); return json({ status: "dup" }); }
        }
      } else {
        await s.setJSON(ex.dkey, rec);
      }
      return json({ status: "ok", dt });
    }
    // Close a cycle count: record system lines that were not scanned as MISSING (one row per style/grid/mfd/mrp with qty)
    if (POST && path === "/api/missing") {
      const b = await req.json();
      const sid = clean(b.sid), t0 = Number(b.t) > 0 ? Number(b.t) : Date.now();
      if (!sid || !b.bin || !b.user || !Array.isArray(b.rows)) return json({ error: "bad request" }, 400);
      if (!goodId(b.bin, BIN_MAX) || !goodId(b.user, USER_MAX)) return json({ error: "bad bin or employee id" }, 400);
      const { iso, dt } = parts(t0);
      const rows = b.rows.slice(0, 1000);
      await Promise.all(rows.map((r, i) => s.setJSON(dk(iso, t0 + i, "C", `M${sid.slice(0, 10)}${i}`), {
        mode: "COUNT", bin: String(b.bin), qr: "", ean: "", style: String(r.style || ""), grid: String(r.grid || ""), master: "", wh: "",
        mfd: String(r.mfd || ""), serial: "", mrp: String(r.mrp || ""), user: String(b.user), dt, ts: t0 + i, sid, res: "MISSING", qty: Number(r.qty) || 1 })));
      return json({ ok: true, n: rows.length });
    }
    // Last 35 scans + counts for a date (or last 3 days)
    if (GET && path === "/api/recent") {
      const date = url.searchParams.get("date"), m = url.searchParams.get("m");
      const keys = await keysFor(s, validDate(date) ? [date] : lastDays());
      const counts = { pick: 0, put: 0, count: 0 };
      for (const k of keys) { const l = kmode(k); l === "P" ? counts.pick++ : l === "U" ? counts.put++ : counts.count++; }
      const want = LET[m] || null;
      const pick = (want ? keys.filter((k) => kmode(k) === want) : keys).slice(0, RECENT);
      const records = (await Promise.all(pick.map((k) => s.get(k, { type: "json" })))).filter(Boolean);
      return json({ records, counts });
    }
    if (GET && path === "/api/keys") {
      const date = url.searchParams.get("date");
      return json({ keys: await keysFor(s, validDate(date) ? [date] : lastDays()) });
    }
    if (POST && path === "/api/get") {
      const b = await req.json();
      const ks = (Array.isArray(b.keys) ? b.keys : []).filter((k) => typeof k === "string" && k.startsWith("d/")).slice(0, 100);
      return json({ records: (await Promise.all(ks.map((k) => s.get(k, { type: "json" })))).filter(Boolean) });
    }
    // ---- Stock (system) data for cycle count ----
    if (GET && path === "/api/bin") {
      const bin = (url.searchParams.get("bin") || "").trim().toUpperCase();
      const v = bin ? await s.get(`s/${enc(bin)}`, { type: "json" }) : null;
      return json(v === null ? { found: false, rows: [] } : { found: true, rows: v });
    }
    if (POST && path === "/api/stock") {
      const b = await req.json();
      const e = Object.entries(b.bins || {}).slice(0, 200);
      await Promise.all(e.map(([k, v]) => s.setJSON(`s/${enc(String(k).trim().toUpperCase())}`, (Array.isArray(v) ? v : []).filter((x) => Array.isArray(x) && x.length === 5))));
      return json({ ok: true, n: e.length });
    }
    if (POST && path === "/api/stock/reset") {
      const { blobs } = await s.list({ prefix: "s/" });
      const batch = blobs.slice(0, 300);
      await Promise.all(batch.map((x) => s.delete(x.key)));
      return json({ remaining: Math.max(0, blobs.length - batch.length) });
    }
    if (POST && path === "/api/stock/meta") {
      const b = await req.json();
      await s.setJSON("meta/stock", { bins: Number(b.bins) || 0, items: Number(b.items) || 0, at: parts(Date.now()).dt });
      return json({ ok: true });
    }
    if (GET && path === "/api/stock/info") {
      return json((await s.get("meta/stock", { type: "json" })) || {});
    }
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500);
  }
}

export default async (req) => handle(req, getStore({ name: STORE, consistency: "strong" }));
export const config = { path: "/api/*" };
