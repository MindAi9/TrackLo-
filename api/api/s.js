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
    return null;
  }
}

function cleanSlug(raw) {
  const val = Array.isArray(raw) ? raw.join("/") : raw || "";
  let s = decodeURIComponent(String(val)).trim();
  s = s.replace(/^https?:\/\/[^/]+/i, "");
  s = s.replace(/^\/+/, "");
  s = s.replace(/^s\//i, "");
  s = s.replace(/\/+$/, "");
  return s;
}

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  const slug = cleanSlug(req.query?.slug);
  if (!slug) {
    return res.status(400).json({ success: false, error: "Slug is required" });
  }

  const parts = slug.split("/").filter(Boolean);
  const candidates = parts.length > 1 ? [slug, parts[parts.length - 1]] : [slug];
  const clickId = `CLK_${Date.now()}_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

  let matched = null;

  if (SUPABASE_URL && SUPABASE_KEY) {
    const headers = {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    };

    for (const cand of candidates) {
      const r = await fetch(
        `${SUPABASE_URL}/rest/v1/shortlinks?select=id,slug,partner_code,offer_code,is_active,clicks_count&slug=ilike.${encodeURIComponent(cand)}&limit=1`,
        { headers }
      ).catch(() => null);

      if (r && r.ok) {
        const rows = parseJsonSafe(await r.text());
        if (Array.isArray(rows) && rows[0]) {
          matched = rows[0];
          break;
        }
      }
    }

    if (matched) {
      if (matched.is_active === false) {
        return res.status(410).json({ success: false, error: "Shortlink is inactive" });
      }

      const nextClicks = Number(matched.clicks_count || 0) + 1;
      await fetch(
        `${SUPABASE_URL}/rest/v1/shortlinks?id=eq.${encodeURIComponent(matched.id)}`,
        {
          method: "PATCH",
          headers: { ...headers, Prefer: "return=minimal" },
          body: JSON.stringify({ clicks_count: nextClicks })
        }
      ).catch(() => {});
    }
  }

  const finalSlug = matched?.slug || parts[parts.length - 1] || slug;
  const params = new URLSearchParams();
  params.set("click_id", clickId);
  params.set("slug", String(finalSlug));
  params.set("sub1", String(finalSlug));

  if (matched?.id) {
    params.set("shortlink_id", String(matched.id));
  }
  if (matched?.offer_code) {
    params.set("o", String(matched.offer_code));
    params.set("offer_code", String(matched.offer_code));
  } else {
    params.set("o", String(finalSlug));
    params.set("offer_code", String(finalSlug));
  }

  if (matched?.partner_code) {
    params.set("u", String(matched.partner_code));
    params.set("partner_code", String(matched.partner_code));
  } else {
    if (req.query?.u) params.set("u", String(req.query.u));
    if (req.query?.partner_code) params.set("partner_code", String(req.query.partner_code));
  }

  res.writeHead(302, { Location: `/api/go?${params.toString()}` });
  return res.end();
};
