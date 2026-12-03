// Copyright (c) Meta Platforms, Inc. and affiliates.

"use client";

import { useEffect, useState, type CSSProperties, type ReactNode } from "react";

import { Layout, LayoutContent, VStack, HStack } from "@astryxdesign/core/Layout";
import { Text, Heading } from "@astryxdesign/core/Text";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { ClickableCard } from "@astryxdesign/core/ClickableCard";
import { Grid } from "@astryxdesign/core/Grid";
import { Icon } from "@astryxdesign/core/Icon";
import {
  SparklesIcon,
  PencilSquareIcon as ComposeIcon,
  CodeBracketIcon as CodeIcon,
  MagnifyingGlassIcon as SearchIcon,
  LightBulbIcon as LightbulbIcon,
} from "@heroicons/react/24/outline";

// Fill the content area so the greeting and composer stay vertically centered.
const pageStyle: CSSProperties = { minHeight: "100%" };
const categories: CSSProperties = { paddingInline: "var(--spacing-3)" };

// Suggestion cards shown once a category is selected.
const CATEGORY_SUGGESTIONS: Record<string, Array<{ heading: string; body: string; prompt: string }>> = {
  writing: [
    { heading: "打磨一段文字", body: "保留原意，让表达更清晰", prompt: "帮我润色下面这段话，保留我的语气：" },
    { heading: "起草一封邮件", body: "从收件人和目的开始", prompt: "帮我写一封邮件。收件人是…，我希望…" },
  ],
  coding: [
    { heading: "读懂一段代码", body: "逐步解释输入、输出和关键步骤", prompt: "请用一个例子解释下面这段代码：" },
    { heading: "排查一个报错", body: "结合报错信息和复现步骤一起分析", prompt: "帮我分析这个报错。我执行了以下操作：" },
  ],
  research: [
    { heading: "比较两个方案", body: "梳理差异和适用条件", prompt: "帮我比较这两个方案，重点考虑…" },
    { heading: "解释一个概念", body: "从一个具体例子讲起", prompt: "请用一个具体的例子解释这个概念：" },
  ],
  creative: [
    { heading: "一起想点子", body: "为一个主题探索几种方向", prompt: "围绕这个主题，帮我想几个不同方向的点子：" },
    { heading: "构思一个故事", body: "从人物、场景或一句对白展开", prompt: "我们一起构思一个故事，起点是…" },
  ],
};

const CATEGORIES = [
  { key: "writing", label: "写作", icon: ComposeIcon },
  { key: "coding", label: "编程", icon: CodeIcon },
  { key: "research", label: "分析", icon: SearchIcon },
  { key: "creative", label: "创意", icon: LightbulbIcon },
] as const;

// Adapted from the Astryx ai-chat-landing page template.
export default function ChatLanding({
  composer,
  onSuggestion,
}: {
  composer: ReactNode;
  onSuggestion: (prompt: string) => void;
}) {
  const [category, setCategory] = useState<string | null>(null);
  const [greeting, setGreeting] = useState("你好");
  useEffect(() => {
    const hour = new Date().getHours();
    setGreeting(hour < 6 || hour >= 18 ? "晚上好" : hour < 12 ? "早上好" : "下午好");
  }, []);
  const suggestions = category ? CATEGORY_SUGGESTIONS[category] : null;

  return (
    <Layout
      height="fill"
      contentWidth={720}
      padding={6}
      content={
        <LayoutContent>
          <VStack gap={8} vAlign="center" style={pageStyle}>
            {/* Greeting */}
            <VStack gap={1}>
              <HStack gap={2} vAlign="center">
                <Icon icon={SparklesIcon} size="md" color="accent" />
                <Text type="large" as="h2">
                  {greeting}
                </Text>
              </HStack>
              <Text type="display-2" as="h1">
                从哪里开始？
              </Text>
            </VStack>

            {/* Composer */}
            {composer}

            {/* Category filters + suggestion cards */}
            <VStack gap={6} style={categories}>
              <ToggleButtonGroup label="选择话题" value={category} onChange={setCategory} size="lg">
                {CATEGORIES.map((cat) => (
                  <ToggleButton
                    key={cat.key}
                    value={cat.key}
                    label={cat.label}
                    icon={<Icon icon={cat.icon} size="sm" />}
                  />
                ))}
              </ToggleButtonGroup>

              {suggestions && (
                <Grid columns={{ minWidth: 280 }} gap={3}>
                  {suggestions.map((suggestion) => (
                    <ClickableCard
                      key={suggestion.heading}
                      label={suggestion.heading}
                      variant="muted"
                      padding={3}
                      onClick={() => {
                        onSuggestion(suggestion.prompt);
                      }}
                    >
                      <VStack gap={0.5}>
                        <Heading level={4}>{suggestion.heading}</Heading>
                        <Text type="body" color="secondary" size="xsm">
                          {suggestion.body}
                        </Text>
                      </VStack>
                    </ClickableCard>
                  ))}
                </Grid>
              )}
            </VStack>
          </VStack>
        </LayoutContent>
      }
    />
  );
}
