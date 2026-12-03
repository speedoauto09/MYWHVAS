import { getStore } from "@netlify/blobs";

const TZ = "Asia/Kolkata"; // change if your warehouse is in another time zone
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const store = () => getStore({ name: "pickputaway", consistency: "strong" });

function stamp() {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const g = (t) => p.find((x) => x.type === t).value;
  return { iso: `${g("year")}-${g("month")}-${g("day")}`, dt: `${g("day")}-${g("month")}-${g("year")} ${g("hour")}:${g("minute")}:${g("second")}`, ts: Date.now() };
}
function parse(q) {
  const p = String(q).split("&");
  if (p.length !== 8 || p.some((x) => !x.trim())) return null;
  return { ean: p[0], style: p[1], grid: p[2], master: p[3], wh: p[4], mfd: p[5], serial: p[6], mrp: p[7] };
}
const okMode = (m) => m === "PICK" || m === "PUTAWAY";
const enc = encodeURIComponent;

export default async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const s = store();
  try {
    if (req.method === "GET" && path === "/api/check") {
      const mode = url.searchParams.get("mode"), qr = url.searchParams.get("qr") || "";
      if (!okMode(mode) || !qr) return json({ error: "bad request" }, 400);
      return json({ dup: (await s.get(`u/${mode}/${enc(qr)}`)) !== null });
    }
    if (req.method === "POST" && path === "/api/save") {
      const b = await req.json();
      if (!okMode(b.mode) || !b.bin || !b.user || !Array.isArray(b.qrs)) return json({ error: "bad request" }, 400);
      const t = stamp();
      let saved = 0; const duplicates = [], invalid = [];
      for (const qr of b.qrs) {
        const f = parse(qr);
        if (!f) { invalid.push(qr); continue; }
        const ukey = `u/${b.mode}/${enc(qr)}`;
        if ((await s.get(ukey)) !== null) { duplicates.push(qr); continue; }
        const first = await s.set(ukey, "1", { onlyIfNew: true });
        if (first && first.modified === false) { duplicates.push(qr); continue; }
        const rec = { mode: b.mode, bin: String(b.bin), qr, ...f, user: String(b.user), dt: t.dt, ts: t.ts + saved };
        await s.setJSON(`d/${t.iso}/${b.mode}/${enc(qr)}`, rec);
        saved++;
      }
      return json({ saved, duplicates, invalid, dt: t.dt });
    }
    if (req.method === "GET" && path === "/api/records") {
      const date = url.searchParams.get("date");
      const prefix = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? `d/${date}/` : "d/";
      const { blobs } = await s.list({ prefix });
      const records = [];
      for (let i = 0; i < blobs.length; i += 50) {
        const part = await Promise.all(blobs.slice(i, i + 50).map((x) => s.get(x.key, { type: "json" })));
        records.push(...part.filter(Boolean));
      }
      const r = await s.get("meta/rejects", { type: "json" });
      return json({ records, rejects: (r && r.n) || 0 });
    }
    if (req.method === "POST" && path === "/api/reject") {
      const r = await s.get("meta/rejects", { type: "json" });
      await s.setJSON("meta/rejects", { n: ((r && r.n) || 0) + 1 });
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: String(e && e.message || e) }, 500);
  }
};

export const config = { path: "/api/*" };
