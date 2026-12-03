// Copyright (c) Meta Platforms, Inc. and affiliates.
// Adapted from the Astryx IDE page template.
"use client";

import type { ReactNode } from "react";
import { HStack, Layout, LayoutContent, LayoutHeader, LayoutPanel, Stack, StackItem } from "@astryxdesign/core/Layout";
import { ResizeHandle, useResizable } from "@astryxdesign/core/Resizable";
import { useHotkeys, useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Text } from "@astryxdesign/core/Text";
import { ViewColumnsIcon, QueueListIcon, CommandLineIcon } from "@heroicons/react/24/outline";

type Props = {
  toolbar: ReactNode;
  explorer: ReactNode;
  inspector: ReactNode;
  output: ReactNode;
  editorTabs: ReactNode;
  children: ReactNode;
};

export function IdeShell({ toolbar, explorer, inspector, output, editorTabs, children }: Props) {
  const startPanel = useResizable({
    defaultSize: 232,
    minSize: 160,
    maxSize: 400,
    collapsible: true,
    autoSaveId: "luup-chat-explorer",
  });
  const endPanel = useResizable({
    defaultSize: 232,
    minSize: 180,
    maxSize: 400,
    collapsible: true,
    autoSaveId: "luup-ide-inspector",
  });
  const bottomPanel = useResizable({
    defaultSize: 116,
    minSize: 72,
    maxSize: 320,
    direction: "vertical",
    collapsible: true,
    autoSaveId: "luup-ide-output",
  });
  const isMobile = useMediaQuery("(max-width: 768px)");
  const narrow = useMediaQuery("(max-width: 1023px)");
  const toggleExplorer = startPanel.isCollapsed ? startPanel.expand : startPanel.collapse;
  useHotkeys([
    { keys: "meta+b", onPress: toggleExplorer, allowInInputs: true },
    { keys: "ctrl+b", onPress: toggleExplorer, allowInInputs: true },
  ]);

  return (
    <Layout
      height="fill"
      header={
        <LayoutHeader padding={1} hasDivider>
          <HStack vAlign="center" gap={1}>
            {!isMobile && (
              <IconButton
                label="对话资源管理器"
                tooltip="切换资源管理器"
                size="sm"
                variant="ghost"
                aria-pressed={!startPanel.isCollapsed}
                onClick={toggleExplorer}
                icon={<Icon icon={ViewColumnsIcon} size="sm" />}
              />
            )}
            {toolbar}
            <IconButton
              label="切换运行输出"
              tooltip="切换运行输出"
              size="sm"
              variant="ghost"
              aria-pressed={!bottomPanel.isCollapsed}
              onClick={bottomPanel.isCollapsed ? bottomPanel.expand : bottomPanel.collapse}
              icon={<Icon icon={CommandLineIcon} size="sm" />}
            />
            {!narrow && (
              <IconButton
                label="切换对话详情"
                tooltip="切换对话详情"
                size="sm"
                variant="ghost"
                aria-pressed={!endPanel.isCollapsed}
                onClick={endPanel.isCollapsed ? endPanel.expand : endPanel.collapse}
                icon={<Icon icon={QueueListIcon} size="sm" />}
              />
            )}
          </HStack>
        </LayoutHeader>
      }
      content={
        <LayoutContent role="main" padding={0} isScrollable={false}>
          <Layout
            height="fill"
            start={
              isMobile ? undefined : (
                <>
                  {!startPanel.isCollapsed && (
                    <LayoutPanel width={startPanel.size} padding={4} className="luup-explorer">
                      {explorer}
                    </LayoutPanel>
                  )}
                  <ResizeHandle
                    direction="horizontal"
                    hasDivider
                    isAlwaysVisible={false}
                    resizable={startPanel.props}
                    label="调整资源管理器宽度"
                  />
                </>
              )
            }
            content={
              <LayoutContent padding={0} isScrollable={false}>
                <Layout
                  height="fill"
                  content={
                    <LayoutContent padding={0} isScrollable={false}>
                      <Stack direction="vertical" height="100%" gap={0}>
                        {editorTabs}
                        <StackItem size="fill" className="luup-ide-editor">
                          {children}
                        </StackItem>
                        <ResizeHandle
                          direction="vertical"
                          hasDivider
                          isReversed
                          isAlwaysVisible={false}
                          resizable={bottomPanel.props}
                          label="调整运行输出高度"
                        />
                        {!bottomPanel.isCollapsed && (
                          <Stack
                            as="section"
                            aria-label="运行输出"
                            direction="vertical"
                            height={bottomPanel.size}
                            padding={3}
                            gap={2}
                            className="luup-ide-output"
                          >
                            <Text size="sm" weight="semibold">
                              运行输出
                            </Text>
                            {output}
                          </Stack>
                        )}
                      </Stack>
                    </LayoutContent>
                  }
                  end={
                    narrow ? undefined : (
                      <>
                        <ResizeHandle
                          direction="horizontal"
                          hasDivider
                          isReversed
                          isAlwaysVisible={false}
                          resizable={endPanel.props}
                          label="调整对话详情宽度"
                        />
                        {!endPanel.isCollapsed && (
                          <LayoutPanel width={endPanel.size} padding={4}>
                            {inspector}
                          </LayoutPanel>
                        )}
                      </>
                    )
                  }
                />
              </LayoutContent>
            }
          />
        </LayoutContent>
      }
    />
  );
}
