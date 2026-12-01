// Vercel serverless function - PUBLIC QR PAGE data.
// The browser can no longer read an asset directly without login (firestore.rules), so the public QR page
// asks this function, which returns ONLY safe fields (no user name, phone, e-mail, router password, SIM / account numbers ...).
//
// RATE LIMIT (new): this URL is public, so a bot could try SK-DT-0001, SK-DT-0002 ... and (a) collect model / branch /
// serial numbers and (b) burn the free Firestore read quota (50K/day) so the whole app stops.
// The limit is checked BEFORE any Firestore read. Two limits per visitor IP:
//   1. REQ_LIMIT  requests per minute            (normal QR scans are far below this)
//   2. MISS_LIMIT "asset not found" answers per 10 minutes  (guessing codes = many misses)
// Storage of the counters:
//   * If UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are set in Vercel (free Upstash Redis) -> shared by all
//     serverless instances (strong).
//   * If not set -> in memory of the running instance (weaker, but free and needs no setup).
const admin = require("firebase-admin");

const REQ_LIMIT = 40, REQ_WINDOW = 60;          // 40 requests / 60 seconds / IP
const MISS_LIMIT = 15, MISS_WINDOW = 600;       // 15 "not found" / 10 minutes / IP

function init() {
  if (admin.apps.length) return;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT is not set in Vercel (see README).");
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
}

// ---------------- rate limit helpers ----------------
const UP_URL = (process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const mem = new Map();                           // key -> { n, exp }   (fallback, per instance)

function memIncr(key, ttl) {
  const now = Date.now();
  if (mem.size > 5000) for (const [k, v] of mem) if (v.exp <= now) mem.delete(k);   // keep memory small
  let e = mem.get(key);
  if (!e || e.exp <= now) { e = { n: 0, exp: now + ttl * 1000 }; mem.set(key, e); }
  return ++e.n;
}
function memPeek(key) {
  const e = mem.get(key);
  return e && e.exp > Date.now() ? e.n : 0;
}
// run redis commands through the Upstash REST "pipeline"; returns array of results or null if Upstash is not usable
async function redis(cmds) {
  if (!UP_URL || !UP_TOKEN) return null;
  try {
    const r = await fetch(UP_URL + "/pipeline", {
      method: "POST",
      headers: { Authorization: "Bearer " + UP_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify(cmds),
      signal: AbortSignal.timeout(1500)
    });
    if (!r.ok) return null;
    return (await r.json()).map(x => x && x.result);
  } catch (e) { return null; }                    // Upstash down -> fall back to memory, never block real users
}
// fixed time windows: the window number is part of the key, so no manual reset is needed
const bucket = w => Math.floor(Date.now() / 1000 / w);

// counts this request and tells how many "not found" answers this visitor already had
async function checkVisitor(ip) {
  const rk = "pub:r:" + ip + ":" + bucket(REQ_WINDOW), mk = "pub:m:" + ip + ":" + bucket(MISS_WINDOW);
  const r = await redis([["INCR", rk], ["EXPIRE", rk, REQ_WINDOW * 2], ["GET", mk]]);
  if (r) return { reqs: Number(r[0]) || 0, misses: Number(r[2]) || 0 };
  return { reqs: memIncr(rk, REQ_WINDOW * 2), misses: memPeek(mk) };
}
async function countMiss(ip) {
  const mk = "pub:m:" + ip + ":" + bucket(MISS_WINDOW);
  const r = await redis([["INCR", mk], ["EXPIRE", mk, MISS_WINDOW * 2]]);
  if (!r) memIncr(mk, MISS_WINDOW * 2);
}
// Vercel puts the real client address first in x-forwarded-for (a value sent by the client is overwritten by Vercel)
function clientIp(req) {
  const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return (xf || String(req.headers["x-real-ip"] || "") || "unknown").slice(0, 64);
}
function tooMany(res, secs) {
  res.setHeader("Retry-After", String(secs));
  return res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
}

// fields the public page may show (serial number is NOT shown for ISP / SIM: it is an account / SIM number there)
const SAFE = ["company", "type", "model", "loc", "aloc", "st"];
const NO_SN = ["ISP", "SIM"];

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ error: "GET only" });
  try {
    const code = String((req.query && req.query.code) || "").trim().toUpperCase();
    if (!/^[A-Z0-9-]{3,40}$/.test(code)) return res.status(400).json({ error: "Invalid asset code." });

    // ---- rate limit FIRST (no Firestore read happens for a blocked visitor) ----
    const ip = clientIp(req);
    const v = await checkVisitor(ip);
    if (v.reqs > REQ_LIMIT) return tooMany(res, REQ_WINDOW);
    if (v.misses >= MISS_LIMIT) return tooMany(res, MISS_WINDOW);

    init();
    const db = admin.firestore();
    let s = await db.collection("assets").doc(code).get();
    if (!s.exists) {   // asset code was changed by the admin: the old printed QR still opens the asset
      const q = await db.collection("assets").where("oldCodes", "array-contains", code).limit(1).get();
      if (!q.empty) s = q.docs[0];
    }
    if (!s.exists) { await countMiss(ip); return res.status(404).json({ error: "Asset not found." }); }
    const d = s.data() || {}, out = { code: s.id };
    SAFE.forEach(k => { if (d[k] != null && d[k] !== "") out[k] = String(d[k]).slice(0, 200); });
    if (!NO_SN.includes(d.type) && d.sn) out.sn = String(d.sn).slice(0, 100);
    return res.json(out);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: /FIREBASE_SERVICE_ACCOUNT/.test(e.message) ? e.message : "Server error. Try again." });
  }
};
