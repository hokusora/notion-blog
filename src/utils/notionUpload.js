// Client-side orchestrator for Notion Official File Upload API.
// Routes through Cloudflare Worker (`VITE_MEDIA_PROXY_URL/upload/*`) when configured
// (supporting single_part <= 19 MiB and multi_part 10 MiB chunks up to 5 GB on Notion Plus),
// or falls back to local `/api/upload` in development.

export const ACCEPTED_FILE_INPUT =
  ".jpg,.jpeg,.png,.webp,.gif,.mp3,.wav,.m4a,.aac,.ogg,.mp4,.mov,.webm,image/*,audio/*,video/*";

const SINGLE_PART_MAX_BYTES = 19 * 1024 * 1024; // 19 MiB (safe margin under Notion's 20 MiB single_part cap)
const MULTI_PART_CHUNK_BYTES = 10 * 1024 * 1024; // 10 MiB (Notion recommended sweet spot: 5-20 MiB)
const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB (Notion Plus plan limit)
const VERCEL_FALLBACK_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB safety limit if CF Worker isn't configured
const MULTI_PART_CONCURRENCY = 2;
const MAX_RETRIES = 3;

const RECENT_UPLOAD_KEY = "hokusol_recent_upload_ts";

const EXT_INFO_MAP = {
  jpg: { blockType: "image", mimeType: "image/jpeg", tag: "IMG" },
  jpeg: { blockType: "image", mimeType: "image/jpeg", tag: "IMG" },
  png: { blockType: "image", mimeType: "image/png", tag: "IMG" },
  webp: { blockType: "image", mimeType: "image/webp", tag: "IMG" },
  gif: { blockType: "image", mimeType: "image/gif", tag: "IMG" },
  mp3: { blockType: "audio", mimeType: "audio/mpeg", tag: "AUD" },
  wav: { blockType: "audio", mimeType: "audio/wav", tag: "AUD" },
  m4a: { blockType: "audio", mimeType: "audio/mp4", tag: "AUD" },
  aac: { blockType: "audio", mimeType: "audio/aac", tag: "AUD" },
  ogg: { blockType: "audio", mimeType: "audio/ogg", tag: "AUD" },
  mp4: { blockType: "video", mimeType: "video/mp4", tag: "VID" },
  mov: { blockType: "video", mimeType: "video/quicktime", tag: "VID" },
  webm: { blockType: "video", mimeType: "video/webm", tag: "VID" },
};

export function getWorkerBaseUrl() {
  const raw =
    typeof import.meta !== "undefined" && import.meta.env
      ? import.meta.env.VITE_MEDIA_PROXY_URL
      : "";
  return typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
}

export function isUsingWorkerUpload() {
  return Boolean(getWorkerBaseUrl());
}

function getActionUrl(action, queryParams = {}) {
  const workerBase = getWorkerBaseUrl();
  const params = new URLSearchParams(queryParams);
  if (workerBase) {
    const qs = params.toString();
    return `${workerBase}/upload/${action}${qs ? `?${qs}` : ""}`;
  }
  params.set("action", action);
  return `/api/upload?${params.toString()}`;
}

