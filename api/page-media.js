// Vercel Serverless + Local Dev endpoint for listing, moving (external/non-worker blocks),
// deleting (moving to Notion Trash), and cache-refreshing Notion page media blocks.
// Protected by stateless HMAC-SHA256 X-Upload-Token (shared with APP_PASSWORD).

import fs from "fs";
import path from "path";
import { verifyUploadToken } from "./_auth.js";
import {
  clearNotionCaches,
  collectAllBlocks,
  getBlockChildren,
  getNotionClient,
  parseNotionId,
} from "./_notion.js";

const NOTION_API_BASE = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEDIA_BLOCK_TYPES = new Set(["image", "audio", "video", "file", "pdf"]);
const TAG_BY_TYPE = {
  image: "IMG",
  audio: "AUD",
  video: "VID",
  file: "FILE",
  pdf: "PDF",
};
const MAX_DELETE_BATCH = 50;
const DELETE_CONCURRENCY = 2;
const MAX_RETRIES = 3;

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function notionFetchWithRetry(url, options, attempt = 0) {
  const res = await fetch(url, options);
  if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
    const retryAfterSec = Number(res.headers.get("Retry-After") || 0);
    const delayMs =
      retryAfterSec > 0 ? retryAfterSec * 1000 : 700 * Math.pow(2, attempt);
    await sleep(delayMs);
    return notionFetchWithRetry(url, options, attempt + 1);
  }
  return res;
}

function extractFilenameFromUrl(rawUrl) {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    const parts = parsed.pathname.split("/").filter(Boolean);
    const last = parts[parts.length - 1] || "";
    return decodeURIComponent(last).trim();
  } catch {
    return "";
  }
}

function normalizeMediaBlock(block) {
  const type = block?.type;
  if (!MEDIA_BLOCK_TYPES.has(type)) return null;

  const data = block[type];
  if (!data || typeof data !== "object") return null;

  const sourceType =
    data.type === "file"
      ? "file"
      : data.type === "external"
        ? "external"
        : null;
  const url = data.file?.url || data.external?.url || "";
  if (!sourceType || !url) return null;

  const caption = Array.isArray(data.caption)
    ? data.caption
        .map((c) => c?.plain_text || c?.text?.content || "")
        .join("")
        .trim()
    : "";

  const explicitName = typeof data.name === "string" ? data.name.trim() : "";
  const urlName = extractFilenameFromUrl(url);
  const name = caption || explicitName || urlName || "Untitled";

  return {
    blockId: block.id,
    type,
    sourceType,
    url,
    caption,
    name,
    tag: TAG_BY_TYPE[type] || "FILE",
    hasChildren: Boolean(block.has_children),
  };
}

