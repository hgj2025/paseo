import { useHosts } from "@getpaseo/plugin/client";
import { Icon, Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { newRepoId, remoteBotNote, type BotRepo } from "../../shared/bot";
import { useBotHost, useHostWorkspaces, useProviders } from "../data";
import { MONO_FONT, MONO_PROPS, nativeTokens, useHover } from "../native";
import { code, ui } from "../typography";
import { useBotSettings } from "../useBotSettings";
import type { PanelProps } from "./BotPanel";
import { Button, CardNote, InputField, SectionLink, SheetFooter, StatusBadge } from "./controls";

const MANAGED = "__managed__";
const CUSTOM = "Custom";
const FOLLOW_BOT_HOST = "";
const OWN_MODEL = "";
const ABSOLUTE_PATH = /^(\/|~(\/|$)|[A-Za-z]:[\\/]|\\\\)/;

function folderBaseName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

/**
 * First-class business-domain workspace & multi-repo configuration:
 * lets a single Bot own a business domain, run on any local/remote host,
 * set a default working directory, and register multiple associated repositories.
 */
export function WorkspaceSection({ colors, bot, localHost, onPatch }: PanelProps) {
  const hosts = useHosts();
  const { settings } = useBotSettings();
  const host = useBotHost(bot.hostId, localHost);
  const directories = useHostWorkspaces(host);

  const [domainText, setDomainText] = useState(bot.domain ?? "");
  const [domainKey, setDomainKey] = useState(0);
  const [pathText, setPathText] = useState(bot.cwd ?? "");
  const [pathKey, setPathKey] = useState(0);
  const [editingRepo, setEditingRepo] = useState<BotRepo | "new" | null>(null);

  const existingDomains = useMemo(() => {
    if (settings.status !== "ready") return [];
    const seen = new Set<string>();
    for (const entry of settings.values.bots) {
      const value = (entry.domain ?? "").trim();
      if (value && value !== (bot.domain ?? "").trim()) seen.add(value);
    }
    return [...seen].sort();
  }, [settings, bot.domain]);

  const hostOptions = useMemo(
    () => [
      { label: `${localHost.label} (本机)`, value: "" },
      ...hosts
        .filter((entry) => entry.serverId !== localHost.id)
        .map((entry) => ({
          label: `${entry.label}${entry.status === "online" ? "" : ` (${entry.status})`}`,
          value: entry.serverId,
        })),
    ],
    [hosts, localHost.id, localHost.label],
  );

  const hostLabelById = useMemo(() => {
    const map = new Map<string, string>([[localHost.id, localHost.label]]);
    for (const entry of hosts) map.set(entry.serverId, entry.label || entry.serverId);
    return map;
  }, [hosts, localHost.id, localHost.label]);

  const repos = bot.repos ?? [];
  const repoPathSet = useMemo(() => new Set(repos.map((entry) => entry.path.trim())), [repos]);

  const folderOptions = useMemo(() => {
    const options: { label: string; value: string }[] = [];
    const seen = new Set<string>();
    if (host.isLocal) {
      options.push({ label: "默认共享目录 (Bots)", value: MANAGED });
    }
    for (const repo of repos) {
      const p = repo.path.trim();
      if (!p || seen.has(p)) continue;
      seen.add(p);
      const alias = repo.name.trim() || folderBaseName(p);
      options.push({ label: `已关联仓库 · ${alias}`, value: p });
    }
    for (const item of directories.data ?? []) {
      if (!item.directory || seen.has(item.directory)) continue;
      seen.add(item.directory);
      const prefix = item.kind === "project" ? "仓库" : "工作区";
      options.push({ label: `${prefix} · ${item.label}`, value: item.directory });
    }
    return options;
  }, [directories.data, host.isLocal, repos]);

  const folderValue =
    bot.cwd === null
      ? host.isLocal
        ? MANAGED
        : "选择主机目录"
      : folderOptions.some((option) => option.value === bot.cwd)
        ? bot.cwd
        : CUSTOM;

  const pathError = pathText.trim() && !ABSOLUTE_PATH.test(pathText.trim()) ? "请填写绝对路径（如 /Users/... 或 ~/...）" : null;

  const quickImportCandidates = useMemo(
    () => (directories.data ?? []).filter((item) => item.directory && !repoPathSet.has(item.directory)).slice(0, 8),
    [directories.data, repoPathSet],
  );

  const applyDomain = (next: string) => {
    const cleaned = next.replace(/\n/g, " ").slice(0, 80);
    setDomainText(cleaned);
    setDomainKey((k) => k + 1);
    onPatch({ domain: cleaned.trim() });
  };

  const applyCwd = (cwd: string | null) => {
    onPatch({ cwd });
    setPathText(cwd ?? "");
    setPathKey((k) => k + 1);
  };

  const saveRepo = (saved: BotRepo) => {
    const exists = repos.some((entry) => entry.id === saved.id);
    const nextRepos = exists ? repos.map((entry) => (entry.id === saved.id ? saved : entry)) : [...repos, saved];
    // If this is the first repo and bot has no cwd yet, offer smooth default by keeping cwd if set, or setting it on remote host.
    const nextPatch: Partial<typeof bot> = { repos: nextRepos };
    if (!bot.cwd && !host.isLocal && nextRepos.length === 1) {
      nextPatch.cwd = saved.path;
      setPathText(saved.path);
      setPathKey((k) => k + 1);
    }
    onPatch(nextPatch);
    setEditingRepo(null);
  };

  const removeRepo = (id: string) => {
    onPatch({ repos: repos.filter((entry) => entry.id !== id) });
  };

  const quickAddDirectory = (label: string, directory: string) => {
    if (repoPathSet.has(directory)) return;
    const entry: BotRepo = {
      id: newRepoId(),
      name: folderBaseName(directory) || label,
      path: directory,
      hostId: null,
      role: "",
      verifyCommand: "",
      baseBranch: "",
    };
    const nextRepos = [...repos, entry];
    const patch: Partial<typeof bot> = { repos: nextRepos };
    if (!bot.cwd) {
      patch.cwd = directory;
      setPathText(directory);
      setPathKey((k) => k + 1);
    }
    onPatch(patch);
  };

  return (
    <>
      <SettingsSection
        title="业务域与运行主机"
        info="按业务项目/交付边界配置 Bot：一个 Bot 可以负责同一业务域下的多个关联仓库，并在指定主机（本机或云端开发机）上并行调度。"
      >
        <SettingsCard>
          <InputField
            colors={colors}
            key={domainKey}
            label="业务域 / 项目名"
            hint="用于侧栏归类和系统上下文，比如「支付核心」「研发平台」「数据工具」"
            initialValue={domainText}
            placeholder="例如：交易核心"
            onChangeText={(text) => {
              const cleaned = text.replace(/\n/g, " ").slice(0, 80);
              setDomainText(cleaned);
              onPatch({ domain: cleaned.trim() });
            }}
          />
          {existingDomains.length > 0 ? (
            <View style={{ paddingHorizontal: 16, paddingBottom: 12, flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
              <Text style={{ fontSize: ui(11), color: colors.foregroundMuted }}>已有业务域：</Text>
              {existingDomains.map((domain) => (
                <ChipButton key={domain} colors={colors} label={domain} onPress={() => applyDomain(domain)} />
              ))}
            </View>
          ) : null}
          <SettingsSelect
            label="运行主机 (Host)"
            hint={host.isLocal ? "当前在本地主机运行" : `当前在远程主机 ${host.label} 运行`}
            error={host.online ? null : `${host.label} 当前离线，暂时无法拉取该主机的目录与模型`}
            value={bot.hostId ?? ""}
            options={hostOptions}
            onValueChange={(value) => {
              const nextHostId = value || null;
              if (nextHostId === bot.hostId) return;
              onPatch({
                hostId: nextHostId,
                provider: "",
                model: null,
                modeId: null,
                thinkingOptionId: null,
                cwd: nextHostId ? bot.cwd : null,
              });
              if (!nextHostId) {
                setPathText("");
                setPathKey((k) => k + 1);
              }
            }}
          />
          {host.isLocal ? null : <CardNote colors={colors} text={remoteBotNote(localHost.label, host.label)} />}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="默认工作目录"
        info="Bot 主对话启动目录，也是未指定仓库时派发 Worker 的默认目录。可以直接选主机已有仓库/工作区，或手填任意绝对路径。"
      >
        <SettingsCard>
          <SettingsSelect
            label="从主机目录选择"
            hint={directories.isLoading ? `正在读取 ${host.label} 的目录...` : `显示 ${host.label} 上已有的仓库与工作区`}
            value={folderValue}
            options={folderOptions}
            onValueChange={(next) => applyCwd(next === MANAGED ? null : next)}
          />
          <InputField
            colors={colors}
            key={pathKey}
            label="目录路径"
            hint={host.isLocal ? "留空则使用默认共享目录" : `填写 ${host.label} 主机上的绝对路径`}
            error={pathError}
            initialValue={pathText}
            placeholder={host.isLocal ? "/Users/me/code/my-project" : "/home/me/code/my-project"}
            onChangeText={(text) => {
              setPathText(text);
              const trimmed = text.trim();
              if (!trimmed) onPatch({ cwd: null });
              else if (ABSOLUTE_PATH.test(trimmed)) onPatch({ cwd: trimmed });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="关联仓库"
        info="同一业务域涉及多个仓库（如前端、后端、IDL）时，全列在这里。Bot 派发并行 Worker 时可直接按仓库别名路由，并自动执行该仓库的验证命令。"
        trailing={<SectionLink colors={colors} label="添加仓库" icon="Plus" onPress={() => setEditingRepo("new")} />}
      >
        <SettingsCard>
          {repos.length === 0 ? (
            <CardNote colors={colors} text="暂未配置关联仓库。单仓项目填上面的默认目录即可；多仓项目建议把涉及的仓库都加进来。" />
          ) : (
            repos.map((repo) => {
              const alias = repo.name.trim() || folderBaseName(repo.path);
              const isPrimary = bot.cwd === repo.path;
              const repoHostLabel = repo.hostId && repo.hostId !== bot.hostId ? (hostLabelById.get(repo.hostId) ?? repo.hostId) : null;
              return (
                <View
                  key={repo.id}
                  style={{
                    paddingHorizontal: 16,
                    paddingVertical: 12,
                    gap: 6,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.border,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                      <Icon name="FolderGit2" size={14} color={colors.foregroundMuted} />
                      <Text numberOfLines={1} style={{ fontSize: ui(14), fontWeight: "500", color: colors.foreground, flexShrink: 1 }}>
                        {alias}
                      </Text>
                      {isPrimary ? <StatusBadge colors={colors} label="主目录" variant="success" /> : null}
                      {repoHostLabel ? <StatusBadge colors={colors} label={repoHostLabel} variant="muted" /> : null}
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                      {!isPrimary ? (
                        <Button colors={colors} size="xs" variant="ghost" label="设为主目录" onPress={() => applyCwd(repo.path)} />
                      ) : null}
                      <Button colors={colors} size="xs" variant="ghost" label="编辑" onPress={() => setEditingRepo(repo)} />
                      <Button colors={colors} size="xs" variant="ghost" label="移除" onPress={() => removeRepo(repo.id)} />
                    </View>
                  </View>
                  <Text numberOfLines={1} {...MONO_PROPS} style={{ fontFamily: MONO_FONT, fontSize: code(), color: colors.foregroundMuted }}>
                    {repo.path}
                  </Text>
                  {repo.baseBranch?.trim() ? (
                    <Text numberOfLines={1} style={{ fontSize: ui(12), color: colors.foregroundMuted }}>
                      基线分支：{repo.baseBranch.trim()}
                    </Text>
                  ) : null}
                  {repo.role.trim() || repo.verifyCommand.trim() ? (
                    <View style={{ gap: 2 }}>
                      {repo.role.trim() ? (
                        <Text numberOfLines={2} style={{ fontSize: ui(12), color: colors.foregroundMuted }}>
                          职责：{repo.role.trim()}
                        </Text>
                      ) : null}
                      {repo.verifyCommand.trim() ? (
                        <Text numberOfLines={1} {...MONO_PROPS} style={{ fontFamily: MONO_FONT, fontSize: code(), color: colors.foregroundMuted }}>
                          验证：{repo.verifyCommand.trim()}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })
          )}

          {quickImportCandidates.length > 0 ? (
            <View style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 8 }}>
              <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>
                从 {host.label} 快速添加已有仓库/目录：
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {quickImportCandidates.map((item) => (
                  <ChipButton
                    key={item.id}
                    colors={colors}
                    icon="Plus"
                    label={item.label}
                    onPress={() => quickAddDirectory(item.label, item.directory)}
                  />
                ))}
              </View>
            </View>
          ) : null}

          <SettingsAction
            label="添加自定义仓库或目录"
            hint="指定路径、别名、职责与 Worker 默认验证命令"
            actionLabel="添加"
            onPress={() => setEditingRepo("new")}
          />
        </SettingsCard>
      </SettingsSection>

      {editingRepo ? (
        <RepoEditorModal
          colors={colors}
          initial={editingRepo === "new" ? null : editingRepo}
          botHostId={bot.hostId}
          localHost={localHost}
          hostOptions={hostOptions}
          onClose={() => setEditingRepo(null)}
          onSave={saveRepo}
        />
      ) : null}
    </>
  );
}

function ChipButton({ colors, label, icon, onPress }: { colors: PanelProps["colors"]; label: string; icon?: string; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  const tokens = nativeTokens(colors);
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: hovered || pressed ? tokens.borderAccent : colors.border,
        backgroundColor: hovered || pressed ? colors.surface2 : colors.surface1,
      })}
    >
      {icon ? <Icon name={icon} size={11} color={colors.foregroundMuted} /> : null}
      <Text numberOfLines={1} style={{ fontSize: ui(11), color: colors.foreground }}>
        {label}
      </Text>
    </Pressable>
  );
}

function RepoEditorModal({
  colors,
  initial,
  botHostId,
  localHost,
  hostOptions,
  onClose,
  onSave,
}: {
  colors: PanelProps["colors"];
  initial: BotRepo | null;
  botHostId: string | null;
  localHost: PanelProps["localHost"];
  hostOptions: { label: string; value: string }[];
  onClose(): void;
  onSave(repo: BotRepo): void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [path, setPath] = useState(initial?.path ?? "");
  const [pathKey, setPathKey] = useState(0);
  const [nameKey, setNameKey] = useState(0);
  const [repoHostId, setRepoHostId] = useState<string>(initial?.hostId ?? FOLLOW_BOT_HOST);
  const [role, setRole] = useState(initial?.role ?? "");
  const [verifyCommand, setVerifyCommand] = useState(initial?.verifyCommand ?? "");
  const [baseBranch, setBaseBranch] = useState(initial?.baseBranch ?? "");
  const [verifyProvider, setVerifyProvider] = useState(initial?.verifyProvider ?? "");

  const effectiveHost = useBotHost(repoHostId || botHostId, localHost);
  const hostDirs = useHostWorkspaces(effectiveHost);
  const providers = useProviders(effectiveHost);
  const verifierOptions = [
    { label: "Bot 自己的模型（新会话）", value: OWN_MODEL },
    ...(providers.data ?? []).filter((entry) => entry.status === "ready").map((entry) => ({ label: entry.label ?? entry.provider, value: entry.provider })),
  ];
  // A provider that's away now, or a provider/model set by hand, stays as it is.
  if (verifyProvider && !verifierOptions.some((option) => option.value === verifyProvider)) verifierOptions.push({ label: verifyProvider, value: verifyProvider });

  const dirOptions = useMemo(
    () =>
      (hostDirs.data ?? []).map((item) => ({
        label: `${item.kind === "project" ? "仓库" : "工作区"} · ${item.label}`,
        value: item.directory,
      })),
    [hostDirs.data],
  );

  const trimmedPath = path.trim();
  const pathError = trimmedPath && !ABSOLUTE_PATH.test(trimmedPath) ? "请填写绝对路径（如 /Users/... 或 ~/...）" : null;
  const canSave = Boolean(trimmedPath) && !pathError;

  const submit = () => {
    if (!canSave) return;
    onSave({
      id: initial?.id ?? newRepoId(),
      name: name.trim() || folderBaseName(trimmedPath),
      path: trimmedPath,
      hostId: repoHostId || null,
      role: role.trim(),
      verifyCommand: verifyCommand.trim(),
      baseBranch: baseBranch.trim(),
      ...(verifyProvider ? { verifyProvider } : {}),
    });
  };

  return (
    <Modal title={initial ? "编辑关联仓库" : "添加关联仓库"} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <SettingsCard>
          <SettingsSelect
            label="所在主机"
            hint="默认跟随 Bot 的运行主机"
            value={repoHostId}
            options={[{ label: `跟随 Bot 主机 (${effectiveHost.label})`, value: FOLLOW_BOT_HOST }, ...hostOptions]}
            onValueChange={setRepoHostId}
          />
          {dirOptions.length > 0 ? (
            <SettingsSelect
              label="快速选择已有目录"
              value={dirOptions.some((o) => o.value === trimmedPath) ? trimmedPath : CUSTOM}
              options={dirOptions}
              onValueChange={(next) => {
                setPath(next);
                setPathKey((k) => k + 1);
                if (!name.trim()) {
                  setName(folderBaseName(next));
                  setNameKey((k) => k + 1);
                }
              }}
            />
          ) : null}
          <InputField
            colors={colors}
            key={pathKey}
            label="仓库路径"
            hint="该主机上的 Git 仓库或目录绝对路径"
            error={pathError}
            initialValue={path}
            placeholder="/Users/me/code/service-api"
            onChangeText={setPath}
          />
          <InputField
            colors={colors}
            key={nameKey}
            label="仓库别名"
            hint="简短好记的名称（如 api / web / idl），派发任务时可直接用别名"
            initialValue={name}
            placeholder={folderBaseName(trimmedPath) || "api"}
            onChangeText={setName}
          />
          <InputField
            colors={colors}
            label="职责说明（可选）"
            hint="告诉 Bot 这个仓库负责什么，以及和其他仓库的依赖关系"
            initialValue={role}
            placeholder="例如：Go 后端核心服务，依赖 idl 仓库的接口定义"
            onChangeText={setRole}
          />
          <InputField
            colors={colors}
            label="基线分支（可选）"
            hint="Worker 从这个分支开出工作树；留空则用仓库默认分支"
            initialValue={baseBranch}
            placeholder="例如：main"
            onChangeText={setBaseBranch}
          />
          <InputField
            colors={colors}
            label="默认验证命令（可选）"
            hint="Worker 改完代码后自动执行该命令验证通过再汇报"
            initialValue={verifyCommand}
            placeholder="例如：npm run typecheck && npm run lint"
            onChangeText={setVerifyCommand}
          />
          <SettingsSelect
            label="独立验收用谁"
            hint="Worker 交出提交后，由另一个会话检查；换一家模型更容易发现问题，代码也会发给它"
            value={verifyProvider || OWN_MODEL}
            options={verifierOptions}
            onValueChange={(next) => setVerifyProvider(next === OWN_MODEL ? "" : next)}
          />
        </SettingsCard>
        <View style={{ marginTop: 12 }}>
          <SheetFooter>
            <Button colors={colors} variant="secondary" label="取消" onPress={onClose} style={{ flex: 1 }} />
            <Button colors={colors} variant="default" label={initial ? "保存" : "添加"} disabled={!canSave} onPress={submit} style={{ flex: 1 }} />
          </SheetFooter>
        </View>
      </Modal.Content>
    </Modal>
  );
}
