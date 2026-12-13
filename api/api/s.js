import crypto from "crypto";

function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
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

    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json"
    };

    const r = await fetch(
      `${baseUrl}/rest/v1/shortlinks?select=id,slug,partner_code,offer_code,is_active,clicks_count&slug=ilike.${encodeURIComponent(slug)}&limit=1`,
      { headers }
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

    const clickId = `CLK_${crypto.randomUUID().replace(/-/g, "")}`;
    const currentClicks = Number(link.clicks_count || 0);

    // 1. Shortlink ka click count badhao
    await fetch(`${baseUrl}/rest/v1/shortlinks?id=eq.${encodeURIComponent(link.id)}`, {
      method: "PATCH",
      headers: {
        ...headers,
        Prefer: "return=minimal"
      },
      body: JSON.stringify({ clicks_count: currentClicks + 1 })
    });

    // 2. Click ID ko clicks table mein save karo (agar table bani hai)
    await fetch(`${baseUrl}/rest/v1/clicks`, {
      method: "POST",
      headers: {
        ...headers,
        Prefer: "return=minimal"
      },
      body: JSON.stringify({
        click_id: clickId,
        shortlink_id: link.id,
        slug: link.slug || slug,
        partner_code: link.partner_code || null,
        offer_code: link.offer_code || null
      })
    });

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
    params.set("click_id", clickId);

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
