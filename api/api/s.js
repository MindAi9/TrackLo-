function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

module.exports = async (req, res) => {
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
    const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

    if (!baseUrl || !key) {
      throw new Error("Missing Supabase environment");
    }

    const r = await fetch(
      `${baseUrl}/rest/v1/shortlinks?select=id,slug,target_url,is_active,clicks&slug=eq.${encodeURIComponent(slug)}&limit=1`,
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
    if (!link || !link.target_url) {
      return res.status(404).json({ success: false, error: "Short link not found" });
    }

    if (link.is_active === false) {
      return res.status(410).json({ success: false, error: "Short link disabled" });
    }

    const currentClicks = Number(link.clicks || 0);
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
        body: JSON.stringify({ clicks: currentClicks + 1 })
      }
    );

    const rawUrl = String(link.target_url).trim();
    const dest =
      rawUrl.startsWith("http://") || rawUrl.startsWith("https://")
        ? rawUrl
        : `https://${rawUrl}`;

    return res.redirect(302, dest);
  } catch (error) {
    console.error("Shortlink error:", error);
    return res.status(500).json({
      success: false,
      error: "Shortlink redirect failed",
      details: error.message
    });
  }
};
