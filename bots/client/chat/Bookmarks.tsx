import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { bookmarkKey, setMessageBookmark, type MessageBookmark } from "../../shared/bookmarks";
import { errorText } from "../native";
import { useBotSettings } from "../useBotSettings";

type Colors = PluginTheme["colors"];

export function useMessageBookmarks(botId: string, hostId: string, chatId: string | null) {
  const { settings, commit } = useBotSettings();
  const toast = useToast();
  const pending = useRef(new Set<string>());
  const entries = settings.status === "ready" ? settings.values.bookmarks : undefined;
  const bookmarks = useMemo(() => (entries ?? []).filter((entry) => entry.botId === botId && entry.hostId === hostId), [entries, botId, hostId]);
  const savedRows = useMemo(() => new Set(bookmarks.filter((entry) => entry.chatId === chatId).map((entry) => entry.rowKey)), [bookmarks, chatId]);
  const change = async (bookmark: MessageBookmark, saved: boolean) => {
    const key = bookmarkKey(bookmark);
    if (pending.current.has(key)) return;
    pending.current.add(key);
    try {
      const ok = await commit((values) => ({ ...values, bookmarks: setMessageBookmark(values.bookmarks ?? [], bookmark, saved) }));
      if (ok) toast.show(saved ? "已收藏" : "已取消收藏", { variant: "success" });
    } catch (error) { toast.error(errorText(error)); }
    finally { pending.current.delete(key); }
  };
  return { bookmarks, savedRows, ready: settings.status === "ready", change };
}

export function BookmarksSheet({ botName, bookmarks, onOpen, onRemove, onClose }: { colors: Colors; botName: string; bookmarks: readonly MessageBookmark[]; onOpen(bookmark: MessageBookmark): void; onRemove(bookmark: MessageBookmark): void; onClose(): void }) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  useEffect(() => setLimit(50), [query]);
  const search = query.trim().toLocaleLowerCase();
  const shown = bookmarks.filter((entry) => !search || `${entry.chatTitle} ${entry.role === "user" ? "You" : botName}`.toLocaleLowerCase().includes(search));
  return <Modal title={`收藏的消息 · ${botName}`} open onOpenChange={(open) => !open && onClose()}>
    <Modal.Content>
      <SettingsSection title="收藏的消息" info="点开会跳到原消息。收藏保存在这台主机上，不会随 Bot 或团队导出。">
        <SettingsCard>
          {bookmarks.length ? <SettingsInput label="查找收藏" initialValue={query} onChangeText={setQuery} placeholder="对话标题或发言人" /> : null}
          {!shown.length ? <SettingsRow label={search ? "没有匹配" : "还没有收藏"} hint={search ? "没有符合条件的收藏" : "点消息下方的书签图标即可收藏"} /> : null}
          {shown.slice(0, limit).map((entry) => <Fragment key={bookmarkKey(entry)}>
            <SettingsAction label={entry.chatTitle || "未命名对话"} hint={`${entry.role === "user" ? "你的消息" : `${botName}’s reply`} · ${entry.messageAt ? new Date(entry.messageAt).toLocaleString() : `Message ${entry.rowKey.slice(1)}`}`} actionLabel="打开" onPress={() => onOpen(entry)} />
            <SettingsAction label="Bookmark" hint={`Saved from ${entry.chatTitle || "未命名对话"}`} actionLabel="移除" onPress={() => onRemove(entry)} />
          </Fragment>)}
          {shown.length > limit ? <SettingsAction label={`${shown.length - limit} more saved messages`} actionLabel="显示更多" onPress={() => setLimit((value) => value + 50)} /> : null}
        </SettingsCard>
      </SettingsSection>
    </Modal.Content>
  </Modal>;
}
