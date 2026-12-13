const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const POSTBACK_SECRET = String(process.env.POSTBACK_SECRET || "").trim();

function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

module.exports = async (req, res) => {
  try {
    if (!SUPABASE_URL || !SERVICE_KEY) {
      return res.status(500).json({ success: false, error: "Server Supabase configuration missing" });
    }

    const q = { ...(req.query || {}), ...(typeof req.body === "object" && req.body ? req.body : {}) };
    const clickId = String(q.click_id || q.aff_click_id || "").trim();
    const secret = String(q.secret || q.key || q.token || "").trim();
    const rawPayout = q.payout ?? q.amount ?? q.revenue;

    if (!clickId) {
      return res.status(400).json({ success: false, error: "Missing click_id" });
    }

    if (POSTBACK_SECRET && secret !== POSTBACK_SECRET) {
      return res.status(403).json({ success: false, error: "Invalid postback secret" });
    }

    const headers = {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    };

    // 1. Click ढूँढो
    const clickRes = await fetch(
      `${SUPABASE_URL}/rest/v1/clicks?select=*&click_id=eq.${encodeURIComponent(clickId)}&limit=1`,
      { headers }
    );
    const clicks = parseJsonSafe(await clickRes.text());
    const clickRow = Array.isArray(clicks) ? clicks[0] : null;

    if (!clickRow) {
      return res.status(404).json({ success: false, error: "Click not found" });
    }

    // 2. Duplicate conversion चेक करो
    const existingRes = await fetch(
      `${SUPABASE_URL}/rest/v1/conversions?select=id&click_id=eq.${encodeURIComponent(clickId)}&limit=1`,
      { headers }
    );
    const existingRows = parseJsonSafe(await existingRes.text());
    if (Array.isArray(existingRows) && existingRows.length > 0) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        click_id: clickId,
        conversion_id: existingRows[0].id
      });
    }

    // 3. Assignment ढूँढो (अगर clickRow में assignment_id नहीं है तो offer_id + creator_id से निकालो)
    let assignmentId = clickRow.assignment_id || null;
    let assignmentRow = null;

    if (assignmentId) {
      const aRes = await fetch(
        `${SUPABASE_URL}/rest/v1/assignments?select=*&id=eq.${encodeURIComponent(assignmentId)}&limit=1`,
        { headers }
      );
      const aRows = parseJsonSafe(await aRes.text());
      assignmentRow = Array.isArray(aRows) ? aRows[0] : null;
    } else if (clickRow.offer_id && clickRow.creator_id) {
      const aRes = await fetch(
        `${SUPABASE_URL}/rest/v1/assignments?select=*&offer_id=eq.${encodeURIComponent(clickRow.offer_id)}&creator_id=eq.${encodeURIComponent(clickRow.creator_id)}&limit=1`,
        { headers }
      );
      const aRows = parseJsonSafe(await aRes.text());
      assignmentRow = Array.isArray(aRows) ? aRows[0] : null;
      if (assignmentRow?.id) {
        assignmentId = assignmentRow.id;
      }
    }

    const finalPayout = Number.isFinite(Number(rawPayout)) && String(rawPayout).trim() !== ""
      ? Number(rawPayout)
      : Number(assignmentRow?.creator_payout ?? clickRow.payout ?? 0);

    const conversionId = `CNV_${Date.now()}_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

    const insertPayload = {
      id: conversionId,
      click_id: clickId,
      offer_id: clickRow.offer_id,
      creator_id: clickRow.creator_id,
      assignment_id: assignmentId || null,
      payout: Number.isFinite(finalPayout) ? finalPayout : 0,
      status: "approved",
      partner_code: clickRow.partner_code || null,
      offer_code: clickRow.offer_code || null
    };

    const insRes = await fetch(`${SUPABASE_URL}/rest/v1/conversions`, {
      method: "POST",
      headers: {
        ...headers,
        Prefer: "return=representation"
      },
      body: JSON.stringify(insertPayload)
    });

    const insText = await insRes.text();
    const insData = parseJsonSafe(insText);

    if (!insRes.ok) {
      // अगर conversions में कोई extra column match न हो तो minimal payload से try करो
      const fallbackRes = await fetch(`${SUPABASE_URL}/rest/v1/conversions`, {
        method: "POST",
        headers: {
          ...headers,
          Prefer: "return=representation"
        },
        body: JSON.stringify({
          id: conversionId,
          click_id: clickId,
          offer_id: clickRow.offer_id,
          creator_id: clickRow.creator_id,
          payout: Number.isFinite(finalPayout) ? finalPayout : 0,
          status: "approved"
        })
      });

      const fallbackData = parseJsonSafe(await fallbackRes.text());
      if (!fallbackRes.ok) {
        return res.status(500).json({
          success: false,
          error: fallbackData?.message || insData?.message || "Failed to record conversion"
        });
      }

      return res.status(200).json({
        success: true,
        click_id: clickId,
        conversion: Array.isArray(fallbackData) ? fallbackData[0] : fallbackData
      });
    }

    return res.status(200).json({
      success: true,
      click_id: clickId,
      conversion: Array.isArray(insData) ? insData[0] : insData
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: "Postback error",
      details: err && err.message ? err.message : String(err)
    });
  }
};
