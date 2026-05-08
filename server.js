require("dotenv").config();
const express = require("express");
const cors = require("cors");
const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || "change-me-secret-key";

// ─── Base de données SQLite ──────────────────────────────────────────────────
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "tracker.db");
const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS emails (
    id TEXT PRIMARY KEY,
    recipient TEXT,
    subject TEXT,
    attachments TEXT,
    created_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS opens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email_id TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT,
    source TEXT DEFAULT 'pixel'
  );

  CREATE TABLE IF NOT EXISTS attachment_opens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email_id TEXT NOT NULL,
    attachment_name TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
`);

// ─── Pixel GIF 1x1 transparent ───────────────────────────────────────────────
const PIXEL_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64"
);

// ─── Middlewares ──────────────────────────────────────────────────────────────
app.use(cors({ origin: "*" }));
app.use(express.json());

// Auth middleware pour les routes privées
function requireApiKey(req, res, next) {
  const key = req.headers["x-api-key"] || req.query.apiKey;
  if (key !== API_KEY) return res.status(401).json({ error: "Unauthorized" });
  next();
}

function getClientIP(req) {
  return (
    req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
    req.socket?.remoteAddress ||
    "unknown"
  );
}

// ─── ROUTES PUBLIQUES (appelées par le pixel dans les mails) ─────────────────

// Pixel de tracking d'ouverture de mail
// GET /track/open/:emailId.gif
app.get("/track/open/:emailId", (req, res) => {
  const emailId = req.params.emailId.replace(/\.gif$/, "");

  // Répondre IMMÉDIATEMENT avec le pixel (ne pas bloquer le client)
  res.set({
    "Content-Type": "image/gif",
    "Content-Length": PIXEL_GIF.length,
    "Cache-Control": "no-store, no-cache, must-revalidate, private",
    Pragma: "no-cache",
    Expires: "0"
  });
  res.end(PIXEL_GIF);

  // Enregistrer l'événement en arrière-plan
  try {
    const ip = getClientIP(req);
    const ua = req.headers["user-agent"] || "";

    // Ignorer les bots et pré-visualiseurs
    const botPatterns = /bot|crawler|spider|preview|prefetch|proxy|scan|check|monitor|feed|rss|validator/i;
    if (botPatterns.test(ua)) return;

    // Vérifier que l'email existe
    const email = db.prepare("SELECT id FROM emails WHERE id = ?").get(emailId);
    if (!email) return;

    db.prepare(
      "INSERT INTO opens (email_id, opened_at, ip, user_agent, source) VALUES (?, ?, ?, ?, ?)"
    ).run(emailId, Date.now(), ip, ua, "pixel");

    console.log(`[OPEN] ${emailId} — IP: ${ip}`);
  } catch (err) {
    console.error("[OPEN ERROR]", err.message);
  }
});

// Tracking d'ouverture de pièce jointe (lien proxy)
// GET /track/attachment/:emailId/:attachmentName
app.get("/track/attachment/:emailId/:attachmentName", (req, res) => {
  const { emailId, attachmentName } = req.params;
  const redirectUrl = req.query.redirect;

  try {
    const ip = getClientIP(req);
    const ua = req.headers["user-agent"] || "";
    const name = decodeURIComponent(attachmentName);

    const email = db.prepare("SELECT id FROM emails WHERE id = ?").get(emailId);
    if (email) {
      db.prepare(
        "INSERT INTO attachment_opens (email_id, attachment_name, opened_at, ip, user_agent) VALUES (?, ?, ?, ?, ?)"
      ).run(emailId, name, Date.now(), ip, ua);
      console.log(`[ATT OPEN] ${emailId} — "${name}" — IP: ${ip}`);
    }
  } catch (err) {
    console.error("[ATT OPEN ERROR]", err.message);
  }

  if (redirectUrl) {
    return res.redirect(302, redirectUrl);
  }
  res.status(200).send("OK");
});

// ─── ROUTES PRIVÉES (appelées par l'extension Chrome) ────────────────────────

// Enregistrer un email tracké
// POST /api/emails
app.post("/api/emails", requireApiKey, (req, res) => {
  try {
    const { trackingId, recipient, subject, attachments, sentAt } = req.body;
    if (!trackingId) return res.status(400).json({ error: "trackingId requis" });

    db.prepare(`
      INSERT OR REPLACE INTO emails (id, recipient, subject, attachments, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      trackingId,
      recipient || "",
      subject || "",
      JSON.stringify(attachments || []),
      sentAt || Date.now()
    );

    res.json({ ok: true, id: trackingId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Récupérer tous les emails trackés avec leurs stats
// GET /api/emails
app.get("/api/emails", requireApiKey, (req, res) => {
  try {
    const emails = db.prepare("SELECT * FROM emails ORDER BY created_at DESC").all();

    const result = emails.map((email) => {
      const opens = db
        .prepare("SELECT * FROM opens WHERE email_id = ? ORDER BY opened_at ASC")
        .all(email.id);

      const attOpensRaw = db
        .prepare("SELECT * FROM attachment_opens WHERE email_id = ? ORDER BY opened_at ASC")
        .all(email.id);

      // Grouper les ouvertures de PJ par nom
      const attachmentOpens = {};
      attOpensRaw.forEach((row) => {
        if (!attachmentOpens[row.attachment_name]) {
          attachmentOpens[row.attachment_name] = [];
        }
        attachmentOpens[row.attachment_name].push({
          timestamp: row.opened_at,
          ip: row.ip
        });
      });

      return {
        trackingId: email.id,
        recipient: email.recipient,
        subject: email.subject,
        attachments: JSON.parse(email.attachments || "[]"),
        createdAt: email.created_at,
        openCount: opens.length,
        lastOpened: opens.length > 0 ? opens[opens.length - 1].opened_at : null,
        opens: opens.map((o) => ({ timestamp: o.opened_at, ip: o.ip, source: o.source })),
        attachmentOpens
      };
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Stats d'un email spécifique
// GET /api/emails/:emailId
app.get("/api/emails/:emailId", requireApiKey, (req, res) => {
  try {
    const email = db.prepare("SELECT * FROM emails WHERE id = ?").get(req.params.emailId);
    if (!email) return res.status(404).json({ error: "Email non trouvé" });

    const opens = db
      .prepare("SELECT * FROM opens WHERE email_id = ? ORDER BY opened_at ASC")
      .all(email.id);

    const attOpensRaw = db
      .prepare("SELECT * FROM attachment_opens WHERE email_id = ? ORDER BY opened_at ASC")
      .all(email.id);

    const attachmentOpens = {};
    attOpensRaw.forEach((row) => {
      if (!attachmentOpens[row.attachment_name]) attachmentOpens[row.attachment_name] = [];
      attachmentOpens[row.attachment_name].push({ timestamp: row.opened_at });
    });

    res.json({
      trackingId: email.id,
      recipient: email.recipient,
      subject: email.subject,
      attachments: JSON.parse(email.attachments || "[]"),
      createdAt: email.created_at,
      openCount: opens.length,
      lastOpened: opens.length > 0 ? opens[opens.length - 1].opened_at : null,
      opens: opens.map((o) => ({ timestamp: o.opened_at, ip: o.ip })),
      attachmentOpens
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Supprimer un email tracké
// DELETE /api/emails/:emailId
app.delete("/api/emails/:emailId", requireApiKey, (req, res) => {
  try {
    db.prepare("DELETE FROM opens WHERE email_id = ?").run(req.params.emailId);
    db.prepare("DELETE FROM attachment_opens WHERE email_id = ?").run(req.params.emailId);
    db.prepare("DELETE FROM emails WHERE id = ?").run(req.params.emailId);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Supprimer tout
// DELETE /api/emails
app.delete("/api/emails", requireApiKey, (req, res) => {
  try {
    db.prepare("DELETE FROM opens").run();
    db.prepare("DELETE FROM attachment_opens").run();
    db.prepare("DELETE FROM emails").run();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Health check
app.get("/health", (req, res) => {
  res.json({ status: "ok", uptime: process.uptime() });
});

// ─── Démarrage ────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🚀 MailTracker Server démarré sur le port ${PORT}`);
  console.log(`📡 Pixel URL: http://localhost:${PORT}/track/open/{emailId}.gif`);
  console.log(`🔑 API Key: ${API_KEY}`);
  console.log(`💾 Base de données: ${DB_PATH}\n`);
});
