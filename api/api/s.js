const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "")
  .trim()
  .replace(/\/+$/, "");

const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

function sendError(res, status, error) {
  return res.status(status).json({
    success: false,
    error
  });
}

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return sendError(res, 405, "Method not allowed");
  }

  try {
    if (!SUPABASE_URL || !SERVICE_KEY) {
      throw new Error("Missing Supabase server environment");
    }

    const slug = String(req.query?.slug || "")
      .trim()
      .toLowerCase();

    if (!slug || !/^[a-z0-9_-]{2,80}$/.test(slug)) {
      return sendError(res, 400, "Invalid slug");
    }

    const headers = {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`
    };

    const query = new URLSearchParams({
      select: "id,slug,partner_code,offer_code,is_active",
      slug: `eq.${slug}`,
      limit: "1"
    });

    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/shortlinks?${query}`,
      { headers }
    );

    const text = await response.text();
    const rows = text ? JSON.parse(text) : [];

    if (!response.ok) {
      throw new Error(rows?.message || "Shortlink lookup failed");
    }

    const link = rows?.[0];

    if (!link) {
      return sendError(res, 404, "Short link not found");
    }

    if (link.is_active !== true) {
      return sendError(res, 410, "Short link is disabled");
    }

    if (!link.partner_code || !link.offer_code) {
      return sendError(res, 400, "Shortlink is missing partner or offer code");
    }

    const clickId = `CLK_${crypto.randomUUID().replace(/-/g, "")}`;

    const params = new URLSearchParams({
      partner_code: link.partner_code,
      offer_code: link.offer_code,
      click_id: clickId,
      slug: link.slug,
      shortlink_id: String(link.id)
    });

    return res.redirect(302, `/api/go?${params.toString()}`);
  } catch (error) {
    console.error("TrackLo shortlink error:", error.message);
    return sendError(res, 500, "Shortlink redirect failed");
  }
};
