
const crypto = require("crypto");

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({
      success: false,
      error: "Method not allowed"
    });
  }

  try {
    const code = String(req.query.code || "")
      .trim().toUpperCase();

    const tag = String(req.query.tag || "")
      .trim()
      .slice(0, 40)
      .replace(/[^a-zA-Z0-9_-]/g, "");

    const baseUrl = (process.env.SUPABASE_URL || "")
      .trim().replace(/\/+$/, "");

    const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "")
      .trim();

    if (!baseUrl || !key) {
      throw new Error("Missing server environment");
    }

    if (!code) {
      return res.status(400).json({
        success: false,
        error: "Short code is required"
      });
    }

    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json"
    };

    async function db(path, options = {}) {
      const response = await fetch(
        `${baseUrl}/rest/v1/${path}`,
        {
          ...options,
          headers: {
            ...headers,
            ...(options.headers || {})
          }
        }
      );

      const body = await response.text();

      let data;
      try {
        data = body ? JSON.parse(body) : null;
      } catch {
        data = { message: body };
      }

      if (!response.ok) {
        throw new Error(
          data?.message || `Database error ${response.status}`
        );
      }

      return data;
    }

    // 1. Find active assignment by short code
    const aq = new URLSearchParams({
      select: "id,offer_id,creator_id,status,short_code",
      short_code: `eq.${code}`,
      status: "eq.active",
      limit: "1"
    });

    const assignments = await db(`assignments?${aq}`);

    if (!assignments || !assignments.length) {
      return res.status(404).json({
        success: false,
        error: "Active assignment not found"
      });
    }

    const assignment = assignments[0];

    // 2. Verify offer
    const oq = new URLSearchParams({
      select: "id,offer_url,status,is_paused",
      id: `eq.${assignment.offer_id}`,
      limit: "1"
    });

    const offers = await db(`offers?${oq}`);
    const offer = offers?.[0];

    if (
      !offer ||
      offer.status !== "active" ||
      offer.is_paused === true
    ) {
      return res.status(403).json({
        success: false,
        error: "Offer is inactive or paused"
      });
    }

    // 3. Validate the real destination
    if (!offer.offer_url) {
      throw new Error("Offer URL is missing");
    }

    const destination = new URL(offer.offer_url);

    if (
      destination.protocol !== "https:" ||
      destination.hostname !== "aff.taskzone.xyz"
    ) {
      throw new Error("Offer URL is not the approved TaskZone URL");
    }

    if (!destination.searchParams.has("aff_click_id")) {
      throw new Error("Offer URL must contain aff_click_id");
    }

    // 4. Generate click ID
    const clickId =
      "CLK_" + crypto.randomBytes(16).toString("hex");

    const visitorHash =
      "v_" + crypto.randomBytes(12).toString("hex");

    destination.searchParams.set("aff_click_id", clickId);

    // 5. Save real click in Supabase
    const click = {
      click_id: clickId,
      offer_id: assignment.offer_id,
      creator_id: assignment.creator_id,
      assignment_id: assignment.id,
      visitor_hash: visitorHash,
      is_unique: true,
      custom_tag: tag || null
    };

    await db("clicks", {
      method: "POST",
      headers: {
        Prefer: "return=minimal"
      },
      body: JSON.stringify(click)
    });

    // 6. Redirect only after successful database insert
    return res.redirect(302, destination.toString());

  } catch (error) {
    console.error("TrackLo Go Error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Click tracking failed",
      details: error.message
    });
  }
};
