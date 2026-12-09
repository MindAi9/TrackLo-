function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

function isUuid(val) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(val || "").trim()
  );
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  try {
    const slug = String(req.query?.slug || "")
      .trim()
      .replace(/^\/+/, "");

    if (!slug) {
      return res.status(400).json({ success: false, error: "Slug is required" });
    }

    const baseUrl = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const key = (
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_ANON_KEY ||
      ""
    ).trim();

    if (!baseUrl || !key) {
      throw new Error("Missing Supabase environment");
    }

    const r = await fetch(
      `${baseUrl}/rest/v1/shortlinks?select=id,slug,partner_code,offer_code,is_active,clicks_count&slug=ilike.${encodeURIComponent(slug)}&limit=1`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json"
        }
      }
    );

    const rows = parseJsonSafe(await r.text());
    if (!r.ok) {
      throw new Error(rows?.message || `Database error ${r.status}`);
    }

    const link = rows?.[0];
    if (!link) {
      return res.status(404).json({ success: false, error: "Short link not found" });
    }

    if (link.is_active === false) {
      return res.status(410).json({ success: false, error: "Short link disabled" });
    }

    const currentClicks = Number(link.clicks_count || 0);
    await fetch(
      `${baseUrl}/rest/v1/shortlinks?id=eq.${encodeURIComponent(link.id)}`,
      {
        method: "PATCH",
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal"
        },
        body: JSON.stringify({ clicks_count: currentClicks + 1 })
      }
    ).catch(() => {});

    const offerCode = String(link.offer_code || "").trim();
    const partnerCode = String(link.partner_code || "").trim();

    if (!offerCode) {
      return res.status(404).json({ success: false, error: "Offer code missing on shortlink" });
    }

    const params = new URLSearchParams();
    if (partnerCode) params.set("partner_code", partnerCode);
    params.set("offer_code", offerCode);
    params.set("slug", link.slug || slug);
    params.set("sub1", link.slug || slug);

    return res.redirect(302, `/api/go?${params.toString()}`);
  } catch (error) {
    console.error("Shortlink error:", error);
    return res.status(500).json({
      success: false,
      error: "Shortlink redirect failed",
      details: error.message
    });
  }
}
