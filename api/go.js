const crypto = require("crypto");

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  try {
    const uCode = String(req.query.u || req.query.code || "").trim().toUpperCase();
    const oCode = String(req.query.o || req.query.offer || "").trim().toUpperCase();
    const tag = String(req.query.tag || "")
      .trim()
      .slice(0, 40)
      .replace(/[^a-zA-Z0-9_-]/g, "");

    const baseUrl = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

    if (!baseUrl || !key) {
      throw new Error("Missing server environment");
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
      const txt = await r.text();
      const data = txt ? JSON.parse(txt) : null;
      if (!r.ok) throw new Error(data?.message || `DB error ${r.status}`);
      return data;
    }

    let creatorId = null;
    let assignmentId = null;

    if (uCode) {
      const profs = await db(`profiles?partner_code=eq.${encodeURIComponent(uCode)}&limit=1`);
      if (profs && profs.length) {
        creatorId = profs[0].id;
      }

      if (!creatorId) {
        const assigns = await db(`assignments?short_code=eq.${encodeURIComponent(uCode)}&limit=1`);
        if (assigns && assigns.length) {
          creatorId = assigns[0].creator_id || null;
          assignmentId = assigns[0].id || null;
        }
      }
    }

    if (!creatorId) {
      const anyCreator = await db(`profiles?role=eq.creator&limit=1`);
      if (anyCreator && anyCreator.length) {
        creatorId = anyCreator[0].id;
      }
    }

    let offer = null;
    if (oCode) {
      const cleanNum = oCode.replace(/\D/g, "");
      if (cleanNum) {
        const byNum = await db(`offers?offer_code=eq.${encodeURIComponent(cleanNum)}&limit=1`).catch(() => []);
        offer = byNum?.[0] || null;
      }
      if (!offer && /^[0-9a-fA-F-]{8,36}$/.test(oCode)) {
        const byId = await db(`offers?id=eq.${encodeURIComponent(oCode)}&limit=1`).catch(() => []);
        offer = byId?.[0] || null;
      }
    }

    if (!offer) {
      const latest = await db(`offers?order=created_at.desc&limit=1`);
      offer = latest?.[0] || null;
    }

    if (!offer || !offer.offer_url) {
      return res.status(404).json({ success: false, error: "Offer URL missing" });
    }

    if (!assignmentId && creatorId && offer.id) {
      const foundAssign = await db(
        `assignments?creator_id=eq.${encodeURIComponent(creatorId)}&offer_id=eq.${encodeURIComponent(offer.id)}&limit=1`
      ).catch(() => []);
      assignmentId = foundAssign?.[0]?.id || null;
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