function sanitizeAttachBlock(input) {
  const type = String(input?.type || "");
  if (!MEDIA_BLOCK_TYPES.has(type)) return null;

  const sourceType = String(input?.sourceType || "");
  let payload = null;

  if (sourceType === "file_upload") {
    const uploadId = String(input?.fileUploadId || "").trim();
    if (!UUID_REGEX.test(uploadId)) return null;
    payload = {
      type: "file_upload",
      file_upload: { id: uploadId },
    };
  } else if (sourceType === "external") {
    const rawUrl = String(input?.url || "").trim();
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return null;
      }
    } catch {
      return null;
    }
    payload = {
      type: "external",
      external: { url: rawUrl },
    };
  } else {
    return null;
  }

  if (typeof input?.caption === "string" && input.caption.trim()) {
    payload.caption = [
      {
        type: "text",
        text: { content: input.caption.trim().slice(0, 200) },
      },
    ];
  }

  if (type === "file" && typeof input?.name === "string" && input.name.trim()) {
    payload.name = input.name.trim().slice(0, 200);
  }

  return {
    object: "block",
    type,
    [type]: payload,
  };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Upload-Token");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  if (req.method === "OPTIONS") {
    if (typeof res.status === "function") return res.status(200).end();
    res.statusCode = 200;
    return res.end();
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
  if (!process.env.NOTION_API_KEY) {
    process.env.NOTION_API_KEY = apiKey;
  }

  // ── GET: List all media blocks on a specific Notion page ──
  if (req.method === "GET") {
    const pageId = parseNotionId(req.query?.pageId || "");
    if (!pageId || !UUID_REGEX.test(pageId)) {
      return sendJson(res, 400, { error: "Valid pageId UUID is required" });
    }

    const notion = getNotionClient();
    if (!notion) {
      return sendJson(res, 503, { error: "Notion client unavailable" });
    }

    try {
      // Always fetch fresh blocks & fresh 1-hour S3 signed URLs for Manage operations
      clearNotionCaches();
      const blocks = await getBlockChildren(notion, pageId);
      const mediaBlocks = collectAllBlocks(blocks, (b) =>
        MEDIA_BLOCK_TYPES.has(b?.type)
      );
      const items = mediaBlocks.map(normalizeMediaBlock).filter(Boolean);
      return sendJson(res, 200, { pageId, items });
    } catch (err) {
      console.error("API GET /api/page-media error:", err);
      return sendJson(res, 500, {
        error: err?.message || "Failed to list page media",
      });
    }
  }

  if (req.method !== "POST") {
    return sendJson(res, 405, { error: "Method not allowed" });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: "Invalid JSON body" });
  }

  const action = String(body?.action || "").trim();
  const notionHeaders = {
    Authorization: `Bearer ${apiKey}`,
    "Notion-Version": NOTION_VERSION,
  };

  try {
    // ── POST action="delete": Move Notion media blocks to Trash ──
    if (action === "delete") {
      const rawIds = Array.isArray(body?.blockIds) ? body.blockIds : [];
      const uniqueIds = [];
      const seen = new Set();

      for (const raw of rawIds) {
        const cleanId = parseNotionId(raw);
        if (cleanId && UUID_REGEX.test(cleanId) && !seen.has(cleanId)) {
          seen.add(cleanId);
          uniqueIds.push(cleanId);
        }
      }

      if (uniqueIds.length === 0) {
        return sendJson(res, 400, { error: "Valid blockIds array is required" });
      }
      if (uniqueIds.length > MAX_DELETE_BATCH) {
        return sendJson(res, 400, {
          error: `Maximum ${MAX_DELETE_BATCH} blocks can be deleted per request`,
        });
      }

      const deletedIds = [];
      const failed = [];
      let cursor = 0;

      const workerLoop = async () => {
        while (cursor < uniqueIds.length) {
          const idx = cursor;
          cursor += 1;
          const blockId = uniqueIds[idx];

          try {
            const upstream = await notionFetchWithRetry(
              `${NOTION_API_BASE}/blocks/${blockId}`,
              {
                method: "DELETE",
                headers: notionHeaders,
              }
            );

            // Treat 404 as already removed so UI state stays consistent
            if (upstream.ok || upstream.status === 404) {
              deletedIds.push(blockId);
            } else {
              const errData = await upstream.json().catch(() => ({}));
              failed.push({
                blockId,
                error:
                  errData?.message || `Delete failed (HTTP ${upstream.status})`,
              });
            }
          } catch (err) {
            failed.push({
              blockId,
              error: err?.message || "Network error during delete",
            });
          }
        }
      };

      await Promise.all(
        Array.from(
          { length: Math.min(DELETE_CONCURRENCY, uniqueIds.length) },
          () => workerLoop()
        )
      );

      if (deletedIds.length > 0) {
        clearNotionCaches();
      }

      return sendJson(res, 200, {
        ok: failed.length === 0,
        deletedIds,
        failed,
      });
    }

    // ── POST action="attach-blocks": Attach external URLs or file/pdf file_uploads ──
    if (action === "attach-blocks") {
      const targetPageId = parseNotionId(body?.targetPageId || "");
      if (!targetPageId || !UUID_REGEX.test(targetPageId)) {
        return sendJson(res, 400, { error: "Invalid targetPageId" });
      }

      const rawBlocks = Array.isArray(body?.blocks) ? body.blocks : [];
      const sanitized = rawBlocks.map(sanitizeAttachBlock).filter(Boolean);
      if (sanitized.length === 0) {
        return sendJson(res, 400, { error: "No valid blocks to attach" });
      }

      for (let i = 0; i < sanitized.length; i += 50) {
        const batch = sanitized.slice(i, i + 50);
        const upstream = await notionFetchWithRetry(
          `${NOTION_API_BASE}/blocks/${targetPageId}/children`,
          {
            method: "PATCH",
            headers: {
              ...notionHeaders,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ children: batch }),
          }
        );

        if (!upstream.ok) {
          const errData = await upstream.json().catch(() => ({}));
          return sendJson(res, upstream.status, {
            error:
              errData?.message || `Notion attach failed (${upstream.status})`,
          });
        }
      }

      clearNotionCaches();
      return sendJson(res, 200, {
        ok: true,
        attachedCount: sanitized.length,
      });
    }

    // ── POST action="rename": Update display caption/name on existing Notion media block ──
    if (action === "rename") {
      const blockId = parseNotionId(body?.blockId || "");
      const blockType = String(body?.blockType || "").trim();
      const newName = String(body?.newName || "").trim().slice(0, 200);
      const sourceType = String(body?.sourceType || "").trim();
      const rawUrl = String(body?.url || "").trim();

      if (!blockId || !UUID_REGEX.test(blockId)) {
        return sendJson(res, 400, { error: "Valid blockId UUID is required" });
      }
      if (!MEDIA_BLOCK_TYPES.has(blockType)) {
        return sendJson(res, 400, { error: "Unsupported media blockType" });
      }
      if (!newName) {
        return sendJson(res, 400, { error: "New name cannot be empty" });
      }

      const captionArr = [{ type: "text", text: { content: newName } }];
      const blockPayload = { caption: captionArr };

      if (sourceType === "external" && rawUrl) {
        try {
          const parsed = new URL(rawUrl);
          if (parsed.protocol === "https:" || parsed.protocol === "http:") {
            blockPayload.external = { url: rawUrl };
          }
        } catch {
          // ignore malformed external URL
        }
      }

      if (blockType === "file") {
        blockPayload.name = newName;
      }

      let upstream = await notionFetchWithRetry(
        `${NOTION_API_BASE}/blocks/${blockId}`,
        {
          method: "PATCH",
          headers: {
            ...notionHeaders,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ [blockType]: blockPayload }),
        }
      );

      // Fallback for file blocks if Notion rejects `name` without a new file_upload source
      if (!upstream.ok && upstream.status === 400 && blockType === "file" && blockPayload.name) {
        delete blockPayload.name;
        upstream = await notionFetchWithRetry(
          `${NOTION_API_BASE}/blocks/${blockId}`,
          {
            method: "PATCH",
            headers: {
              ...notionHeaders,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ [blockType]: blockPayload }),
          }
        );
      }

      if (!upstream.ok) {
        const errData = await upstream.json().catch(() => ({}));
        return sendJson(res, upstream.status, {
          error: errData?.message || `Rename failed (HTTP ${upstream.status})`,
        });
      }

      clearNotionCaches();
      return sendJson(res, 200, { ok: true, blockId, newName });
    }

    // ── POST action="refresh-cache": Clear in-memory server cache after Worker attach ──
    if (action === "refresh-cache") {
      clearNotionCaches();
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: "Unknown page-media action" });
  } catch (err) {
    console.error("API POST /api/page-media error:", err);
    return sendJson(res, 500, { error: err?.message || "Operation failed" });
  }
}
