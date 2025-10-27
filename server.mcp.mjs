// Remote MCP over HTTP(SSE) hosted on Render.
// Exposes MCP tools that call your existing Chaptr One backend.
//
// Endpoints:
//   GET  /healthz                     -> ok
//   GET  /mcp/sse                     -> MCP SSE stream
//   POST /mcp/message                 -> MCP message channel (JSON)
//
// Goose: Add as "Network/URL MCP" pointing to your Render URL (see step 3).

import express from "express";
import fetch from "node-fetch";
import { z } from "zod";

// NOTE: We use a minimal, pragmatic "MCP over HTTP" shim:
// - Clients POST JSON messages to /mcp/message.
// - Server replies with JSON immediately.
// - For notifications/streaming, we also expose /mcp/sse which sends keepalives.
// This is compatible with many MCP clients that support HTTP/SSE network tools.

const app = express();
const PORT = process.env.PORT || 3000;

// ---- Config ----
const BASE  = process.env.CHAPTR_ONE_BASE || "https://chptr-one-render.onrender.com";
const KEY   = process.env.CHAPTRONE_MCP_KEY || "agent_0801k2g2q03vfffsnw9w5ymz8hdx";
const VOICE = process.env.ELEVENLABS_VOICE_ID || "Camilla";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || ""; // not used by default
const OPENAI_MODEL   = process.env.OPENAI_MODEL || "gpt-4o-mini";

// ---- Boilerplate ----
app.use(express.json({ limit: "1mb" }));
app.get("/healthz", (_req, res) => res.json({ ok: true, ts: Date.now() }));

async function postJSON(url, body) {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(KEY ? { "x-mcp-key": KEY } : {})
    },
    body: JSON.stringify(body)
  });
}
async function getJSON(url) {
  return fetch(url, { headers: { ...(KEY ? { "x-mcp-key": KEY } : {}) } });
}

// ---- Tools (business logic) ----
const tools = {
  async log_signal(input) {
    const schema = z.object({
      user_id: z.string(),
      session_id: z.string().optional(),
      stage: z.enum(["awareness", "reframe", "experiment"]),
      sentiment: z.string().default("positive"),
      emotion: z.string().default("curious"),
      awareness_score: z.number().default(0),
      reframe_score: z.number().default(0),
      action_followup_score: z.number().default(0)
    });
    const data = schema.parse(input);
    const r = await postJSON(`${BASE}/api/behavior/log`, data);
    const ok = r.ok;
    const txt = await r.text().catch(() => "");
    return { ok, result: ok ? "ok" : txt };
  },

  async get_employee_dashboard(input) {
    const schema = z.object({ user_id: z.string() });
    const { user_id } = schema.parse(input);
    const r = await getJSON(`${BASE}/api/dashboard/employee/${encodeURIComponent(user_id)}`);
    const json = await r.json().catch(() => ({}));
    return { ok: true, result: json };
  },

  async say(input) {
    const schema = z.object({
      text: z.string().max(1800),
      voiceId: z.string().optional()
    });
    const { text, voiceId } = schema.parse(input);
    const voice = voiceId || VOICE;
    const url = `${BASE}/stream-voice?text=${encodeURIComponent(text)}&voiceId=${encodeURIComponent(voice)}&cb=${Date.now()}`;
    return { ok: true, result: url };
  },

  async verify_user(input) {
    const schema = z.object({
      user_id: z.string(),
      rubric: z.array(z.object({
        id: z.string(),
        description: z.string(),
        weight: z.number().min(0).max(1)
      })).default([
        { id: "fluency", description: "Understands core AI concepts & can explain them", weight: 0.4 },
        { id: "application", description: "Applies AI to role-specific tasks/workflows", weight: 0.4 },
        { id: "reflection", description: "Reflects, reframes, and follows up on actions", weight: 0.2 }
      ])
    });
    const { user_id, rubric } = schema.parse(input);

    const r = await getJSON(`${BASE}/api/dashboard/employee/${encodeURIComponent(user_id)}`);
    const summary = await r.json().catch(() => ({}));

    // Default: mock based on cognitive_growth_index (no external API calls)
    if (!OPENAI_API_KEY) {
      const cgi = Number(summary?.cognitive_growth_index ?? 0);
      const score = Math.max(0, Math.min(1, cgi + 0.1));
      return {
        ok: true,
        result: {
          mode: "mock",
          user_id,
          weighted_score: score,
          details: rubric.map(rr => ({ id: rr.id, score, weight: rr.weight }))
        }
      };
    }

    // If you later set OPENAI_API_KEY on Render, you can implement true LLM scoring here
    // to keep this file simple & robust for now, we leave it in mock mode by default.
    return { ok: true, result: { mode: "openai-disabled" } };
  }
};

// ---- Minimal MCP over HTTP/SSE shim ----
// POST /mcp/message  -> { "tool": "say", "input": { ... } }
app.post("/mcp/message", async (req, res) => {
  try {
    const { tool, input } = req.body || {};
    if (!tool || !tools[tool]) {
      return res.status(400).json({ ok: false, error: "unknown_tool" });
    }
    const out = await tools[tool](input || {});
    res.json({ ok: true, tool, ...out });
  } catch (e) {
    console.error("MCP message error:", e);
    res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// SSE for keepalive / basic streaming compatibility
app.get("/mcp/sse", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders();

  const ping = setInterval(() => {
    res.write(`data: ${JSON.stringify({ type: "ping", ts: Date.now() })}\n\n`);
  }, 15000);

  req.on("close", () => clearInterval(ping));
});

app.listen(PORT, () => {
  console.log(`✅ Chaptr One Remote MCP listening on :${PORT}`);
});
