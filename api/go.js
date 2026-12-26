
const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SERVICE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const POSTBACK_SECRET = String(process.env.POSTBACK_SECRET || "").trim();

function safeJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

const headers = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  "Content-Type": "application/json",
  Accept: "application/json"
};

async function getRows(path) {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/${path}`,
    { headers }
  );

  const data = safeJson(await response.text());

  if (!response.ok) {
    throw new Error(data?.message || "Database read failed");
  }

  return Array.isArray(data) ? data : [];
}

module.exports = async (req, res) => {
  try {
    if (!["GET", "POST"].includes(req.method)) {
      return res.status(405).json({
        success: false,
        error: "Method not allowed"
      });
    }

    if (!SUPABASE_URL || !SERVICE_KEY || !POSTBACK_SECRET) {
      return res.status(500).json({
        success: false,
        error: "Missing server configuration"
      });
    }

    const body =
      typeof req.body === "string"
        ? safeJson(req.body) || {}
        : req.body || {};

    const q = { ...req.query, ...body };

    const clickId = String(
      q.click_id || q.aff_click_id || ""
    ).trim();

    const secret = String(
      q.secret || q.key || q.token || ""
    ).trim();

    if (!clickId) {
      return res.status(400).json({
        success: false,
        error: "Missing click_id"
      });
    }

    const a = Buffer.from(secret);
    const b = Buffer.from(POSTBACK_SECRET);

    if (
      a.length !== b.length ||
      !crypto.timingSafeEqual(a, b)
    ) {
      return res.status(403).json({
        success: false,
        error: "Invalid postback secret"
      });
    }

    const clicks = await getRows(
      `clicks?select=*&click_id=eq.${encodeURIComponent(clickId)}&limit=1`
    );

    const click = clicks[0];

    if (!click) {
      return res.status(404).json({
        success: false,
        error: "Click not found"
      });
    }

    const existing = await getRows(
      `conversions?select=id,status&click_id=eq.${encodeURIComponent(clickId)}&limit=1`
    );

    if (existing[0]) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        conversion_id: existing[0].id
      });
    }

    if (!click.assignment_id) {
      return res.status(403).json({
        success: false,
        error: "Click has no verified assignment"
      });
    }

    const assignments = await getRows(
      `assignments?select=id,creator_payout,status&id=eq.${encodeURIComponent(click.assignment_id)}&limit=1`
    );

    const assignment = assignments[0];

    if (
      !assignment ||
      ["paused", "inactive", "disabled", "rejected"].includes(
        String(assignment.status || "").toLowerCase()
      )
    ) {
      return res.status(403).json({
        success: false,
        error: "Valid assignment not found"
      });
    }

    // Use the payout saved with the click, not an untrusted partner payout.
    const payout = Number(
      click.payout ?? assignment.creator_payout ?? 0
    );

    if (!Number.isFinite(payout) || payout < 0) {
      return res.status(400).json({
        success: false,
        error: "Invalid payout"
      });
    }

    const payload = {
      id: crypto.randomUUID(),
      click_id: clickId,
      offer_id: click.offer_id,
      creator_id: click.creator_id,
      payout,
      status: "pending",
      partner_code: click.partner_code || null,
      offer_code: click.offer_code || null
    };

    const insert = await fetch(
      `${SUPABASE_URL}/rest/v1/conversions`,
      {
        method: "POST",
        headers: {
          ...headers,
          Prefer: "return=representation"
        },
        body: JSON.stringify(payload)
      }
    );

    const result = safeJson(await insert.text());

    if (!insert.ok) {
      return res.status(500).json({
        success: false,
        error: result?.message || "Conversion insert failed"
      });
    }

    return res.status(201).json({
      success: true,
      click_id: clickId,
      conversion: Array.isArray(result) ? result[0] : result
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Postback error",
      details: error.message
    });
  }
};
