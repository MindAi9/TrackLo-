const crypto = require("crypto");

const URL_BASE = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const SECRET = String(process.env.POSTBACK_SECRET || "").trim();
const enc = encodeURIComponent;

async function db(path, options = {}) {
  const res = await fetch(`${URL_BASE}/rest/v1/${path}`, {
    ...options,
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Prefer: "return=representation" }
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.message || "Database error");
  return data || [];
}

module.exports = async (req, res) => {
  const reply = (code, body) => res.status(code).json(body);
  try {
    if (!["GET", "POST"].includes(req.method)) return reply(405, { success: false, error: "Method not allowed" });
    if (!URL_BASE || !KEY || !SECRET) return reply(500, { success: false, error: "Missing server configuration" });

    const q = { ...(req.query || {}), ...(typeof req.body === "object" && req.body ? req.body : {}) };
    const clickId = String(q.click_id || q.aff_click_id || "").trim();
    if (!clickId) return reply(400, { success: false, error: "Missing click_id" });

    const given = Buffer.from(String(q.secret || q.key || q.token || ""));
    const real = Buffer.from(SECRET);
    if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
      return reply(403, { success: false, error: "Invalid postback secret" });
    }

    const [click] = await db(`clicks?select=*&click_id=eq.${enc(clickId)}&limit=1`);
    if (!click) return reply(404, { success: false, error: "Click not found" });

    const [old] = await db(`conversions?select=id&click_id=eq.${enc(clickId)}&limit=1`);
    if (old) return reply(200, { success: true, duplicate: true, conversion_id: old.id });

    // Payout always comes from our own records, never from the partner URL.
    let payout = Number(click.payout || 0);
    if (!payout) {
      const [offer] = await db(`offers?select=payout&id=eq.${enc(click.offer_id)}&limit=1`);
      payout = Number(offer?.payout || 0);
    }

    const [conversion] = await db("conversions", {
      method: "POST",
      body: JSON.stringify({
        id: crypto.randomUUID(),
        click_id: clickId,
        offer_id: click.offer_id,
        creator_id: click.creator_id,
        partner_code: click.partner_code || null,
        offer_code: click.offer_code || null,
        payout,
        status: "approved"
      })
    });

    const hook = process.env.SLACK_WEBHOOK_URL;
    if (hook) {
      await fetch(hook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `New conversion: offer ${click.offer_code}, partner ${click.partner_code}, ₹${payout}` })
      }).catch((e) => console.error("Slack:", e.message));
    }

    return reply(200, { success: true, click_id: clickId, conversion_id: conversion.id });
  } catch (error) {
    console.error("Postback:", error.message);
    return reply(500, { success: false, error: error.message });
  }
};
