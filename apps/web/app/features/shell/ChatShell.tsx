"use client";

import { useMemo, useState, type ReactNode } from "react";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Layout";
import { CommandPalette, CommandPaletteInput } from "@astryxdesign/core/CommandPalette";
import { createStaticSource } from "@astryxdesign/core/Typeahead";
import { TreeList } from "@astryxdesign/core/TreeList";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { useHotkeys } from "@astryxdesign/core/hooks";
import { ChatBubbleLeftIcon, FolderOpenIcon, MagnifyingGlassIcon, PlusIcon } from "@heroicons/react/24/outline";
import { SettingsTrigger } from "../settings/SettingsDialog";
import { IdeShell } from "./IdeShell";

export type ChatTab = { id: string; title: string; output?: { time: string; text: string }[] };

export function ChatShell({
  tabs,
  activeId,
  onSelect,
  onNew,
  onSettings,
  modelLabel,
  children,
}: {
  tabs: ChatTab[];
  activeId: string;
  onSelect: (id: string) => void;
  onNew: () => void;
  onSettings: () => void;
  modelLabel?: string;
  children: ReactNode;
}) {
  const [palette, setPalette] = useState(false);
  const [filter, setFilter] = useState("");
  const search = () => setPalette(true);
  useHotkeys([
    { keys: "meta+k", onPress: search, allowInInputs: true },
    { keys: "ctrl+k", onPress: search, allowInInputs: true },
  ]);
  const source = useMemo(
    () =>
      createStaticSource([
        { id: "new", label: "新建对话" },
        { id: "settings", label: "打开设置" },
        ...tabs.map((tab) => ({ id: tab.id, label: tab.title })),
      ]),
    [tabs],
  );
  const current = tabs.find((tab) => tab.id === activeId);
  const visibleTabs = tabs.filter((tab) => tab.title.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));
  const chatIcon = <Icon icon={ChatBubbleLeftIcon} size="sm" />;
  return (
    <>
      <IdeShell
        toolbar={
          <>
            <StackItem size="fill">
              <Text size="sm" weight="semibold">
                Luup
              </Text>
            </StackItem>
            <IconButton
              size="sm"
              variant="ghost"
              label="搜索对话和命令"
              tooltip="搜索对话和命令"
              icon={<Icon icon={MagnifyingGlassIcon} size="sm" />}
              onClick={search}
            />
            <IconButton
              size="sm"
              variant="ghost"
              label="新建对话"
              tooltip="新建对话"
              icon={<Icon icon={PlusIcon} size="sm" />}
              onClick={onNew}
            />
            <SettingsTrigger onOpen={onSettings} />
          </>
        }
        explorer={
          <VStack gap={2}>
            <Text size="sm" weight="semibold">
              资源管理器
            </Text>
            <TextInput
              label="筛选对话"
              isLabelHidden
              placeholder="筛选对话"
              startIcon={MagnifyingGlassIcon}
              value={filter}
              onChange={setFilter}
              size="sm"
            />
            {visibleTabs.length ? (
              <TreeList
                density="compact"
                items={[
                  {
                    id: "workspace",
                    label: "对话",
                    isExpanded: true,
                    startContent: <Icon icon={FolderOpenIcon} size="sm" />,
                    children: visibleTabs.map((tab) => ({
                      id: tab.id,
                      label: <Text maxLines={1}>{tab.title}</Text>,
                      startContent: chatIcon,
                      isSelected: tab.id === activeId,
                      onClick: () => onSelect(tab.id),
                    })),
                  },
                ]}
              />
            ) : (
              <Text color="secondary" size="sm">
                没有匹配的对话
              </Text>
            )}
          </VStack>
        }
        inspector={
          <VStack gap={3}>
            <Text size="sm" weight="semibold">
              对话详情
            </Text>
            <Text weight="semibold">{current?.title}</Text>
            <MetadataList>
              <MetadataListItem label="运行环境">{modelLabel || "读取中…"}</MetadataListItem>
              <MetadataListItem label="保存位置">当前窗口</MetadataListItem>
            </MetadataList>
          </VStack>
        }
        output={
          current?.output?.length ? (
            <VStack gap={1}>
              {current.output.map((entry, i) => (
                <HStack gap={3} key={i}>
                  <Text size="sm" color="secondary">
                    {entry.time}
                  </Text>
                  <Text size="sm">{entry.text}</Text>
                </HStack>
              ))}
            </VStack>
          ) : (
            <Text size="sm" color="secondary">
              发送消息后，这里会显示本次对话的运行记录。
            </Text>
          )
        }
        editorTabs={
          <TabList
            aria-label="已打开的对话"
            role="tablist"
            value={activeId}
            onChange={onSelect}
            size="sm"
            overflow="scroll"
            hasDivider
          >
            {tabs.map((tab) => (
              <Tab
                key={tab.id}
                id={"tab-" + tab.id}
                panelId={"panel-" + tab.id}
                value={tab.id}
                label={tab.title}
                icon={chatIcon}
              />
            ))}
          </TabList>
        }
      >
        {children}
      </IdeShell>
      <CommandPalette
        isOpen={palette}
        onOpenChange={setPalette}
        searchSource={source}
        label="搜索对话和命令"
        input={<CommandPaletteInput label="搜索对话和命令" placeholder="输入对话名称或命令…" />}
        emptySearchText="没有匹配的对话或命令"
        onValueChange={(id) => {
          setPalette(false);
          if (id === "new") onNew();
          else if (id === "settings") onSettings();
          else onSelect(id);
        }}
      />
    </>
  );
}
