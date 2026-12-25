import { useEffect, useMemo, useRef, useState } from "react";
import {
  ACCEPTED_FILE_INPUT,
  classifyMediaFile,
  deleteNotionBlocks,
  fetchPageMedia,
  fetchUploadFolders,
  formatBytes,
  isUsingWorkerUpload,
  moveNotionMedia,
  uploadFilesToNotion,
} from "../utils/notionUpload";
import { toProxiedMediaUrl } from "../utils/mediaProxy";

export default function NotionUploader({ uploadToken }) {
  const [isOpen, setIsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState("upload"); // "upload" | "manage"

  // Shared Notion folder tree
  const [folders, setFolders] = useState([]);
  const [foldersLoading, setFoldersLoading] = useState(false);
  const [foldersError, setFoldersError] = useState("");
  const [folderQuery, setFolderQuery] = useState("");

  // Upload tab state
  const [selectedFolderId, setSelectedFolderId] = useState("");
  const [selectedFiles, setSelectedFiles] = useState([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [progress, setProgress] = useState(null);
  const [notice, setNotice] = useState(null); // { type: "ok" | "err", text: string }

  // Manage tab state
  const [sourceFolderId, setSourceFolderId] = useState("");
  const [destFolderId, setDestFolderId] = useState("");
  const [manageQuery, setManageQuery] = useState("");
  const [pageMedia, setPageMedia] = useState([]);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [mediaError, setMediaError] = useState("");
  const [selectedBlockIds, setSelectedBlockIds] = useState([]);
  const [isManaging, setIsManaging] = useState(false);
  const [manageProgress, setManageProgress] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [manageNotice, setManageNotice] = useState(null);

  const fileInputRef = useRef(null);
  const hasLoadedFoldersRef = useRef(false);

  const loadFolders = async (refresh = false) => {
    if (!uploadToken) return;
    setFoldersLoading(true);
    setFoldersError("");
    try {
      const list = await fetchUploadFolders(uploadToken, { refresh });
      setFolders(list);
      if (list.length > 0) {
        if (!selectedFolderId) setSelectedFolderId(list[0].id);
        if (!sourceFolderId) setSourceFolderId(list[0].id);
      }
      hasLoadedFoldersRef.current = true;
    } catch (err) {
      setFoldersError(err?.message || "Could not load Notion folders.");
    } finally {
      setFoldersLoading(false);
    }
  };

  const loadPageMedia = async (pageId) => {
    if (!uploadToken || !pageId) {
      setPageMedia([]);
      return;
    }
    setMediaLoading(true);
    setMediaError("");
    setSelectedBlockIds([]);
    setConfirmDelete(false);
    try {
      const items = await fetchPageMedia(pageId, uploadToken);
      setPageMedia(items);
    } catch (err) {
      setPageMedia([]);
      setMediaError(err?.message || "Could not load media from this page.");
    } finally {
      setMediaLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen && uploadToken && !hasLoadedFoldersRef.current) {
      loadFolders(false);
    }
  }, [isOpen, uploadToken]);

  // Auto-load source page media whenever Manage tab is opened or sourceFolderId changes
  useEffect(() => {
    if (isOpen && activeTab === "manage" && uploadToken && sourceFolderId) {
      loadPageMedia(sourceFolderId);
    }
  }, [isOpen, activeTab, uploadToken, sourceFolderId]);

  const filteredUploadFolders = useMemo(() => {
    const q = folderQuery.trim().toLowerCase();
    if (!q) return folders;
    return folders.filter((f) => f.pathLabel.toLowerCase().includes(q));
  }, [folders, folderQuery]);

  useEffect(() => {
    if (
      filteredUploadFolders.length > 0 &&
      !filteredUploadFolders.some((f) => f.id === selectedFolderId)
    ) {
      setSelectedFolderId(filteredUploadFolders[0].id);
    }
  }, [filteredUploadFolders, selectedFolderId]);

  const filteredSourceFolders = useMemo(() => {
    const q = manageQuery.trim().toLowerCase();
    if (!q) return folders;
    return folders.filter((f) => f.pathLabel.toLowerCase().includes(q));
  }, [folders, manageQuery]);

  useEffect(() => {
    if (
      filteredSourceFolders.length > 0 &&
      !filteredSourceFolders.some((f) => f.id === sourceFolderId)
    ) {
      setSourceFolderId(filteredSourceFolders[0].id);
    }
  }, [filteredSourceFolders, sourceFolderId]);

  const destinationFolders = useMemo(
    () => folders.filter((f) => f.id !== sourceFolderId),
    [folders, sourceFolderId]
  );

  // Keep destination folder valid and distinct from sourceFolderId
  useEffect(() => {
    if (destinationFolders.length === 0) {
      if (destFolderId) setDestFolderId("");
      return;
    }
    if (!destinationFolders.some((f) => f.id === destFolderId)) {
      setDestFolderId(destinationFolders[0].id);
    }
  }, [destinationFolders, destFolderId]);

  const selectedFolder = useMemo(
    () => folders.find((f) => f.id === selectedFolderId) || null,
    [folders, selectedFolderId]
  );

  const selectedSourceFolder = useMemo(
    () => folders.find((f) => f.id === sourceFolderId) || null,
    [folders, sourceFolderId]
  );

  const selectedDestFolder = useMemo(
    () => folders.find((f) => f.id === destFolderId) || null,
    [folders, destFolderId]
  );

  // ── Upload tab handlers ──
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

  // ── Manage tab handlers ──
  const selectedBlockSet = useMemo(
    () => new Set(selectedBlockIds),
    [selectedBlockIds]
  );

  const toggleBlockSelection = (blockId) => {
    setConfirmDelete(false);
    setSelectedBlockIds((prev) =>
      prev.includes(blockId)
        ? prev.filter((id) => id !== blockId)
        : [...prev, blockId]
    );
  };

  const handleSelectAllMedia = () => {
    setConfirmDelete(false);
    setSelectedBlockIds(pageMedia.map((item) => item.blockId));
  };

  const handleClearMediaSelection = () => {
    setConfirmDelete(false);
    setSelectedBlockIds([]);
  };

  const handleMoveSelected = async () => {
    if (
      isManaging ||
      selectedBlockIds.length === 0 ||
      !sourceFolderId ||
      !destFolderId ||
      sourceFolderId === destFolderId
    ) {
      return;
    }

    const targetItems = pageMedia.filter((item) =>
      selectedBlockSet.has(item.blockId)
    );
    if (targetItems.length === 0) return;

    setIsManaging(true);
    setConfirmDelete(false);
    setManageNotice(null);
    setManageProgress({
      fileIndex: 1,
      totalFiles: targetItems.length,
      fileName: targetItems[0].name,
      filePct: 0,
      overallPct: 0,
      stage: "Starting",
    });

    try {
      const destLabel = selectedDestFolder?.pathLabel || "destination page";
      const result = await moveNotionMedia({
        items: targetItems,
        sourcePageId: sourceFolderId,
        targetPageId: destFolderId,
        uploadToken,
        onProgress: (p) => setManageProgress(p),
      });

      const movedSet = new Set(result.movedIds || []);
      if (movedSet.size > 0) {
        setPageMedia((prev) => prev.filter((item) => !movedSet.has(item.blockId)));
        setSelectedBlockIds((prev) => prev.filter((id) => !movedSet.has(id)));
      }

      if (result.failed.length === 0) {
        setManageNotice({
          type: "ok",
          text: `Moved ${movedSet.size} file${movedSet.size > 1 ? "s" : ""} to "${destLabel}". Reload to view.`,
        });
      } else if (movedSet.size > 0) {
        setManageNotice({
          type: "err",
          text: `Moved ${movedSet.size}/${targetItems.length} file(s). Failed: ${result.failed[0].name} (${result.failed[0].error})`,
        });
      } else {
        setManageNotice({
          type: "err",
          text: `Move failed: ${result.failed[0].error}`,
        });
      }
    } catch (err) {
      setManageNotice({
        type: "err",
        text: err?.message || "Move failed.",
      });
    } finally {
      setIsManaging(false);
      setManageProgress(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (isManaging || selectedBlockIds.length === 0) return;

    setIsManaging(true);
    setConfirmDelete(false);
    setManageNotice(null);
    setManageProgress({
      fileIndex: 1,
      totalFiles: selectedBlockIds.length,
      fileName: `Deleting ${selectedBlockIds.length} item(s)`,
      filePct: 50,
      overallPct: 50,
      stage: "Moving to Trash",
    });

    try {
      const sourceLabel = selectedSourceFolder?.pathLabel || "selected page";
      const result = await deleteNotionBlocks(selectedBlockIds, uploadToken);
      const deletedSet = new Set(result.deletedIds || []);

      if (deletedSet.size > 0) {
        setPageMedia((prev) =>
          prev.filter((item) => !deletedSet.has(item.blockId))
        );
        setSelectedBlockIds((prev) =>
          prev.filter((id) => !deletedSet.has(id))
        );
      }

      if (!result.failed || result.failed.length === 0) {
        setManageNotice({
          type: "ok",
          text: `Deleted ${deletedSet.size} file${deletedSet.size > 1 ? "s" : ""} from "${sourceLabel}" (Notion Trash). Reload to view.`,
        });
      } else if (deletedSet.size > 0) {
        setManageNotice({
          type: "err",
          text: `Deleted ${deletedSet.size}, failed ${result.failed.length}: ${result.failed[0].error}`,
        });
      } else {
        setManageNotice({
          type: "err",
          text: `Delete failed: ${result.failed[0].error}`,
        });
      }
    } catch (err) {
      setManageNotice({
        type: "err",
        text: err?.message || "Delete failed.",
      });
    } finally {
      setIsManaging(false);
      setManageProgress(null);
    }
  };

  const totalSelectedBytes = selectedFiles.reduce(
    (sum, item) => sum + (item.file?.size || 0),
    0
  );
  const workerActive = isUsingWorkerUpload();
  const isBusy = isUploading || isManaging;

  return (
    <section
      aria-label="Direct Notion Media Manager"
      className="notion-uploader-card mb-12 rounded-2xl border border-ink-300/25 bg-cream/50 shadow-sm overflow-hidden"
    >
      {/* Compact Header Bar */}
      <div className="px-5 py-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0 flex-wrap">
          <span className="text-[10px] uppercase font-bold tracking-wider text-mint-700 bg-mint-100/70 px-2.5 py-0.5 rounded-full shrink-0">
            Notion Media
          </span>
          <h2
            className="subpage-card-title font-serif text-lg sm:text-xl font-bold leading-snug m-0"
            style={{ color: "#4e056e" }}
          >
            Direct Media Uploader
          </h2>
          <span className="text-xs text-ink-500 hidden sm:inline">
            · Upload / Move / Delete → Notion S3
          </span>
        </div>

        <button
          type="button"
          onClick={() => setIsOpen((prev) => !prev)}
          className="notion-uploader-btn-ghost px-3.5 py-1.5 rounded-xl text-xs font-semibold border border-ink-300/40 text-mint-700 hover:opacity-80 transition-opacity cursor-pointer shrink-0"
        >
          {isOpen ? "Close" : "Open"}
        </button>
      </div>

      {/* Expandable Body */}
      {isOpen && (
        <div className="px-5 pb-5 pt-3 border-t border-ink-300/20 space-y-4">
          {/* Minimal Dual-Tone Tab Switcher */}
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div
              role="tablist"
              aria-label="Media actions"
              className="notion-uploader-tabs inline-flex items-center gap-1 p-1 rounded-xl border border-ink-300/30 bg-white/40"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "upload"}
                disabled={isBusy}
                onClick={() => {
                  setActiveTab("upload");
                  setConfirmDelete(false);
                }}
                className={`notion-uploader-tab px-3.5 py-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
                  activeTab === "upload"
                    ? "notion-uploader-tab-active bg-[#4e056e] text-white"
                    : "text-ink-600 hover:text-ink-900"
                }`}
              >
                Upload
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "manage"}
                disabled={isBusy}
                onClick={() => {
                  setActiveTab("manage");
                  setConfirmDelete(false);
                }}
                className={`notion-uploader-tab px-3.5 py-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
                  activeTab === "manage"
                    ? "notion-uploader-tab-active bg-[#4e056e] text-white"
                    : "text-ink-600 hover:text-ink-900"
                }`}
              >
                Manage (Move / Delete)
              </button>
            </div>

            <button
              type="button"
              onClick={() => loadFolders(true)}
              disabled={foldersLoading || isBusy}
              className="text-xs font-medium text-mint-600 hover:underline disabled:opacity-40 cursor-pointer"
            >
              {foldersLoading ? "Loading folders..." : "Refresh folders"}
            </button>
          </div>

          {foldersError && (
            <p className="text-xs text-ink-600 m-0">{foldersError}</p>
          )}

          {/* ═══════════════════ TAB 1: UPLOAD ═══════════════════ */}
          {activeTab === "upload" && (
            <div className="space-y-4">
              {/* Destination Folder Selector */}
              <div className="space-y-2">
                <label
                  htmlFor="notion-folder-select"
                  className="block text-xs font-semibold uppercase tracking-wider text-ink-600"
                >
                  Destination Folder (Notion Page / Sub-page)
                </label>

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
                  disabled={
                    foldersLoading ||
                    isUploading ||
                    filteredUploadFolders.length === 0
                  }
                  className="notion-uploader-input w-full px-3.5 py-2.5 rounded-xl border border-ink-300/35 bg-white/75 text-sm text-ink-900 outline-none cursor-pointer"
                >
                  {filteredUploadFolders.length === 0 ? (
                    <option value="">
                      {foldersLoading
                        ? "Loading Notion pages..."
                        : "No matching folders"}
                    </option>
                  ) : (
                    filteredUploadFolders.map((folder) => (
                      <option key={folder.id} value={folder.id}>
                        {folder.pathLabel}
                      </option>
                    ))
                  )}
                </select>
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
                  {workerActive
                    ? "Up to 5 GB / file (Notion Plus)"
                    : "Local / <= 4 MB fallback"}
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
                      {progress.fileIndex}/{progress.totalFiles} ·{" "}
                      {progress.fileName} ({progress.stage})
                    </span>
                    <span className="shrink-0 font-semibold">
                      {progress.overallPct}%
                    </span>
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

          {/* ═══════════════════ TAB 2: MANAGE (MOVE / DELETE) ═══════════════════ */}
          {activeTab === "manage" && (
            <div className="space-y-4">
              {/* Source Folder Selector */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="notion-source-select"
                    className="text-xs font-semibold uppercase tracking-wider text-ink-600"
                  >
                    Source Folder (Notion Page / Sub-page)
                  </label>
                  <button
                    type="button"
                    onClick={() => loadPageMedia(sourceFolderId)}
                    disabled={mediaLoading || isManaging || !sourceFolderId}
                    className="text-xs font-medium text-mint-600 hover:underline disabled:opacity-40 cursor-pointer"
                  >
                    {mediaLoading ? "Loading..." : "Refresh files"}
                  </button>
                </div>

                {folders.length > 8 && (
                  <input
                    type="text"
                    value={manageQuery}
                    onChange={(e) => setManageQuery(e.target.value)}
                    placeholder="Filter source folders..."
                    disabled={isManaging}
                    className="notion-uploader-input w-full px-3.5 py-2 rounded-xl border border-ink-300/35 bg-white/70 text-sm text-ink-900 placeholder:text-ink-400 outline-none"
                  />
                )}

                <select
                  id="notion-source-select"
                  value={sourceFolderId}
                  onChange={(e) => setSourceFolderId(e.target.value)}
                  disabled={
                    foldersLoading ||
                    isManaging ||
                    filteredSourceFolders.length === 0
                  }
                  className="notion-uploader-input w-full px-3.5 py-2.5 rounded-xl border border-ink-300/35 bg-white/75 text-sm text-ink-900 outline-none cursor-pointer"
                >
                  {filteredSourceFolders.length === 0 ? (
                    <option value="">
                      {foldersLoading
                        ? "Loading Notion pages..."
                        : "No matching folders"}
                    </option>
                  ) : (
                    filteredSourceFolders.map((folder) => (
                      <option key={folder.id} value={folder.id}>
                        {folder.pathLabel}
                      </option>
                    ))
                  )}
                </select>
              </div>

              {/* Media Items List */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs text-ink-600">
                  <span className="font-medium">
                    {mediaLoading
                      ? "Loading media files..."
                      : `${pageMedia.length} media file${pageMedia.length === 1 ? "" : "s"} in page${selectedBlockIds.length > 0 ? ` · ${selectedBlockIds.length} selected` : ""}`}
                  </span>
                  {pageMedia.length > 0 && !isManaging && (
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={handleSelectAllMedia}
                        className="text-xs font-medium text-mint-600 hover:underline cursor-pointer"
                      >
                        Select all
                      </button>
                      {selectedBlockIds.length > 0 && (
                        <button
                          type="button"
                          onClick={handleClearMediaSelection}
                          className="text-xs font-medium text-ink-500 hover:underline cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {mediaError ? (
                  <div className="notion-uploader-notice px-3.5 py-2.5 rounded-xl border border-ink-300/35 bg-white/50 text-xs text-ink-700">
                    {mediaError}
                  </div>
                ) : !mediaLoading && pageMedia.length === 0 ? (
                  <div className="notion-uploader-dropzone rounded-xl border border-dashed border-ink-300/45 bg-white/30 px-4 py-5 text-center text-xs text-ink-500">
                    No media blocks found in this page.
                  </div>
                ) : (
                  <ul className="space-y-1.5 max-h-60 overflow-y-auto pr-1">
                    {pageMedia.map((item) => {
                      const checked = selectedBlockSet.has(item.blockId);
                      return (
                        <li
                          key={item.blockId}
                          className="notion-uploader-file-row flex items-center justify-between gap-3 px-3 py-2 rounded-lg border border-ink-300/25 bg-white/45 text-xs"
                        >
                          <label className="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isManaging}
                              onChange={() => toggleBlockSelection(item.blockId)}
                              className="notion-uploader-checkbox w-3.5 h-3.5 rounded accent-[#4e056e] shrink-0 cursor-pointer"
                            />
                            <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-mint-100/80 text-mint-700 shrink-0">
                              {item.tag}
                            </span>
                            <span
                              className="truncate font-medium text-ink-800"
                              title={item.name}
                            >
                              {item.name}
                            </span>
                            {item.hasChildren && (
                              <span className="text-[10px] text-ink-500 shrink-0">
                                (nested)
                              </span>
                            )}
                          </label>

                          <a
                            href={toProxiedMediaUrl(item.url)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-xs font-semibold text-mint-600 hover:underline shrink-0"
                          >
                            View
                          </a>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              {/* Destination Folder + Move / Delete Actions */}
              <div className="space-y-3 pt-1 border-t border-ink-300/20">
                <div className="space-y-1.5">
                  <label
                    htmlFor="notion-dest-select"
                    className="block text-xs font-semibold uppercase tracking-wider text-ink-600"
                  >
                    Move To Destination Folder
                  </label>
                  <select
                    id="notion-dest-select"
                    value={destFolderId}
                    onChange={(e) => setDestFolderId(e.target.value)}
                    disabled={isManaging || destinationFolders.length === 0}
                    className="notion-uploader-input w-full px-3.5 py-2.5 rounded-xl border border-ink-300/35 bg-white/75 text-sm text-ink-900 outline-none cursor-pointer"
                  >
                    {destinationFolders.length === 0 ? (
                      <option value="">No other folders available</option>
                    ) : (
                      destinationFolders.map((folder) => (
                        <option key={folder.id} value={folder.id}>
                          {folder.pathLabel}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                {/* Progress Line */}
                {isManaging && manageProgress && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs text-ink-600">
                      <span className="truncate pr-2">
                        {manageProgress.fileIndex}/{manageProgress.totalFiles} ·{" "}
                        {manageProgress.fileName} ({manageProgress.stage})
                      </span>
                      <span className="shrink-0 font-semibold">
                        {manageProgress.overallPct}%
                      </span>
                    </div>
                    <div className="notion-uploader-track w-full h-1.5 rounded-full bg-ink-300/30 overflow-hidden">
                      <div
                        className="notion-uploader-bar h-full bg-mint-500 transition-all duration-150"
                        style={{ width: `${manageProgress.overallPct}%` }}
                      />
                    </div>
                  </div>
                )}

                {/* Action Buttons */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-xs text-ink-500">
                    {confirmDelete
                      ? "Moves selected block(s) to Notion Trash."
                      : "Copy to target first, then remove from source."}
                  </span>

                  <div className="flex items-center gap-2 flex-wrap">
                    {confirmDelete ? (
                      <>
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(false)}
                          disabled={isManaging}
                          className="notion-uploader-btn-ghost px-3 py-1.5 rounded-xl text-xs font-medium border border-ink-300/40 text-ink-600 hover:opacity-80 cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={handleConfirmDelete}
                          disabled={isManaging || selectedBlockIds.length === 0}
                          className="notion-uploader-btn-danger px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-[#ad103a] text-white hover:opacity-90 disabled:opacity-40 cursor-pointer"
                        >
                          Confirm Delete ({selectedBlockIds.length})
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(true)}
                          disabled={isManaging || selectedBlockIds.length === 0}
                          className="notion-uploader-btn-ghost px-3.5 py-1.5 rounded-xl text-xs font-semibold border border-ink-300/40 text-ink-700 hover:opacity-80 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                        >
                          Delete
                          {selectedBlockIds.length > 0
                            ? ` (${selectedBlockIds.length})`
                            : ""}
                        </button>
                        <button
                          type="button"
                          onClick={handleMoveSelected}
                          disabled={
                            isManaging ||
                            selectedBlockIds.length === 0 ||
                            !destFolderId ||
                            destFolderId === sourceFolderId
                          }
                          className="notion-uploader-btn-primary px-4 py-1.5 rounded-xl text-xs font-semibold bg-[#4e056e] text-white hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                        >
                          {isManaging
                            ? "Working..."
                            : `Move${selectedBlockIds.length > 0 ? ` (${selectedBlockIds.length})` : ""}`}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Minimal Notification */}
              {manageNotice && (
                <div
                  role="status"
                  className="notion-uploader-notice flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border border-ink-300/35 bg-white/60 text-xs"
                >
                  <span className="font-medium text-ink-800">
                    {manageNotice.text}
                  </span>
                  <button
                    type="button"
                    onClick={() => setManageNotice(null)}
                    className="text-xs font-semibold text-mint-700 hover:underline shrink-0 cursor-pointer"
                  >
                    Dismiss
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
