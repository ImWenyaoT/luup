"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { Activity, useEffect, useMemo, useRef, useState } from "react";
import { ChatComposer, ChatComposerInput, type ChatComposerInputHandle } from "@astryxdesign/core/Chat";
import { VStack } from "@astryxdesign/core/Layout";
import { ChatShell, type ChatTab } from "../shell/ChatShell";
import { ResearchAttachments, type Attachment, type ResearchDocument } from "./ResearchAttachments";
import ChatLanding from "./ChatLanding";
import ChatConversation from "./ChatConversation";

import { getDesktopBridge } from "../../lib/desktop";
import { useConfig } from "../../hooks/useConfig";
import { useApiClient } from "../../providers/api";
import { SettingsDialog } from "../settings/SettingsDialog";

export function ChatWorkspace() {
  const { config } = useConfig();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tabs, setTabs] = useState<ChatTab[]>([{ id: "chat-1", title: "新对话" }]);
  const [activeId, setActiveId] = useState("chat-1");
  const nextId = useRef(2);

  useEffect(() => {
    if (window.location.hash === "#settings") {
      setSettingsOpen(true);
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    return getDesktopBridge()?.onOpenSettings?.(() => setSettingsOpen(true));
  }, []);

  function newChat() {
    const number = nextId.current++;
    const id = "chat-" + number;
    setTabs((prev) => [...prev, { id, title: "新对话 " + number }]);
    setActiveId(id);
  }

  return (
    <>
      <ChatShell
        tabs={tabs}
        activeId={activeId}
        onSelect={setActiveId}
        onNew={newChat}
        onSettings={() => setSettingsOpen(true)}
        modelLabel={config?.runtime === "deterministic" ? "本地预览" : config?.model_id}
      >
        {tabs.map((tab) => (
          <ChatEditor
            key={tab.id}
            id={tab.id}
            active={activeId === tab.id}
            settingsOpen={settingsOpen}
            onOutput={(text) => {
              const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
              setTabs((prev) =>
                prev.map((item) =>
                  item.id === tab.id ? { ...item, output: [...(item.output ?? []).slice(-99), { time, text }] } : item,
                ),
              );
            }}
            onFirstMessage={(text) => {
              const title = Array.from(text.replace(/\s+/g, " ").trim()).slice(0, 32).join("");
              setTabs((prev) => prev.map((item) => (item.id === tab.id ? { ...item, title } : item)));
            }}
          />
        ))}
      </ChatShell>
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </>
  );
}

function ChatEditor({
  id,
  active,
  settingsOpen,
  onFirstMessage,
  onOutput,
}: {
  id: string;
  active: boolean;
  settingsOpen: boolean;
  onFirstMessage: (text: string) => void;
  onOutput: (text: string) => void;
}) {
  const api = useApiClient();
  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: api.baseUrl + "/api/chat",
        headers: (): Record<string, string> => {
          const token = api.getToken();
          return token ? { Authorization: `Bearer ${token}` } : {};
        },
      }),
    [api],
  );
  const { messages, sendMessage, stop, status, error, regenerate } = useChat({
    id,
    transport,
    onError: (failure) => onOutput(failure.message),
    onFinish: ({ isAbort, isError, isDisconnect }) => {
      if (isAbort) onOutput("回复已停止");
      else if (isDisconnect) onOutput("连接已中断");
      else if (!isError) onOutput("回复完成");
    },
  });
  const busy = status === "submitted" || status === "streaming";

  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const lastDocuments = useRef<ResearchDocument[]>([]);
  const inFlight = useRef<"turn" | AbortController | null>(null);
  useEffect(
    () => () => {
      if (inFlight.current instanceof AbortController) inFlight.current.abort();
    },
    [],
  );
  function startUpload() {
    if (inFlight.current) return;
    const upload = new AbortController();
    inFlight.current = upload;
    setUploading(true);
    return upload;
  }
  function finishUpload() {
    inFlight.current = null;
    setUploading(false);
  }
  async function send(text?: string) {
    if (inFlight.current) return;
    inFlight.current = "turn";
    try {
      if (text === undefined) {
        onOutput("正在重试");
        await regenerate({ body: { documents: lastDocuments.current } });
        return;
      }

      if (messages.length === 0) onFirstMessage(text);
      onOutput("已提交消息");
      lastDocuments.current = attachments.map((item) => item.document);
      await sendMessage({ text }, { body: { documents: lastDocuments.current } });
    } finally {
      inFlight.current = null;
    }
  }
  const [draft, setDraft] = useState("");
  const inputRef = useRef<ChatComposerInputHandle>(null);
  const empty = messages.length === 0 && !error;
  useEffect(() => {
    if (active && !busy && !settingsOpen && document.activeElement === document.body) inputRef.current?.focus();
  }, [active, busy, empty, settingsOpen]);

  const composer = (
    <ChatComposer
      value={draft}
      onChange={setDraft}
      onSubmit={(text) => void send(text)}
      footerActions={
        <ResearchAttachments
          attachments={attachments}
          onChange={setAttachments}
          busy={busy}
          uploading={uploading}
          startUpload={startUpload}
          finishUpload={finishUpload}
        />
      }
      onStop={() => void stop()}
      isDisabled={busy || uploading}
      isStopShown={busy}
      input={
        <ChatComposerInput
          handleRef={inputRef}
          style={empty ? { minHeight: 84 } : undefined}
          pasteAsToken={false}
          label="消息"
          placeholder="给 Luup 发消息…"
        />
      }
    />
  );

  return (
    <Activity mode={active ? "visible" : "hidden"}>
      <VStack role="tabpanel" id={"panel-" + id} aria-labelledby={"tab-" + id} height="100%" data-luup-chat="">
        {empty ? (
          <ChatLanding
            composer={composer}
            onSuggestion={(prompt) => {
              setDraft(prompt);
              inputRef.current?.focus();
            }}
          />
        ) : (
          <ChatConversation
            messages={messages}
            composer={composer}
            busy={busy}
            pending={status === "submitted"}
            error={error}
            onChoice={(text) => void send(text)}
            onRetry={() => void send()}
          />
        )}
      </VStack>
    </Activity>
  );
}
