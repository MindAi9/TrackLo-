const crypto = require("crypto");
const postback = require("./postback");

const URL_BASE = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const BOT_RE = /bot|crawler|spider|slurp|facebookexternalhit|whatsapp|telegram|discord|linkedin|embedly|headless/i;

const enc = encodeURIComponent;
const one = (v) => String((Array.isArray(v) ? v[0] : v) || "").trim();

async function db(path, options = {}) {
  const res = await fetch(`${URL_BASE}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: KEY,
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=representation"
    }
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text);
  return text ? JSON.parse(text) : [];
}

const first = async (path) => (await db(path))[0];

async function countClick(link) {
  let current = link.clicks_count;
  for (let i = 0; i < 3; i++) {
    const updated = await db(`shortlinks?id=eq.${link.id}&clicks_count=eq.${current}`, {
      method: "PATCH",
      body: JSON.stringify({ clicks_count: Number(current) + 1 })
    });
    if (updated.length) return;
    current = (await first(`shortlinks?select=clicks_count&id=eq.${link.id}`)).clicks_count;
  }
}

async function redirect(req, res) {
  const fail = (code, error) => res.status(code).json({ success: false, error });
  res.setHeader("Cache-Control", "no-store");

  try {
    if (!["GET", "HEAD"].includes(req.method)) return fail(405, "Method not allowed");
    if (!URL_BASE || !KEY) return fail(500, "Missing server configuration");

    const slug = one(req.query.slug).replace(/^\/+|\/+$/g, "");
    let partnerCode = one(req.query.partner_code);
    let offerCode = one(req.query.offer_code);
    let link = null;

    if (slug) {
      link = await first(`shortlinks?select=*&slug=eq.${enc(slug)}&limit=1`);
      if (!link) return fail(404, "Shortlink not found");
      if (!link.is_active) return fail(410, "This link is inactive");
      partnerCode = link.partner_code;
      offerCode = link.offer_code;
    }
    if (!partnerCode || !offerCode) return fail(400, "Invalid link");

    const profile = await first(`profiles?select=id,is_suspended&partner_code=eq.${enc(partnerCode)}&limit=1`);
    if (!profile || profile.is_suspended) return fail(403, "Link unavailable");

    const offer = await first(`offers?select=*&offer_code=eq.${enc(offerCode)}&limit=1`);
    if (!offer || offer.is_paused || offer.status !== "active") return fail(410, "Offer is not active");

    const approval = await first(
      `offer_approvals?select=payout&offer_id=eq.${offer.id}&creator_id=eq.${profile.id}&approved=is.true&order=created_at.desc&limit=1`
    );
    if (!approval) return fail(403, "Offer not approved");

    const clickId = "CLK_" + crypto.randomUUID().replace(/-/g, "");
    let target = offer.offer_url.trim();
    if (target.includes("{click_id}")) {
      target = target.split("{click_id}").join(clickId);
    } else {
      const u = new URL(target);
      u.searchParams.set("click_id", clickId);
      target = u.toString();
    }

    const ua = String(req.headers["user-agent"] || "");
    const prefetch = /prefetch|preview/i.test(`${req.headers["sec-purpose"] || ""} ${req.headers.purpose || ""}`);
    if (req.method === "GET" && !prefetch && !BOT_RE.test(ua)) {
      const ip = one(req.headers["x-forwarded-for"]).split(",")[0];
      const visitor = crypto.createHash("sha256").update(`${ip}|${ua}`).digest("hex");
      // The cookie catches the same browser even after its network address changes.
      const mark = `tl_${offer.id}_${profile.id}`.replace(/-/g, "");
      const returning = String(req.headers.cookie || "").includes(`${mark}=1`);
      if (!returning) res.setHeader("Set-Cookie", `${mark}=1; Max-Age=86400; Path=/; HttpOnly; Secure; SameSite=Lax`);
      const since = new Date(Date.now() - 86400000).toISOString();
      const seen = await first(
        `clicks?select=id&offer_id=eq.${offer.id}&creator_id=eq.${profile.id}&visitor_hash=eq.${visitor}&created_at=gte.${since}&limit=1`
      );

      await db("clicks", {
        method: "POST",
        body: JSON.stringify({
          click_id: clickId,
          offer_id: offer.id,
          creator_id: profile.id,
          partner_code: partnerCode,
          offer_code: offerCode,
          slug: link ? link.slug : null,
          shortlink_id: link ? String(link.id) : null,
          visitor_hash: visitor,
          is_unique: !seen && !returning,
          payout: approval.payout ?? offer.payout ?? 0
        })
      });

      if (link) await countClick(link).catch((e) => console.error("Count:", e.message));
    }

    res.writeHead(302, { Location: target });
    return res.end();
  } catch (error) {
    console.error("Redirect:", error.message);
    return fail(500, "Redirect failed");
  }
}

// Shortlinks (/s/<slug>) and long tracking links redirect; anything with a click_id is a postback.
module.exports = (req, res) => {
  const q = req.query || {};
  if (q.slug || (q.partner_code && q.offer_code && !q.click_id && !q.aff_click_id)) {
    return redirect(req, res);
  }
  return postback(req, res);
};
