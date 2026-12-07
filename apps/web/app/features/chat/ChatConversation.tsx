// Copyright (c) Meta Platforms, Inc. and affiliates.
// Adapted from the Astryx ai-chat conversation page template.
"use client";
import type { CSSProperties, ReactNode } from "react";
import type { UIMessage } from "ai";
import { Layout, LayoutContent, HStack, VStack } from "@astryxdesign/core/Layout";
import {
  ChatLayout,
  ChatMessageList,
  ChatMessage,
  ChatMessageBubble,
  ChatSystemMessage,
} from "@astryxdesign/core/Chat";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { Avatar } from "@astryxdesign/core/Avatar";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Markdown } from "@astryxdesign/core/Markdown";
import { Text } from "@astryxdesign/core/Text";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";

const chatColumn: CSSProperties = {
  flex: 1,
  width: "100%",
  minWidth: 0,
  height: "100%",
};
const chatLayout: CSSProperties = {
  flex: 1,
  minHeight: 0,
};
function researchOptions(data: unknown): string[] {
  if (!data || typeof data !== "object" || !("options" in data) || !Array.isArray(data.options)) return [];
  return data.options.filter((option): option is string => typeof option === "string");
}
export default function ChatConversation({
  messages,
  composer,
  busy,
  pending,
  error,
  onRetry,
  onChoice,
}: {
  messages: UIMessage[];
  composer: ReactNode;
  busy: boolean;
  pending: boolean;
  error?: Error;
  onRetry: () => void;
  onChoice: (value: string) => void;
}) {
  return (
    <Layout
      height="fill"
      content={
        <LayoutContent padding={0}>
          <VisuallyHidden as="h1">与 Luup 对话</VisuallyHidden>
          <HStack height="100%">
            <VStack style={chatColumn}>
              <ChatLayout density="spacious" style={chatLayout} composer={composer}>
                <ChatMessageList isStreaming={busy}>
                  {messages.map((message) => (
                    <ChatMessage
                      key={message.id}
                      sender={message.role}
                      avatar={message.role === "assistant" ? <Avatar name="Luup" size="md" /> : undefined}
                    >
                      <ChatMessageBubble variant={message.role === "user" ? "filled" : "ghost"}>
                        {message.parts.map((part, index) =>
                          part.type === "text" ? (
                            message.role === "user" ? (
                              <Text key={index} className="luup-message-text">
                                {part.text}
                              </Text>
                            ) : (
                              <Markdown key={index}>{part.text}</Markdown>
                            )
                          ) : part.type === "data-research-choices" && message === messages.at(-1) ? (
                            <VStack gap={2} key={index}>
                              {researchOptions(part.data).map((option) => (
                                <Button
                                  key={option}
                                  label={option}
                                  variant="secondary"
                                  size="sm"
                                  isDisabled={busy}
                                  onClick={() => onChoice(option)}
                                />
                              ))}
                            </VStack>
                          ) : part.type === "reasoning" && part.text ? (
                            <Collapsible
                              defaultIsOpen={false}
                              key={index}
                              trigger={part.state === "streaming" ? "正在研究…" : "研究过程"}
                            >
                              <Text size="sm" color="secondary" className="luup-message-text">
                                {part.text}
                              </Text>
                            </Collapsible>
                          ) : null,
                        )}
                      </ChatMessageBubble>
                    </ChatMessage>
                  ))}
                  {pending && <ChatSystemMessage>正在回复…</ChatSystemMessage>}
                  {error && (
                    <VStack gap={2}>
                      <Banner status="error" title={error.message} />
                      <Button label="重试" onClick={onRetry} />
                    </VStack>
                  )}
                </ChatMessageList>
              </ChatLayout>
            </VStack>
          </HStack>
        </LayoutContent>
      }
    />
  );
}
