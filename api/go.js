
const crypto = require("crypto");

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  try {
    const uCode = String(req.query.u || "").trim();
    const oCode = String(req.query.o || "").trim();
    const tag = String(req.query.tag || "")
      .trim()
      .slice(0, 40)
      .replace(/[^a-zA-Z0-9_-]/g, "");

    // Only numeric User Codes and Offer Codes
    if (!/^\d+$/.test(uCode) || !/^\d+$/.test(oCode)) {
      return res.status(400).json({
        success: false,
        error: "Invalid User Code or Offer Code"
      });
    }

    const baseUrl = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

    if (!baseUrl || !key) {
      throw new Error("Missing Supabase environment variables");
    }

    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json"
    };

    async function db(path, options = {}) {
      const response = await fetch(`${baseUrl}/rest/v1/${path}`, {
        ...options,
        headers: { ...headers, ...(options.headers || {}) }
      });

      const text = await response.text();
      let data = null;

      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        throw new Error("Invalid database response");
      }

      if (!response.ok) {
        throw new Error(data?.message || `Database error ${response.status}`);
      }

      return data;
    }

    // 1. Find the exact active Creator
    const creators = await db(
      `profiles?partner_code=eq.${encodeURIComponent(uCode)}&role=eq.creator&status=eq.active&is_suspended=eq.false&select=id&limit=1`
    );

    const creator = creators?.[0];

    if (!creator) {
      return res.status(404).json({
        success: false,
        error: "Creator not found or inactive"
      });
    }

    // 2. Find the exact active Offer
    const offers = await db(
      `offers?offer_code=eq.${encodeURIComponent(oCode)}&status=eq.active&is_paused=eq.false&select=id,offer_url&limit=1`
    );

    const offer = offers?.[0];

    if (!offer || !offer.offer_url) {
      return res.status(404).json({
        success: false,
        error: "Offer not found, inactive, or URL missing"
      });
    }

    // 3. Verify an active assignment between this Creator and Offer
    const assignments = await db(
      `assignments?creator_id=eq.${encodeURIComponent(creator.id)}&offer_id=eq.${encodeURIComponent(offer.id)}&status=eq.active&select=id&limit=1`
    );

    const assignment = assignments?.[0];

    if (!assignment) {
      return res.status(403).json({
        success: false,
        error: "No active assignment for this Creator and Offer"
      });
    }

    // 4. Generate one unique click ID
    const clickId = "CLK_" + crypto.randomBytes(16).toString("hex");

    // 5. Prepare advertiser destination
    let rawUrl = String(offer.offer_url).trim();
    rawUrl = rawUrl.replace(/\{click_id\}/g, clickId);

    const destination = new URL(rawUrl);

    if (destination.protocol !== "https:") {
      throw new Error("Offer URL must use HTTPS");
    }

    destination.searchParams.set("aff_click_id", clickId);

    if (tag) {
      destination.searchParams.set("sub1", tag);
    }

    // 6. Calculate a repeat-visitor hash
    const ip = String(req.headers["x-forwarded-for"] || "")
      .split(",")[0]
      .trim();
    const userAgent = String(req.headers["user-agent"] || "");

    const visitorHash = "v_" + crypto
      .createHash("sha256")
      .update(`${ip}|${userAgent}|${assignment.id}`)
      .digest("hex")
      .slice(0, 32);

    const previousClicks = await db(
      `clicks?assignment_id=eq.${encodeURIComponent(assignment.id)}&visitor_hash=eq.${encodeURIComponent(visitorHash)}&limit=1&select=id`
    );

    // 7. Save the click
    await db("clicks", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        click_id: clickId,
        offer_id: offer.id,
        creator_id: creator.id,
        assignment_id: assignment.id,
        visitor_hash: visitorHash,
        is_unique: !previousClicks?.length,
        custom_tag: tag || null
      })
    });

    // 8. Redirect to advertiser
    return res.redirect(302, destination.toString());

  } catch (error) {
    console.error("TrackLo go.js error:", error);

    return res.status(500).json({
      success: false,
      error: "Tracking server error"
    });
  }
};
