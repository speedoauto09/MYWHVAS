import { getStore } from "@netlify/blobs";

// Runs once a day: deletes scans (and their duplicate-check keys) older than KEEP_DAYS days.
const TZ = "Asia/Kolkata", KEEP_DAYS = 3, STORE = "pickputaway2";
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

export async function purge(s) {
  const keep = new Set();
  for (let i = 0; i < KEEP_DAYS; i++) keep.add(fmt.format(new Date(Date.now() - i * 864e5)));
  const { blobs } = await s.list({ prefix: "d/" });
  const t0 = Date.now();
  let removed = 0;
  for (const b of blobs) {
    if (keep.has(b.key.split("/")[1])) continue;
    if (Date.now() - t0 > 20000) break; // finish the rest on the next run
    const rec = await s.get(b.key, { type: "json" });
    if (rec) await s.delete(`u/${rec.mode}/${encodeURIComponent(rec.qr)}`);
    await s.delete(b.key);
    removed++;
  }
  return removed;
}

export default async () => { await purge(getStore({ name: STORE, consistency: "strong" })); };
export const config = { schedule: "@daily" };
