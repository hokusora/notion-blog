import { getNotionUploadFolders } from "./_notion.js";
import { verifyUploadToken } from "./_auth.js";

function sendJson(res, statusCode, data) {
  if (typeof res.status === "function" && typeof res.json === "function") {
    return res.status(statusCode).json(data);
  }
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  return res.end(JSON.stringify(data));
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Upload-Token");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");

  if (req.method === "OPTIONS") {
    if (typeof res.status === "function") return res.status(200).end();
    res.statusCode = 200;
    return res.end();
  }

  if (req.method !== "GET") {
    return sendJson(res, 405, { error: "Method not allowed" });
  }

  const token =
    req.headers?.["x-upload-token"] ||
    req.headers?.["X-Upload-Token"] ||
    "";

  if (!verifyUploadToken(token)) {
    return sendJson(res, 401, { error: "Unauthorized upload session" });
  }

  try {
    const refresh = req.query?.refresh === "true" || req.query?.refresh === "1";
    const folders = await getNotionUploadFolders({ refresh });
    return sendJson(res, 200, { folders });
  } catch (error) {
    console.error("API /api/folders error:", error);
    return sendJson(res, 500, { error: "Failed to fetch Notion folders" });
  }
}
