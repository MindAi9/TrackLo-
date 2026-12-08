const crypto = require("crypto");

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
    const uCode = String(req.query?.u || "").trim();
    const oCode = String(req.query?.o || "").trim();
    const tag = String(req.query?.tag || "")
      .trim()
      .slice(0, 40)
      .replace(/[^a-zA-Z0-9_-]/g, "");

    if (!uCode || !/^[a-zA-Z0-9_-]+$/.test(uCode) || !oCode) {
      return res.status(400).json({
        success: false,
        error: "Invalid User Code or Offer Code"
      });
    }

    const baseUrl = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

    if (!baseUrl || !key) {
      throw new Error("Missing Supabase environment");
    }

    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json"
    };

    async function db(path, options = {}) {
      const r = await fetch(`${baseUrl}/rest/v1/${path}`, {
        ...options,
        headers: { ...headers, ...(options.headers || {}) }
      });

      const text = await r.text();
      const data = parseJsonSafe(text);

      if (!r.ok) {
        throw new Error(data?.message || `Database error ${r.status}`);
      }
      return data;
    }

    // 1. Find creator by partner_code or id
    let creators = await db(
      `profiles?select=id,partner_code,role,status,is_suspended&partner_code=eq.${encodeURIComponent(uCode)}&limit=1`
    );
    let creator = creators?.[0];

    if (!creator && /^[0-9a-fA-F-]{8,}$/.test(uCode)) {
      creators = await db(
        `profiles?select=id,partner_code,role,status,is_suspended&id=eq.${encodeURIComponent(uCode)}&limit=1`
      );
      creator = creators?.[0];
    }

    if (!creator) {
      return res.status(404).json({ success: false, error: "Creator not found" });
    }

    if (
      creator.is_suspended === true ||
      String(creator.status || "").toLowerCase() === "suspended"
    ) {
      return res.status(403).json({ success: false, error: "Creator account is suspended" });
    }

    // 2. Find offer by offer_code or id
    let offers = await db(
      `offers?select=id,offer_code,offer_url,status,is_paused&offer_code=eq.${encodeURIComponent(oCode)}&limit=1`
    );
    let offer = offers?.[0];

    if (!offer) {
      offers = await db(
        `offers?select=id,offer_code,offer_url,status,is_paused&id=eq.${encodeURIComponent(oCode)}&limit=1`
      );
      offer = offers?.[0];
    }

    if (!offer || !offer.offer_url) {
      return res.status(404).json({ success: false, error: "Offer not found or URL missing" });
    }

    if (
      offer.is_paused === true ||
      ["paused", "inactive", "archived"].includes(String(offer.status || "").toLowerCase())
    ) {
      return res.status(403).json({ success: false, error: "Offer is not active" });
    }

    // 3. Check existing assignment or offer_approvals
    const existingAssignments = await db(
      `assignments?select=id,status&creator_id=eq.${encodeURIComponent(creator.id)}&offer_id=eq.${encodeURIComponent(offer.id)}&limit=1`
    );
    let assignment = existingAssignments?.[0];

    if (!assignment) {
      const approvals = await db(
        `offer_approvals?select=id,approved,status&creator_id=eq.${encodeURIComponent(creator.id)}&offer_id=eq.${encodeURIComponent(offer.id)}&limit=1`
      );
      const approval = approvals?.[0];
      const isApproved =
        approval &&
        (approval.approved === true ||
          ["approved", "active"].includes(String(approval.status || "").toLowerCase()));

      if (!isApproved) {
        return res.status(403).json({
          success: false,
          error: "Creator is not approved for this offer"
        });
      }

      const createdAssign = await db("assignments", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({
          creator_id: creator.id,
          offer_id: offer.id,
          status: "active"
        })
      });
      assignment = Array.isArray(createdAssign) ? createdAssign[0] : createdAssign;
    }

    const assignmentId = assignment?.id || `${creator.id}_${offer.id}`;
    const clickId = "CLK_" + crypto.randomBytes(16).toString("hex");

    const rawOfferUrl = String(offer.offer_url).trim();
    const destination = new URL(
      rawOfferUrl.startsWith("http://") || rawOfferUrl.startsWith("https://")
        ? rawOfferUrl
        : `https://${rawOfferUrl}`
    );

    destination.searchParams.set("aff_click_id", clickId);
    if (tag) destination.searchParams.set("sub1", tag);

    const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const userAgent = String(req.headers["user-agent"] || "");

    const visitorHash =
      "v_" +
      crypto
        .createHash("sha256")
        .update(`${ip}|${userAgent}|${assignmentId}`)
        .digest("hex")
        .slice(0, 32);

    const previous = await db(
      `clicks?creator_id=eq.${encodeURIComponent(creator.id)}&offer_id=eq.${encodeURIComponent(offer.id)}&visitor_hash=eq.${encodeURIComponent(visitorHash)}&limit=1&select=id`
    );

    await db("clicks", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        click_id: clickId,
        offer_id: offer.id,
        creator_id: creator.id,
        assignment_id: assignment?.id || null,
        visitor_hash: visitorHash,
        is_unique: !previous?.length,
        custom_tag: tag || null
      })
    });

    return res.redirect(302, destination.toString());
  } catch (error) {
    console.error("TrackLo go.js error:", error);
    return res.status(500).json({
      success: false,
      error: "Tracking server error",
      details: error.message
    });
  }
};
