import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { MAX_TAKEOUT_IMPORT_FILE_BYTES, uploadTakeoutMedia, type TakeoutUploadProgress } from "../api.ts";
import { planTakeoutImport, type TakeoutPlan } from "./takeoutMetadata.ts";

interface Props {
  userId: number;
  folderId: number | null;
  folderLabel: string;
  maxFileSize: number;
  onClose: () => void;
}

type ReportRow = {
  index: number;
  name: string;
  size: number;
  captureStatus: TakeoutPlan<File>["media"][number]["captureStatus"];
  capturedAt: number | null;
  sourceModifiedAt: number | null;
  status: "not_started" | "skipped" | "unconfirmed" | "saved";
  reason?: string;
  uploadId?: string;
  fileId?: number;
};

const buttonClass = "rounded-xl border border-[var(--color-border-subtle)] px-3 py-2 text-sm disabled:opacity-50 cursor-pointer";

/** This explicit importer does not alter the normal upload or resume queue. */
export function TakeoutImportDialog({ userId, folderId, folderLabel, maxFileSize, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState<"select" | "preparing" | "review" | "uploading" | "finished">("select");
  const [plan, setPlan] = useState<TakeoutPlan<File> | null>(null);
  const [report, setReport] = useState<ReportRow[]>([]);
  const [progress, setProgress] = useState<{ index: number; info: TakeoutUploadProgress } | null>(null);
  const [message, setMessage] = useState("");
  const maximum = Math.min(maxFileSize, MAX_TAKEOUT_IMPORT_FILE_BYTES);
  const busy = phase === "preparing" || phase === "uploading";
  const eligible = report.filter(row => row.status !== "skipped").length;
  const matches = report.filter(row => row.captureStatus === "matched").length;
  const saved = report.filter(row => row.status === "saved").length;
  const skipped = report.filter(row => row.status === "skipped").length;
  const unknown = report.length - matches;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      controllerRef.current?.abort();
      dialog?.close();
    };
  }, []);

  async function prepare(event: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!picked.length || controllerRef.current) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    setPhase("preparing");
    setMessage("");
    setPlan(null);
    setReport([]);
    try {
      const selected = await planTakeoutImport(picked, controller.signal);
      controller.signal.throwIfAborted();
      if (!selected.media.length) {
        setMessage("No recognized photos or videos. Select extracted media and their JSON sidecars together.");
        setPhase("select");
        return;
      }
      setPlan(selected);
      setReport(selected.media.map(({file, captureStatus, source}, index) => {
        const reason = file.size <= 0 ? "Empty file" : file.size > maximum ? "Above the source-date import file-size limit" : undefined;
        return {
          index, name: file.name, size: file.size, captureStatus,
          capturedAt: source.capturedAt ?? null, sourceModifiedAt: source.sourceModifiedAt ?? null,
          status: reason ? "skipped" : "not_started", ...(reason ? { reason } : {}),
        };
      }));
      setPhase("review");
    } catch (err) {
      setMessage(controller.signal.aborted ? "Stopped reading metadata. Nothing was uploaded." : err instanceof Error ? err.message : "Could not prepare import.");
      setPhase("select");
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  }

  async function start() {
    if (!plan || phase !== "review" || controllerRef.current || !eligible) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    setPhase("uploading");
    setMessage("");
    try {
      for (const [index, item] of plan.media.entries()) {
        if (controller.signal.aborted) break;
        if (report[index]?.status === "skipped") continue;
        let identity: { uploadId: string; fileId: number } | undefined;
        try {
          const result = await uploadTakeoutMedia(item.file, {
            userId, folderId, sourceMetadata: item.source, signal: controller.signal,
            onProgress(info) {
              identity = { uploadId: info.uploadId, fileId: info.fileId };
              setProgress({ index, info });
            },
          });
          setReport(prev => prev.map(row => row.index === index ? { ...row, ...result, status: "saved" } : row));
        } catch (err) {
          const reason = controller.signal.aborted
            ? "Stopped waiting. The server may still be processing this upload. Inspect pending uploads before retrying."
            : err instanceof Error ? err.message : "Upload could not be confirmed.";
          setReport(prev => prev.map(row => row.index === index ? { ...row, ...identity, status: "unconfirmed", reason } : row));
          setMessage(reason + " No further files were started.");
          break; // do not flood the server after its first refusal or uncertain result
        } finally {
          setProgress(null);
        }
      }
      if (controller.signal.aborted) setMessage(prev => prev || "Import stopped. Check pending uploads before retrying.");
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
      setPhase("finished");
      // The report contains only selected names, dates, and acknowledgments;
      // release File/sidecar references when the queue is finished.
      setPlan(null);
    }
  }

  function saveReport() {
    const blob = new Blob([JSON.stringify({
      exportedAt: new Date().toISOString(), userId, folderId, folderLabel,
      note: "Saved means the server acknowledged this exact upload and selected source dates; independently verify your backups. Unconfirmed uploads may remain pending.",
      files: report,
    }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "skylocker-takeout-import-report.json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="takeout-import-title"
      className="m-auto w-[min(92vw,44rem)] max-h-[88vh] overflow-y-auto rounded-2xl border border-[var(--color-border-subtle)] bg-[var(--color-panel)] p-5 text-[var(--color-ink)] backdrop:bg-black/70"
      onCancel={event => { event.preventDefault(); if (!busy && !controllerRef.current) onClose(); }}
      onDragOver={event => { event.preventDefault(); event.stopPropagation(); }}
      onDrop={event => { event.preventDefault(); event.stopPropagation(); }}
    >
      <h2 id="takeout-import-title" className="text-lg font-semibold">Import Takeout dates</h2>
      <p className="mt-2 text-sm">Destination: <strong>{folderLabel}</strong>. Select media and adjacent JSON sidecars from one extracted Takeout folder. Media files stay unchanged; only explicitly matched capture dates and reported file modification times are added. No album auto-routing, replacement, deduplication, or automatic resume.</p>
      <p className="mt-2 text-xs text-[var(--color-muted)]">This importer accepts nonempty files up to {(maximum / 1024 / 1024).toFixed(0)} MiB. Larger files are reported as skipped. Source modification time is reported separately, never used as capture time.</p>
      {phase === "select" || phase === "review" ? (
        <label className="mt-4 block text-sm">Choose extracted media and sidecars
          <input type="file" multiple className="mt-1 block w-full" onChange={event => void prepare(event)} aria-label="Choose extracted Takeout media and sidecars" />
        </label>
      ) : null}
      {phase === "preparing" ? <p className="mt-4 text-sm" role="status">Reading metadata locally…</p> : null}
      {report.length ? (
        <section className="mt-4 space-y-2" aria-label="Import report">
          <p className="text-sm" role="status">{report.length} media · {matches} exact capture matches · {unknown} unknown · {skipped} skipped · {saved} acknowledged saved{plan ? ` · ${plan.ignored} non-media selections omitted` : ""}</p>
          {progress ? <p className="text-sm" role="status">File {progress.index + 1}/{report.length}: {progress.info.stage.replaceAll("_", " ")} · {(progress.info.uploadedBytes / 1024 / 1024).toFixed(1)} MiB received</p> : null}
          <div className="max-h-60 overflow-y-auto rounded-xl border border-[var(--color-border-subtle)]">
            <table className="w-full text-xs text-left">
              <thead className="sticky top-0 bg-[var(--color-panel)]"><tr><th className="p-2">File</th><th className="p-2">Capture date</th><th className="p-2">Upload</th></tr></thead>
              <tbody>{report.map(row => (
                <tr key={row.index} className="border-t border-[var(--color-border-subtle)] align-top">
                  <td className="p-2 break-all">{row.name}</td>
                  <td className="p-2">{row.capturedAt === null ? `Unknown (${row.captureStatus})` : new Date(row.capturedAt).toISOString()}</td>
                  <td className="p-2">{row.status.replaceAll("_", " ")}{row.reason ? <div>{row.reason}</div> : null}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </section>
      ) : null}
      {message ? <p role="alert" className="mt-3 text-sm">{message}</p> : null}
      {phase === "finished" ? <p className="mt-3 text-xs">An acknowledgment is not an independent restore test. Keep your originals until you have verified the backup. Unconfirmed transfers may remain pending; do not blindly retry.</p> : null}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        {busy ? <button className={buttonClass} type="button" onClick={() => controllerRef.current?.abort()}>{phase === "preparing" ? "Stop reading" : "Stop waiting"}</button> : <button className={buttonClass} type="button" onClick={onClose}>Close</button>}
        {report.length && !busy ? <button className={buttonClass} type="button" onClick={saveReport}>Download report</button> : null}
        {phase === "review" ? <button className={`${buttonClass} bg-[#0A66F5] text-white`} type="button" disabled={!eligible} onClick={() => void start()}>{unknown ? "Import, leaving unknown dates" : "Import media"}</button> : null}
      </div>
    </dialog>
  );
}