export function classifyMediaFile(file) {
  const name = String(file?.name || "").trim();
  const dotIdx = name.lastIndexOf(".");
  const ext = dotIdx >= 0 ? name.slice(dotIdx + 1).toLowerCase() : "";
  const matched = EXT_INFO_MAP[ext];

  if (!matched) {
    return null;
  }

  const baseTitle = dotIdx > 0 ? name.slice(0, dotIdx).trim() : name;
  return {
    blockType: matched.blockType,
    mimeType: file.type || matched.mimeType,
    tag: matched.tag,
    // Populate clean track title caption for audio blocks so AudioPlayerBlock displays real filename
    caption: matched.blockType === "audio" ? baseTitle : "",
  };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

export function markRecentUpload() {
  try {
    sessionStorage.setItem(RECENT_UPLOAD_KEY, String(Date.now()));
  } catch {
    // ignore storage errors
  }
}

export function hasRecentUpload(windowMs = 15 * 60 * 1000) {
  try {
    const ts = Number(sessionStorage.getItem(RECENT_UPLOAD_KEY) || 0);
    return ts > 0 && Date.now() - ts < windowMs;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, options, attempt = 0) {
  try {
    const res = await fetch(url, options);
    if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
      const retryAfterSec = Number(res.headers.get("Retry-After") || 0);
      const delayMs =
        retryAfterSec > 0 ? retryAfterSec * 1000 : 800 * Math.pow(2, attempt);
      await sleep(delayMs);
      return fetchWithRetry(url, options, attempt + 1);
    }
    return res;
  } catch (err) {
    if (attempt < MAX_RETRIES) {
      await sleep(800 * Math.pow(2, attempt));
      return fetchWithRetry(url, options, attempt + 1);
    }
    throw err;
  }
}

async function parseErrorMessage(res, fallback) {
  try {
    const data = await res.json();
    if (data?.error) return data.error;
    if (data?.message) return data.message;
  } catch {
    // ignore non-json error body
  }
  return `${fallback} (HTTP ${res.status})`;
}

export async function fetchUploadFolders(uploadToken, { refresh = false } = {}) {
  const qs = refresh ? "?refresh=true" : "";
  const res = await fetch(`/api/folders${qs}`, {
    method: "GET",
    cache: "no-store",
    headers: {
      "X-Upload-Token": uploadToken || "",
    },
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, "Failed to load folders"));
  }
  const data = await res.json();
  return Array.isArray(data?.folders) ? data.folders : [];
}

async function uploadSingleFile(file, meta, uploadToken, onFileProgress) {
  const isWorker = isUsingWorkerUpload();
  const isLocalHost =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1");

  if (file.size > MAX_FILE_SIZE_BYTES) {
    throw new Error(`"${file.name}" exceeds Notion Plus 5 GB limit.`);
  }
  if (!isWorker && !isLocalHost && file.size > VERCEL_FALLBACK_MAX_BYTES) {
    throw new Error(
      `"${file.name}" is over 4 MB. Configure VITE_MEDIA_PROXY_URL (Cloudflare Worker) for large uploads.`
    );
  }

  const useMultiPart = file.size > SINGLE_PART_MAX_BYTES;
  const totalParts = useMultiPart
    ? Math.ceil(file.size / MULTI_PART_CHUNK_BYTES)
    : 1;

  onFileProgress(2, "Initializing");

  // Step 1: Create Notion file_upload object
  const createBody = {
    mode: useMultiPart ? "multi_part" : "single_part",
    filename: file.name,
    content_type: meta.mimeType,
  };
  if (useMultiPart) {
    createBody.number_of_parts = totalParts;
  }

  const createRes = await fetchWithRetry(getActionUrl("create"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Upload-Token": uploadToken,
    },
    body: JSON.stringify(createBody),
  });

  if (!createRes.ok) {
    throw new Error(
      await parseErrorMessage(createRes, `Init failed for ${file.name}`)
    );
  }

  const created = await createRes.json();
  const uploadId = created.id;
  if (!uploadId) {
    throw new Error(`No upload ID returned for ${file.name}`);
  }

  // Step 2: Send binary payload (single_part or multi_part chunks)
  if (!useMultiPart) {
    onFileProgress(30, "Uploading");
    const form = new FormData();
    form.append("file", file, file.name);

    const sendRes = await fetchWithRetry(
      getActionUrl("send", { id: uploadId }),
      {
        method: "POST",
        headers: {
          "X-Upload-Token": uploadToken,
        },
        body: form,
      }
    );
    if (!sendRes.ok) {
      throw new Error(
        await parseErrorMessage(sendRes, `Upload failed for ${file.name}`)
      );
    }
    onFileProgress(100, "Uploaded");
    return {
      id: uploadId,
      blockType: meta.blockType,
      caption: meta.caption,
    };
  }

  // Multi-part chunked streaming (10 MiB parts, concurrency = 2)
  let completedParts = 0;
  let nextPartNumber = 1;

  const workerLoop = async () => {
    while (nextPartNumber <= totalParts) {
      const partNumber = nextPartNumber;
      nextPartNumber += 1;

      const start = (partNumber - 1) * MULTI_PART_CHUNK_BYTES;
      const end = Math.min(start + MULTI_PART_CHUNK_BYTES, file.size);
      const blobSlice = file.slice(start, end, meta.mimeType);

      const form = new FormData();
      form.append("file", blobSlice, file.name);
      form.append("part_number", String(partNumber));

      const sendRes = await fetchWithRetry(
        getActionUrl("send", { id: uploadId }),
        {
          method: "POST",
          headers: {
            "X-Upload-Token": uploadToken,
          },
          body: form,
        }
      );

      if (!sendRes.ok) {
        throw new Error(
          await parseErrorMessage(
            sendRes,
            `Chunk ${partNumber}/${totalParts} failed for ${file.name}`
          )
        );
      }

      completedParts += 1;
      const pct = Math.min(95, Math.round((completedParts / totalParts) * 90) + 5);
      onFileProgress(pct, `Part ${completedParts}/${totalParts}`);
    }
  };

  const workers = Array.from(
    { length: Math.min(MULTI_PART_CONCURRENCY, totalParts) },
    () => workerLoop()
  );
  await Promise.all(workers);

  // Step 3: Complete multi_part upload
  onFileProgress(97, "Finalizing");
  const completeRes = await fetchWithRetry(getActionUrl("complete"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Upload-Token": uploadToken,
    },
    body: JSON.stringify({ id: uploadId }),
  });

  if (!completeRes.ok) {
    throw new Error(
      await parseErrorMessage(completeRes, `Finalize failed for ${file.name}`)
    );
  }

  onFileProgress(100, "Uploaded");
  return {
    id: uploadId,
    blockType: meta.blockType,
    caption: meta.caption,
  };
}

