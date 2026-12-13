const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "")
  .trim()
  .replace(/\/+$/, "");

const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value || "")
  );
}

function pickFirst(row, keys) {
  for (const key of keys) {
    const value = row?.[key];
    if (value !== undefined && value !== null && String(value).trim()) {
      return String(value).trim();
    }
  }
  return "";
}

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({
      success: false,
      error: "Method not allowed"
    });
  }

  try {
    if (!SUPABASE_URL || !SERVICE_KEY) {
      throw new Error("Missing Supabase server environment");
    }

    const q = req.query || {};

    const partnerCode = String(q.partner_code || q.u || "").trim();
    const offerCode = String(q.offer_code || q.o || "").trim();
    const clickId = String(q.click_id || "").trim() ||
      `CLK_${crypto.randomUUID().replace(/-/g, "")}`;

    const slug = String(q.slug || q.sub1 || "").trim();
    const shortlinkId = String(q.shortlink_id || "").trim();

    if (!partnerCode || !offerCode) {
      return res.status(400).json({
        success: false,
        error: "partner_code and offer_code are required"
      });
    }

    const headers = {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json"
    };

    async function db(path, options = {}) {
      const response = await fetch(
        `${SUPABASE_URL}/rest/v1/${path}`,
        {
          ...options,
          headers: {
            ...headers,
            ...(options.headers || {})
          }
        }
      );

      const text = await response.text();
      let data = null;

      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { message: text };
      }

      if (!response.ok) {
        throw new Error(
          data?.message || `Supabase error ${response.status}`
        );
      }

      return data;
    }

    // 1. Find creator in profiles (UUID ID).
    const profileQuery = new URLSearchParams({
      select: "id,partner_code,role,status,is_suspended,owner_code",
      partner_code: `eq.${partnerCode}`,
      limit: "1"
    });

    const profiles = await db(`profiles?${profileQuery}`);
    const creator = profiles?.[0];

    if (!creator || !isUuid(creator.id)) {
      return res.status(404).json({
        success: false,
        error: "Creator profile not found"
      });
    }

    if (String(creator.role).toLowerCase() !== "creator") {
      return res.status(403).json({
        success: false,
        error: "Partner code does not belong to a creator"
      });
    }

    if (
      creator.is_suspended === true ||
      String(creator.status || "").toLowerCase() === "suspended"
    ) {
      return res.status(403).json({
        success: false,
        error: "Creator account is suspended"
      });
    }

    // 2. Find offer by offer_code.
    const offerQuery = new URLSearchParams({
      select: "*",
      offer_code: `eq.${offerCode}`,
      limit: "1"
    });

    const offers = await db(`offers?${offerQuery}`);
    const offer = offers?.[0];

    if (!offer || !isUuid(offer.id)) {
      return res.status(404).json({
        success: false,
        error: "Offer not found or offer ID is invalid"
      });
    }

    if (
      String(offer.status || "").toLowerCase() !== "active" ||
      offer.is_paused === true
    ) {
      return res.status(410).json({
        success: false,
        error: "Offer is not active"
      });
    }

    // 3. Find active assignment for this creator and offer.
    const assignmentQuery = new URLSearchParams({
      select: "id,offer_id,creator_id,publisher_id,network_payout,creator_payout,status",
      offer_id: `eq.${offer.id}`,
      creator_id: `eq.${creator.id}`,
      status: "eq.active",
      limit: "1"
    });

    const assignments = await db(`assignments?${assignmentQuery}`);
    const assignment = assignments?.[0];

    if (
      !assignment ||
      !isUuid(assignment.id) ||
      String(assignment.offer_id) !== String(offer.id) ||
      String(assignment.creator_id) !== String(creator.id)
    ) {
      return res.status(403).json({
        success: false,
        error: "No active assignment for this creator and offer"
      });
    }

    // 4. Resolve destination URL.
    const destination = pickFirst(offer, [
      "url",
      "offer_url",
      "tracking_url",
      "destination_url"
    ]);

    if (!destination) {
      return res.status(400).json({
        success: false,
        error: "Offer destination URL is missing"
      });
    }

    let target;

    try {
      target = new URL(
        /^https?:\/\//i.test(destination)
          ? destination
          : `https://${destination}`
      );
    } catch {
      return res.status(400).json({
        success: false,
        error: "Offer destination URL is invalid"
      });
    }

    // Pass TrackLo click ID to the affiliate network.
    target.searchParams.set("aff_click_id", clickId);

    // 5. Create a privacy-preserving visitor hash.
    const forwardedFor = String(req.headers["x-forwarded-for"] || "");
    const ip = forwardedFor.split(",")[0].trim();
    const userAgent = String(req.headers["user-agent"] || "");

    const hashSecret =
      process.env.CLICK_HASH_SECRET || SERVICE_KEY;

    const visitorHash = crypto
      .createHmac("sha256", hashSecret)
      .update(`${ip}|${userAgent}`)
      .digest("hex");

    const visitorQuery = new URLSearchParams({
      select: "id",
      offer_id: `eq.${offer.id}`,
      creator_id: `eq.${creator.id}`,
      visitor_hash: `eq.${visitorHash}`,
      created_at: `gte.${new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()}`,
      limit: "1"
    });

    const previousClicks = await db(`clicks?${visitorQuery}`);
    const isUnique = !previousClicks?.length;

    // 6. Insert click using only columns in your supplied clicks schema.
    const clickPayload = {
      click_id: clickId,
      offer_id: offer.id,
      creator_id: creator.id,
      assignment_id: assignment.id,
      visitor_hash: visitorHash,
      is_unique: isUnique,
      partner_code: creator.partner_code,
      offer_code: String(offer.offer_code || offerCode),
      slug: slug || null,
      shortlink_id: shortlinkId || null,
      partner_id: assignment.publisher_id
        ? String(assignment.publisher_id)
        : null,
      payout: Number(assignment.creator_payout || 0)
    };

    const inserted = await db("clicks?select=id", {
      method: "POST",
      headers: {
        Prefer: "return=representation"
      },
      body: JSON.stringify(clickPayload)
    });

    if (!inserted?.length) {
      throw new Error("Click insert returned no record");
    }

    // 7. Increment shortlink counter atomically via SQL RPC.
    if (isUuid(shortlinkId)) {
      try {
        await db("rpc/increment_shortlink_clicks", {
          method: "POST",
          body: JSON.stringify({
            p_shortlink_id: shortlinkId
          })
        });
      } catch (error) {
        console.error("Shortlink counter update failed:", error.message);
      }
    }

    return res.redirect(302, target.toString());
  } catch (error) {
    console.error("TrackLo go error:", error.message);

    return res.status(500).json({
      success: false,
      error: "Click tracking failed",
      details: error.message
    });
  }
};
