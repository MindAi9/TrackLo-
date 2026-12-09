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

    const r = await fetch(
      `${baseUrl}/rest/v1/shortlinks?select=*&slug=ilike.${encodeURIComponent(slug)}&limit=1`,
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

    if (link.is_active === false || String(link.status || "").toLowerCase() === "inactive") {
      return res.status(410).json({ success: false, error: "Short link disabled" });
    }

    const currentClicks = Number(link.clicks ?? link.clicks_count ?? 0);
    const clickUpdateBody =
      link.clicks !== undefined
        ? { clicks: currentClicks + 1 }
        : link.clicks_count !== undefined
        ? { clicks_count: currentClicks + 1 }
        : { clicks: currentClicks + 1 };

    await fetch(`${baseUrl}/rest/v1/shortlinks?id=eq.${encodeURIComponent(link.id)}`, {
      method: "PATCH",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify(clickUpdateBody)
    }).catch(() => {});

    const rawUrl = String(
      link.target_url || link.destination_url || link.url || ""
    ).trim();

    if (rawUrl) {
      const dest =
        rawUrl.startsWith("http://") || rawUrl.startsWith("https://")
          ? rawUrl
          : `https://${rawUrl}`;
      return res.redirect(302, dest);
    }

    const offerCode = String(link.offer_code || link.offer_id || "").trim();
    const partnerCode = String(link.partner_code || link.user_code || "").trim();

    if (offerCode) {
      const goUrl = `/api/go?partner_code=${encodeURIComponent(partnerCode)}&offer_code=${encodeURIComponent(offerCode)}&sub1=${encodeURIComponent(slug)}`;
      return res.redirect(302, goUrl);
    }

    return res.status(404).json({ success: false, error: "Short link target missing" });
  } catch (error) {
    console.error("Shortlink error:", error);
    return res.status(500).json({
      success: false,
      error: "Shortlink redirect failed",
      details: error.message
    });
  }
}
