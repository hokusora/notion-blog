import { useEffect, useMemo, useRef, useState } from "react";
import {
  ACCEPTED_FILE_INPUT,
  classifyMediaFile,
  fetchUploadFolders,
  formatBytes,
  isUsingWorkerUpload,
  uploadFilesToNotion,
} from "../utils/notionUpload";

export default function NotionUploader({ uploadToken }) {
  const [isOpen, setIsOpen] = useState(false);
  const [folders, setFolders] = useState([]);
  const [foldersLoading, setFoldersLoading] = useState(false);
  const [foldersError, setFoldersError] = useState("");
  const [folderQuery, setFolderQuery] = useState("");
  const [selectedFolderId, setSelectedFolderId] = useState("");

  const [selectedFiles, setSelectedFiles] = useState([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [progress, setProgress] = useState(null);
  const [notice, setNotice] = useState(null); // { type: "ok" | "err", text: string }

  const fileInputRef = useRef(null);
  const hasLoadedFoldersRef = useRef(false);

  const loadFolders = async (refresh = false) => {
    if (!uploadToken) return;
    setFoldersLoading(true);
    setFoldersError("");
    try {
      const list = await fetchUploadFolders(uploadToken, { refresh });
      setFolders(list);
      if (list.length > 0 && !selectedFolderId) {
        setSelectedFolderId(list[0].id);
      }
      hasLoadedFoldersRef.current = true;
    } catch (err) {
      setFoldersError(err?.message || "Could not load Notion folders.");
    } finally {
      setFoldersLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen && uploadToken && !hasLoadedFoldersRef.current) {
      loadFolders(false);
    }
  }, [isOpen, uploadToken]);

  const filteredFolders = useMemo(() => {
    const q = folderQuery.trim().toLowerCase();
    if (!q) return folders;
    return folders.filter((f) => f.pathLabel.toLowerCase().includes(q));
  }, [folders, folderQuery]);

  // Keep selectedFolderId synced when filter narrows the dropdown options
  useEffect(() => {
    if (
      filteredFolders.length > 0 &&
      !filteredFolders.some((f) => f.id === selectedFolderId)
    ) {
      setSelectedFolderId(filteredFolders[0].id);
    }
  }, [filteredFolders, selectedFolderId]);

  const selectedFolder = useMemo(
    () => folders.find((f) => f.id === selectedFolderId) || null,
    [folders, selectedFolderId]
  );

  const addIncomingFiles = (fileList) => {
    const incoming = Array.from(fileList || []);
    if (incoming.length === 0) return;

    const accepted = [];
    const rejected = [];

    for (const f of incoming) {
      const meta = classifyMediaFile(f);
      if (meta) {
        accepted.push({
          key: `${f.name}-${f.size}-${f.lastModified}`,
          file: f,
          meta,
        });
      } else {
        rejected.push(f.name);
      }
    }

    if (accepted.length > 0) {
      setSelectedFiles((prev) => {
        const existingKeys = new Set(prev.map((item) => item.key));
        const uniqueNew = accepted.filter((item) => !existingKeys.has(item.key));
        return [...prev, ...uniqueNew];
      });
    }

    if (rejected.length > 0) {
      setNotice({
        type: "err",
        text: `Skipped unsupported file(s): ${rejected.join(", ")}`,
      });
    } else {
      setNotice(null);
    }
  };

  const handleFileChange = (e) => {
    addIncomingFiles(e.target.files);
    e.target.value = "";
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    if (isUploading) return;
    addIncomingFiles(e.dataTransfer?.files);
  };

  const removeFile = (key) => {
    setSelectedFiles((prev) => prev.filter((item) => item.key !== key));
  };

  const handleUpload = async () => {
    if (isUploading || selectedFiles.length === 0 || !selectedFolderId) return;
    setIsUploading(true);
    setNotice(null);
    setProgress({
      fileIndex: 1,
      totalFiles: selectedFiles.length,
      fileName: selectedFiles[0].file.name,
      filePct: 0,
      overallPct: 0,
      stage: "Starting",
    });

    try {
      const fileCount = selectedFiles.length;
      const destLabel = selectedFolder?.pathLabel || "selected page";

      await uploadFilesToNotion({
        files: selectedFiles.map((item) => item.file),
        targetPageId: selectedFolderId,
        uploadToken,
        onProgress: (p) => setProgress(p),
      });

      setSelectedFiles([]);
      setNotice({
        type: "ok",
        text: `Uploaded ${fileCount} file${fileCount > 1 ? "s" : ""} to "${destLabel}". Reload to view.`,
      });
    } catch (err) {
      setNotice({
        type: "err",
        text: err?.message || "Upload failed.",
      });
    } finally {
      setIsUploading(false);
      setProgress(null);
    }
  };

  const totalSelectedBytes = selectedFiles.reduce(
    (sum, item) => sum + (item.file?.size || 0),
    0
  );
  const workerActive = isUsingWorkerUpload();

  return (
    <section
      aria-label="Direct Notion Media Uploader"
      className="notion-uploader-card mb-12 rounded-2xl border border-ink-300/25 bg-cream/50 shadow-sm overflow-hidden"
    >
      {/* Compact Header Bar */}
      <div className="px-5 py-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0 flex-wrap">
          <span className="text-[10px] uppercase font-bold tracking-wider text-mint-700 bg-mint-100/70 px-2.5 py-0.5 rounded-full shrink-0">
            Notion Upload
          </span>
          <h2
            className="subpage-card-title font-serif text-lg sm:text-xl font-bold leading-snug m-0"
            style={{ color: "#4e056e" }}
          >
            Direct Media Uploader
          </h2>
          <span className="text-xs text-ink-500 hidden sm:inline">
            · JPG / MP3 / MP4 → Notion S3
          </span>
        </div>

        <button
          type="button"
          onClick={() => setIsOpen((prev) => !prev)}
          className="notion-uploader-btn-ghost px-3.5 py-1.5 rounded-xl text-xs font-semibold border border-ink-300/40 text-mint-700 hover:opacity-80 transition-opacity cursor-pointer shrink-0"
        >
          {isOpen ? "Close" : "Upload"}
        </button>
      </div>

      {/* Expandable Upload Body */}
      {isOpen && (
        <div className="px-5 pb-5 pt-2 border-t border-ink-300/20 space-y-4">
          {/* Folder (Notion Page / Sub-page) Selector */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="notion-folder-select"
                className="text-xs font-semibold uppercase tracking-wider text-ink-600"
              >
                Destination Folder (Notion Page / Sub-page)
              </label>
              <button
                type="button"
                onClick={() => loadFolders(true)}
                disabled={foldersLoading || isUploading}
                className="text-xs font-medium text-mint-600 hover:underline disabled:opacity-40 cursor-pointer"
              >
                {foldersLoading ? "Loading..." : "Refresh list"}
              </button>
            </div>

            {folders.length > 8 && (
              <input
                type="text"
                value={folderQuery}
                onChange={(e) => setFolderQuery(e.target.value)}
                placeholder="Filter folders..."
                disabled={isUploading}
                className="notion-uploader-input w-full px-3.5 py-2 rounded-xl border border-ink-300/35 bg-white/70 text-sm text-ink-900 placeholder:text-ink-400 outline-none"
              />
            )}

            <select
              id="notion-folder-select"
              value={selectedFolderId}
              onChange={(e) => setSelectedFolderId(e.target.value)}
              disabled={foldersLoading || isUploading || filteredFolders.length === 0}
              className="notion-uploader-input w-full px-3.5 py-2.5 rounded-xl border border-ink-300/35 bg-white/75 text-sm text-ink-900 outline-none cursor-pointer"
            >
              {filteredFolders.length === 0 ? (
                <option value="">
                  {foldersLoading
                    ? "Loading Notion pages..."
                    : "No matching folders"}
                </option>
              ) : (
                filteredFolders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folder.pathLabel}
                  </option>
                ))
              )}
            </select>

            {foldersError && (
              <p className="text-xs text-ink-600">{foldersError}</p>
            )}
          </div>

          {/* Dropzone */}
          <div
            role="button"
            tabIndex={0}
            onClick={() => !isUploading && fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if ((e.key === "Enter" || e.key === " ") && !isUploading) {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (!isUploading) setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`notion-uploader-dropzone rounded-xl border border-dashed px-4 py-6 text-center transition-colors ${
              isDragging
                ? "border-mint-500 bg-mint-50/40"
                : "border-ink-300/50 bg-white/35"
            } ${isUploading ? "opacity-60 cursor-not-allowed" : "cursor-pointer"}`}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ACCEPTED_FILE_INPUT}
              onChange={handleFileChange}
              disabled={isUploading}
              className="hidden"
            />
            <p className="text-sm font-semibold text-ink-800 m-0">
              Click or drop files here
            </p>
            <p className="text-xs text-ink-500 mt-1 mb-0">
              JPG, PNG, WEBP, MP3, WAV, M4A, MP4, MOV, WEBM ·{" "}
              {workerActive ? "Up to 5 GB / file (Notion Plus)" : "Local / <= 4 MB fallback"}
            </p>
          </div>

          {/* Selected File List */}
          {selectedFiles.length > 0 && (
            <ul className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
              {selectedFiles.map((item) => (
                <li
                  key={item.key}
                  className="notion-uploader-file-row flex items-center justify-between gap-3 px-3 py-2 rounded-lg border border-ink-300/25 bg-white/45 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-mint-100/80 text-mint-700 shrink-0">
                      {item.meta.tag}
                    </span>
                    <span className="truncate font-medium text-ink-800">
                      {item.file.name}
                    </span>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <span className="text-ink-500">
                      {formatBytes(item.file.size)}
                    </span>
                    {!isUploading && (
                      <button
                        type="button"
                        onClick={() => removeFile(item.key)}
                        aria-label={`Remove ${item.file.name}`}
                        className="text-ink-500 hover:text-ink-900 font-bold px-1 cursor-pointer"
                      >
                        ×
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {/* Minimal Progress Line */}
          {isUploading && progress && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-ink-600">
                <span className="truncate pr-2">
                  {progress.fileIndex}/{progress.totalFiles} · {progress.fileName} ({progress.stage})
                </span>
                <span className="shrink-0 font-semibold">{progress.overallPct}%</span>
              </div>
              <div className="notion-uploader-track w-full h-1.5 rounded-full bg-ink-300/30 overflow-hidden">
                <div
                  className="notion-uploader-bar h-full bg-mint-500 transition-all duration-150"
                  style={{ width: `${progress.overallPct}%` }}
                />
              </div>
            </div>
          )}

          {/* Action Row */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <span className="text-xs text-ink-500">
              {selectedFiles.length > 0
                ? `${selectedFiles.length} file${selectedFiles.length > 1 ? "s" : ""} · ${formatBytes(totalSelectedBytes)}`
                : workerActive
                  ? "Route: Cloudflare Worker → Notion S3"
                  : "Route: /api/upload → Notion S3"}
            </span>

            <div className="flex items-center gap-2">
              {selectedFiles.length > 0 && !isUploading && (
                <button
                  type="button"
                  onClick={() => setSelectedFiles([])}
                  className="notion-uploader-btn-ghost px-3 py-1.5 rounded-xl text-xs font-medium border border-ink-300/40 text-ink-600 hover:opacity-80 cursor-pointer"
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                onClick={handleUpload}
                disabled={
                  isUploading ||
                  selectedFiles.length === 0 ||
                  !selectedFolderId ||
                  !uploadToken
                }
                className="notion-uploader-btn-primary px-4 py-1.5 rounded-xl text-xs font-semibold bg-[#4e056e] text-white hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                {isUploading ? "Uploading..." : "Upload to Notion"}
              </button>
            </div>
          </div>

          {/* Basic Minimal Notification */}
          {notice && (
            <div
              role="status"
              className="notion-uploader-notice flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border border-ink-300/35 bg-white/60 text-xs"
            >
              <span className="font-medium text-ink-800">{notice.text}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                className="text-xs font-semibold text-mint-700 hover:underline shrink-0 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
