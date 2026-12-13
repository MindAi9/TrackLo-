const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SUPABASE_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  ""
).trim();

function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

function extractCleanSlug(req) {
  const raw = Array.isArray(req.query?.slug)
    ? req.query.slug.join("/")
    : req.query?.slug || "";
  let clean = decodeURIComponent(String(raw)).trim();
  clean = clean.replace(/^https?:\/\/[^/]+/i, "");
  clean = clean.replace(/^\/+/, "");
  clean = clean.replace(/^s\//i, "");
  clean = clean.replace(/\/+$/, "");
  return clean;
}

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  try {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      return res.status(500).json({ success: false, error: "Missing Supabase env" });
    }

    const slug = extractCleanSlug(req);
    if (!slug) {
      return res.status(400).json({ success: false, error: "Slug missing" });
    }

    const headers = {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    };

    const parts = slug.split("/").filter(Boolean);
    const candidates = [slug];
    if (parts.length > 1) {
      candidates.push(parts[parts.length - 1]);
    }

    let shortlink = null;
    for (const cand of candidates) {
      const r = await fetch(
        `${SUPABASE_URL}/rest/v1/shortlinks?select=id,slug,partner_code,offer_code,is_active,clicks_count&slug=ilike.${encodeURIComponent(cand)}&limit=1`,
        { headers }
      );
      const rows = parseJsonSafe(await r.text());
      if (r.ok && Array.isArray(rows) && rows[0]) {
        shortlink = rows[0];
        break;
      }
    }

    const clickId = `CLK_${Date.now()}_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

    if (shortlink) {
      if (shortlink.is_active === false) {
        return res.status(410).json({ success: false, error: "Shortlink inactive" });
      }

      const nextClicks = Number(shortlink.clicks_count || 0) + 1;
      await fetch(
        `${SUPABASE_URL}/rest/v1/shortlinks?id=eq.${encodeURIComponent(shortlink.id)}`,
        {
          method: "PATCH",
          headers: { ...headers, Prefer: "return=minimal" },
          body: JSON.stringify({ clicks_count: nextClicks })
        }
      ).catch(() => {});

      const params = new URLSearchParams();
      params.set("click_id", clickId);
      params.set("shortlink_id", String(shortlink.id));
      params.set("slug", String(shortlink.slug || slug));
      params.set("sub1", String(shortlink.slug || slug));
      if (shortlink.offer_code) {
        params.set("o", String(shortlink.offer_code));
        params.set("offer_code", String(shortlink.offer_code));
      }
      if (shortlink.partner_code) {
        params.set("u", String(shortlink.partner_code));
        params.set("partner_code", String(shortlink.partner_code));
      }

      res.writeHead(302, { Location: `/api/go?${params.toString()}` });
      return res.end();
    }

    const fallbackSlug = parts[parts.length - 1] || slug;
    const params = new URLSearchParams();
    params.set("click_id", clickId);
    params.set("slug", fallbackSlug);
    params.set("sub1", fallbackSlug);
    params.set("o", fallbackSlug);
    params.set("offer_code", fallbackSlug);

    res.writeHead(302, { Location: `/api/go?${params.toString()}` });
    return res.end();
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: "Shortlink error",
      details: err && err.message ? err.message : String(err)
    });
  }
};
