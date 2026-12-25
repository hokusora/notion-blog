// Local dev & small-file fallback proxy for Notion Official File Upload API.
// In production, large files (> 4 MB, up to 5 GB) route through Cloudflare Worker
// (`VITE_MEDIA_PROXY_URL/upload/*`) to bypass Vercel's 4.5 MB serverless payload cap.

import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { verifyUploadToken } from "./_auth.js";
import { clearNotionCaches } from "./_notion.js";

export const config = {
  api: {
    bodyParser: false,
  },
};

const NOTION_API_BASE = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_BLOCK_TYPES = new Set(["image", "audio", "video"]);

function sendJson(res, statusCode, data) {
  if (typeof res.status === "function" && typeof res.json === "function") {
    return res.status(statusCode).json(data);
  }
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  return res.end(JSON.stringify(data));
}

function getNotionApiKey() {
  if (process.env.NOTION_API_KEY) {
    return process.env.NOTION_API_KEY.trim();
  }
  try {
    const envPath = path.resolve(process.cwd(), ".env");
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, "utf-8");
      const match = content.match(/^NOTION_API_KEY=(.*)$/m);
      if (match && match[1]) return match[1].trim();
    }
  } catch {
    // ignore
  }
  return "";
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf-8");
  return raw ? JSON.parse(raw) : {};
}

function buildNotionBlock(file) {
  const blockType = ALLOWED_BLOCK_TYPES.has(file.blockType)
    ? file.blockType
    : null;
  if (!blockType || !UUID_REGEX.test(String(file.id || ""))) {
    return null;
  }
  const payload = {
    type: "file_upload",
    file_upload: { id: file.id },
  };
  if (typeof file.caption === "string" && file.caption.trim()) {
    payload.caption = [
      {
        type: "text",
        text: { content: file.caption.trim().slice(0, 200) },
      },
    ];
  }
  return {
    object: "block",
    type: blockType,
    [blockType]: payload,
  };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Upload-Token");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    if (typeof res.status === "function") return res.status(200).end();
    res.statusCode = 200;
    return res.end();
  }

  if (req.method !== "POST") {
    return sendJson(res, 405, { error: "Method not allowed" });
  }

  const token =
    req.headers?.["x-upload-token"] ||
    req.headers?.["X-Upload-Token"] ||
    "";
  if (!verifyUploadToken(token)) {
    return sendJson(res, 401, { error: "Unauthorized upload session" });
  }

  const apiKey = getNotionApiKey();
  if (!apiKey) {
    return sendJson(res, 503, { error: "NOTION_API_KEY is not configured" });
  }

  const action = String(req.query?.action || req.params?.action || "").trim();
  const notionHeaders = {
    Authorization: `Bearer ${apiKey}`,
    "Notion-Version": NOTION_VERSION,
  };

  try {
    if (action === "create") {
      const body = await readJsonBody(req);
      const mode = body.mode === "multi_part" ? "multi_part" : "single_part";
      const filename = String(body.filename || "").trim().slice(0, 240);
      const contentType = String(body.content_type || "").trim();
      if (!filename || !contentType) {
        return sendJson(res, 400, {
          error: "filename and content_type are required",
        });
      }

      const payload = { mode, filename, content_type: contentType };
      if (mode === "multi_part") {
        const parts = Number(body.number_of_parts);
        if (!Number.isInteger(parts) || parts < 1 || parts > 10000) {
          return sendJson(res, 400, { error: "Invalid number_of_parts" });
        }
        payload.number_of_parts = parts;
      }

      const upstream = await fetch(`${NOTION_API_BASE}/file_uploads`, {
        method: "POST",
        headers: { ...notionHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await upstream.json().catch(() => ({}));
      if (!upstream.ok) {
        return sendJson(res, upstream.status, {
          error: data.message || `Notion create failed (${upstream.status})`,
        });
      }
      return sendJson(res, 200, {
        id: data.id,
        status: data.status,
        expiry_time: data.expiry_time,
      });
    }

    if (action === "send") {
      const uploadId = String(req.query?.id || "");
      if (!UUID_REGEX.test(uploadId)) {
        return sendJson(res, 400, { error: "Invalid upload id" });
      }
      const contentType = req.headers?.["content-type"] || "";
      if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
        return sendJson(res, 400, {
          error: "Content-Type must be multipart/form-data",
        });
      }

      const bodyStream = Readable.toWeb(req);
      const upstream = await fetch(
        `${NOTION_API_BASE}/file_uploads/${uploadId}/send`,
        {
          method: "POST",
          headers: { ...notionHeaders, "Content-Type": contentType },
          body: bodyStream,
          duplex: "half",
        }
      );
      const data = await upstream.json().catch(() => ({}));
      if (!upstream.ok) {
        return sendJson(res, upstream.status, {
          error: data.message || `Notion send failed (${upstream.status})`,
        });
      }
      return sendJson(res, 200, { id: data.id, status: data.status });
    }

    if (action === "complete") {
      const body = await readJsonBody(req);
      const uploadId = String(body.id || "");
      if (!UUID_REGEX.test(uploadId)) {
        return sendJson(res, 400, { error: "Invalid upload id" });
      }
      const upstream = await fetch(
        `${NOTION_API_BASE}/file_uploads/${uploadId}/complete`,
        {
          method: "POST",
          headers: { ...notionHeaders, "Content-Type": "application/json" },
        }
      );
      const data = await upstream.json().catch(() => ({}));
      if (!upstream.ok) {
        return sendJson(res, upstream.status, {
          error: data.message || `Notion complete failed (${upstream.status})`,
        });
      }
      return sendJson(res, 200, { id: data.id, status: data.status });
    }

    if (action === "attach") {
      const body = await readJsonBody(req);
      const targetPageId = String(body.targetPageId || "");
      if (!UUID_REGEX.test(targetPageId)) {
        return sendJson(res, 400, { error: "Invalid targetPageId" });
      }
      const files = Array.isArray(body.files) ? body.files : [];
      const blocks = files.map(buildNotionBlock).filter(Boolean);
      if (blocks.length === 0) {
        return sendJson(res, 400, { error: "No valid files to attach" });
      }

      for (let i = 0; i < blocks.length; i += 50) {
        const batch = blocks.slice(i, i + 50);
        const upstream = await fetch(
          `${NOTION_API_BASE}/blocks/${targetPageId}/children`,
          {
            method: "PATCH",
            headers: { ...notionHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ children: batch }),
          }
        );
        if (!upstream.ok) {
          const errData = await upstream.json().catch(() => ({}));
          return sendJson(res, upstream.status, {
            error:
              errData.message || `Notion attach failed (${upstream.status})`,
          });
        }
      }

      clearNotionCaches();
      return sendJson(res, 200, { ok: true, attachedCount: blocks.length });
    }

    return sendJson(res, 404, { error: "Unknown upload action" });
  } catch (err) {
    console.error("API /api/upload error:", err);
    return sendJson(res, 500, { error: err?.message || "Upload failed" });
  }
}
