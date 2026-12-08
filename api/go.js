const crypto = require("crypto");

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  try {
    const code = String(req.query.code || "").trim().toUpperCase();
    const tag = String(req.query.tag || "").trim().slice(0, 40).replace(/[^a-zA-Z0-9_-]/g, "");
    const baseUrl = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

    if (!baseUrl || !key) throw new Error("Missing server environment");
    if (!code) return res.status(400).json({ success: false, error: "Code is required" });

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
      const txt = await r.text();
      const data = txt ? JSON.parse(txt) : null;
      if (!r.ok) throw new Error(data?.message || `DB error ${r.status}`);
      return data;
    }

    // 1. Pehle assignments mein code check karo
    let creatorId = null;
    let offerId = null;
    let assignmentId = null;

    const assigns = await db(`assignments?short_code=eq.${encodeURIComponent(code)}&limit=1`);
    if (assigns && assigns.length) {
      creatorId = assigns[0].creator_id;
      offerId = assigns[0].offer_id;
      assignmentId = assigns[0].id;
    } else {
      // 2. Nahi mila to profiles mein partner_code (PRT-...) se creator dhundho
      const cleanCode = code.startsWith("PRT-") ? code : `PRT-${code}`;
      const profs = await db(`profiles?or=(partner_code.eq.${encodeURIComponent(code)},partner_code.eq.${encodeURIComponent(cleanCode)})&limit=1`);
      if (profs && profs.length) {
        creatorId = profs[0].id;
      }
    }

    if (!creatorId) {
      return res.status(404).json({ success: false, error: "Creator/Code not found" });
    }

    // 3. Offer uthao (agar assignment mein offer_id hai to wahi, warna latest active offer)
    let offer = null;
    if (offerId) {
      const oList = await db(`offers?id=eq.${encodeURIComponent(offerId)}&limit=1`);
      offer = oList?.[0];
    }
    if (!offer) {
      const oList = await db(`offers?status=eq.active&order=created_at.desc&limit=1`);
      offer = oList?.[0];
    }

    if (!offer || !offer.offer_url) {
      return res.status(404).json({ success: false, error: "No active offer URL found" });
    }

    const clickId = "CLK_" + crypto.randomBytes(12).toString("hex");
    let rawUrl = String(offer.offer_url).trim();
    rawUrl = rawUrl.includes("{click_id}")
      ? rawUrl.replace(/\{click_id\}/g, clickId)
      : `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}aff_click_id=${clickId}`;

    const destination = new URL(rawUrl);
    destination.searchParams.set("aff_click_id", clickId);
    if (tag) destination.searchParams.set("sub1", tag);

    await db("clicks", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        click_id: clickId,
        offer_id: offer.id,
        creator_id: creatorId,
        assignment_id: assignmentId,
        visitor_hash: "v_" + crypto.randomBytes(8).toString("hex"),
        is_unique: true,
        custom_tag: tag || null
      })
    });

    return res.redirect(302, destination.toString());
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};
