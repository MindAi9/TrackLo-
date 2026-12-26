const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "")
  .trim()
  .replace(/\/+$/, "");

const SUPABASE_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  ""
).trim();

const BOT_UA_RE =
  /bot|crawler|spider|slurp|facebookexternalhit|whatsapp|telegrambot|discordbot|linkedinbot|embedly|headless/i;

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function cleanSlug(value) {
  let slug = Array.isArray(value) ? value.join("/") : String(value || "");

  try {
    slug = decodeURIComponent(slug);
  } catch {
    // Keep original slug if decoding fails.
  }

  return slug
    .trim()
    .replace(/^\/+/, "")
    .replace(/^(s|h)\//i, "")
    .replace(/\/+$/, "");
}

function extractSlugFromReq(req) {
  if (req.query?.slug) {
    return cleanSlug(req.query.slug);
  }

  const rawPath = String(req.url || "").split("?")[0];
  return cleanSlug(rawPath.replace(/^\/api\/s\/?/i, ""));
}

module.exports = async (req, res) => {
  try {
    if (!["GET", "HEAD"].includes(req.method)) {
      return res.status(405).json({
        success: false,
        error: "Method not allowed"
      });
    }

    if (!SUPABASE_URL || !SUPABASE_KEY) {
      return res.status(500).json({
        success: false,
        error: "Missing Supabase configuration"
      });
    }

    const slug = extractSlugFromReq(req);

    if (!slug || slug.length > 150) {
      return res.status(400).json({
        success: false,
        error: "Invalid slug"
      });
    }

    const headers = {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      Accept: "application/json"
    };

    const lookup = await fetch(
      `${SUPABASE_URL}/rest/v1/shortlinks?select=id,slug,partner_code,offer_code,is_active&slug=eq.${encodeURIComponent(slug)}&limit=1`,
      { headers }
    );

    const lookupText = await lookup.text();
    const rows = parseJson(lookupText);

    if (!lookup.ok) {
      console.error("Shortlink lookup failed:", lookupText);
      return res.status(502).json({
        success: false,
        error: "Shortlink database lookup failed"
      });
    }

    const matched = Array.isArray(rows) ? rows[0] : null;

    if (!matched) {
      return res.status(404).json({
        success: false,
        error: "Shortlink not found"
      });
    }

    if (matched.is_active !== true) {
      return res.status(410).json({
        success: false,
        error: "This shortlink is inactive"
      });
    }

    if (!matched.partner_code || !matched.offer_code) {
      return res.status(422).json({
        success: false,
        error: "Shortlink is missing partner or offer code"
      });
    }

    const ua = String(req.headers["user-agent"] || "");
    const isPreview = req.method === "HEAD" || BOT_UA_RE.test(ua);

    const clickId = `CLK_${Date.now()}_${crypto
      .randomBytes(5)
      .toString("hex")
      .toUpperCase()}`;

    const params = new URLSearchParams();
    params.set("click_id", clickId);
    params.set("slug", matched.slug);
    params.set("sub1", matched.slug);
    params.set("u", matched.partner_code);
    params.set("partner_code", matched.partner_code);
    params.set("o", matched.offer_code);
    params.set("offer_code", matched.offer_code);
    params.set("shortlink_id", String(matched.id));

    if (isPreview) {
      params.set("preview", "1");
    }

    const redirectUrl = `/api/go?${params.toString()}`;

    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.writeHead(302, { Location: redirectUrl });
    return res.end();
  } catch (error) {
    console.error("Shortlink API:", error);
    return res.status(500).json({
      success: false,
      error: "Shortlink redirect failed",
      details: error.message
    });
  }
};