export async function uploadFilesToNotion({
  files,
  targetPageId,
  uploadToken,
  onProgress,
}) {
  if (!uploadToken) {
    throw new Error("Missing upload session token. Reload and unlock again.");
  }
  if (!targetPageId) {
    throw new Error("Please select a destination folder.");
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("Please select at least one file.");
  }

  const prepared = files.map((file) => {
    const meta = classifyMediaFile(file);
    if (!meta) {
      throw new Error(`Unsupported file type: ${file.name}`);
    }
    return { file, meta };
  });

  const uploadedRecords = [];
  const totalFiles = prepared.length;

  for (let i = 0; i < totalFiles; i += 1) {
    const { file, meta } = prepared[i];
    const record = await uploadSingleFile(
      file,
      meta,
      uploadToken,
      (filePct, stage) => {
        const overallPct = Math.round(((i + filePct / 100) / totalFiles) * 92);
        onProgress?.({
          fileIndex: i + 1,
          totalFiles,
          fileName: file.name,
          filePct,
          overallPct,
          stage,
        });
      }
    );
    uploadedRecords.push(record);
  }

  // Step 4: Attach all uploaded file blocks to target Notion page
  onProgress?.({
    fileIndex: totalFiles,
    totalFiles,
    fileName: "Attaching to Notion page",
    filePct: 100,
    overallPct: 96,
    stage: "Attaching",
  });

  const attachRes = await fetchWithRetry(getActionUrl("attach"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Upload-Token": uploadToken,
    },
    body: JSON.stringify({
      targetPageId,
      files: uploadedRecords,
    }),
  });

  if (!attachRes.ok) {
    throw new Error(
      await parseErrorMessage(attachRes, "Failed to attach files to Notion page")
    );
  }

  markRecentUpload();
  onProgress?.({
    fileIndex: totalFiles,
    totalFiles,
    fileName: "Done",
    filePct: 100,
    overallPct: 100,
    stage: "Done",
  });

  return attachRes.json();
}
