import { FileInput, FileInputDropzone, FileInputTrigger } from "@ui-sdk/react/file-input";
import { PaperClipIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { useApiClient } from "../../providers/api";
import { parseJson } from "../../lib/api/client";

export type ResearchDocument = { name: string; pages: string[] };
export type Attachment = { file: File; document: ResearchDocument };

export function ResearchAttachments({
  attachments,
  onChange,
  busy,
  uploading,
  startUpload,
  finishUpload,
}: {
  attachments: Attachment[];
  onChange: (attachments: Attachment[]) => void;
  busy: boolean;
  uploading: boolean;
  startUpload: () => AbortController | undefined;
  finishUpload: () => void;
}) {
  const api = useApiClient();
  const [error, setError] = useState("");
  async function select(files: File[]) {
    const upload = startUpload();
    if (!upload) return;
    setError("");
    try {
      const selected = await Promise.all(
        files.map(async (file) => {
          const existing = attachments.find((item) => item.file === file);
          if (existing) return existing;
          const form = new FormData();
          form.append("file", file);
          const token = api.getToken();
          const response = await fetch(api.baseUrl + "/api/autoresearch/documents", {
            method: "POST",
            headers: token ? { Authorization: "Bearer " + token } : {},
            body: form,
            signal: upload.signal,
          });
          return { file, document: await parseJson<ResearchDocument>(response) };
        }),
      );
      if (selected.flatMap((item) => item.document.pages).reduce((sum, p) => sum + p.length, 0) > 750000)
        throw new Error("附件正文合计过长，请按章节拆分。");
      if (!upload.signal.aborted) onChange(selected);
    } catch (err) {
      if (!upload.signal.aborted) setError(err instanceof Error ? err.message : "附件读取失败，请重试。");
      upload.abort();
    } finally {
      finishUpload();
    }
  }
  return (
    <div className="research-attachments">
      <FileInput
        accept=".pdf,.txt,.md"
        multiple
        maxFiles={4}
        maxSize={16 * 1024 * 1024}
        disabled={busy || uploading}
        value={attachments.map((item) => item.file)}
        onValueChange={(files) => {
          void select(files);
        }}
        onReject={() => setError("可选最多 4 个 PDF、TXT 或 Markdown 文件，每个不超过 16 MB。")}
      >
        <FileInputDropzone>
          <FileInputTrigger title="选择或拖入 PDF、TXT、Markdown">
            <PaperClipIcon width={15} />
            添加资料
          </FileInputTrigger>
        </FileInputDropzone>
      </FileInput>
      {uploading && <span role="status">正在读取附件…</span>}
      {attachments.length > 0 && <span>仅研究附件</span>}
      {attachments.map((item, i) => (
        <button
          key={i}
          type="button"
          disabled={busy || uploading}
          aria-label={"移除 " + item.document.name}
          title={item.document.name}
          onClick={() => {
            onChange(attachments.filter((_, j) => j !== i));
            setError("");
          }}
        >
          <span>{item.document.name}</span>
          <XMarkIcon width={13} />
        </button>
      ))}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
