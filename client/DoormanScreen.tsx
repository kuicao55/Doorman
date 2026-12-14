import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type PluginClientContext,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { Icon, Modal, SidebarRow, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  BrowseRpc,
  ClearBadgeRpc,
  JobSchema,
  JobsSettings,
  RunNowRpc,
  SetupRpc,
  StateRpc,
  UpdateApplyRpc,
  UpdateCheckRpc,
  newJobId,
  type BrowseResult,
  type DailyWindow,
  type Job,
  type JobRuntime,
  type JobTarget,
  type ProfileSummary,
  type ProjectSummary,
  type ProviderModelSummary,
  type ProviderSummary,
  type RunRecord,
  type RunStatus,
  type UpdateCheckResult,
  type WorkspaceSummary,
} from "../shared/contracts";

/**
 * Doorman's screen, deliberately built as a short list, a short detail page and one simple
 * form. The script is the gate; everything else here just schedules it and reads its answer.
 */

const MONO = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });
const SCRIPT_EXTENSIONS = [".py", ".sh", ".bash", ".zsh", ".js", ".mjs", ".cjs", ".ts", ".rb", ".pl", ".php"];

interface Theme {
  colors: {
    surface0: string;
    surface1: string;
    surface2: string;
    border: string;
    foreground: string;
    foregroundMuted: string;
    accent: string;
    accentForeground: string;
    statusSuccess: string;
    statusWarning: string;
    statusDanger: string;
  };
}

type Tone = "success" | "muted" | "danger" | "accent" | "plain";

interface StatusLook {
  label: string;
  icon: string;
  tone: Tone;
}

function statusLook(status: RunStatus | null, running = false): StatusLook {
  if (running || status === "running") {
    return { label: "Running", icon: "LoaderCircle", tone: "accent" };
  }
  switch (status) {
    case "launched":
      return { label: "Launched", icon: "CircleCheck", tone: "success" };
    case "quiet":
      return { label: "Quiet", icon: "CircleMinus", tone: "muted" };
    case "failed":
      return { label: "Failed", icon: "CircleX", tone: "danger" };
    case "invalid_contract":
      return { label: "Bad output", icon: "CircleHelp", tone: "danger" };
    case "launch_failed":
      return { label: "Launch failed", icon: "CircleAlert", tone: "danger" };
    default:
      return { label: "Not run", icon: "Circle", tone: "plain" };
  }
}

function toneColor(tone: Tone, theme: Theme): string {
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess;
    case "danger":
      return theme.colors.statusDanger;
    case "accent":
      return theme.colors.accent;
    case "muted":
      return theme.colors.foregroundMuted;
    default:
      return theme.colors.border;
  }
}

interface Counts {
  ok: number;
  failed: number;
  running: number;
  settled: number;
}

function countRuns(statuses: RunStatus[]): Counts {
  let ok = 0;
  let failed = 0;
  let running = 0;
  for (const status of statuses) {
    if (status === "launched" || status === "quiet") ok += 1;
    else if (status === "running") running += 1;
    else failed += 1;
  }
  return { ok, failed, running, settled: ok + failed };
}

function countsText(counts: Counts): string {
  const parts = [`${counts.ok} ok`];
  if (counts.failed) parts.push(`${counts.failed} failed`);
  if (counts.running) parts.push(`${counts.running} running`);
  return parts.join(" · ");
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1_000)}s`;
  if (ms < 3_600_000) {
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1_000);
    return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.round((ms % 3_600_000) / 60_000);
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

function relative(at: number | null, now: number): string {
  if (at === null) return "—";
  const delta = at - now;
  const abs = Math.abs(delta);
  if (abs < 45_000) return delta >= 0 ? "in a moment" : "just now";
  if (abs < 3_600_000) {
    return delta >= 0 ? `in ${formatDuration(abs)}` : `${formatDuration(abs)} ago`;
  }
  return new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function describeSchedule(job: Job): string {
  if (job.schedule.kind === "every") return `every ${formatDuration(job.schedule.everyMs)}`;
  const expression = job.schedule.expression.trim();
  const fields = expression.split(/\s+/u);
  if (fields.length !== 5) return expression;
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  const all = (values: string[]) => values.every((value) => value === "*");
  if (all(fields)) return "every minute";
  const step = /^\*\/(\d+)$/u.exec(minute);
  if (step && all([hour, dom, month, dow])) return `every ${step[1]} min`;
  if (/^\d+$/u.test(minute) && hour === "*" && all([dom, month, dow])) {
    return `hourly at :${pad(Number(minute))}`;
  }
  if (/^\d+$/u.test(minute) && /^\d+$/u.test(hour) && all([dom, month, dow])) {
    return `daily at ${pad(Number(hour))}:${pad(Number(minute))}`;
  }
  return expression;
}

function nextText(nextRunAt: number | null, now: number): string {
  return nextRunAt === null ? "not scheduled" : `next ${relative(nextRunAt, now)}`;
}

function lastText(lastRunAt: number | null, now: number): string {
  return lastRunAt === null ? "never run" : `last ${relative(lastRunAt, now)}`;
}

function clockText(minuteOfDay: number): string {
  const hour = Math.floor(minuteOfDay / 60);
  const minute = minuteOfDay % 60;
  return `${pad(hour)}:${pad(minute)}`;
}

const MANAGED_DAY_MS = 86_400_000;

type ModelTarget = Extract<JobTarget, { kind: "new" | "managed" }>;
type ManagedTarget = Extract<JobTarget, { kind: "managed" }>;

function isModelTarget(target: JobTarget): target is ModelTarget {
  return target.kind === "new" || target.kind === "managed";
}

function managedLifetimeText(target: ManagedTarget): string {
  if (target.maxAgeMs === null) return "no time limit";
  if (target.maxAgeMs <= 2 * MANAGED_DAY_MS) return "1 day";
  if (target.maxAgeMs <= 9 * MANAGED_DAY_MS) return "1 week";
  if (target.maxAgeMs <= 45 * MANAGED_DAY_MS) return "1 month";
  return `${Math.round(target.maxAgeMs / MANAGED_DAY_MS)} days`;
}

function parseClock(text: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(text.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

function windowText(window: DailyWindow | null): string {
  return window ? `${clockText(window.startMinute)}–${clockText(window.endMinute)}` : "all day";
}

function shortRevision(revision: string | null): string {
  return revision ? revision.slice(0, 7) : "unknown";
}

function scheduleText(job: Job): string {
  const base = describeSchedule(job);
  return job.window ? `${base} · ${windowText(job.window)}` : base;
}

function targetText(job: Job): string {
  if (job.target.kind === "agent") return `agent ${job.target.id}`;
  const managed =
    job.target.kind === "managed" ? `managed ${managedLifetimeText(job.target)} · ` : "";
  if (job.target.profileId) {
    return `${managed}profile ${job.target.profileName ?? job.target.profileId}`;
  }
  const model = job.target.model ? `/${job.target.model}` : "";
  return job.target.provider
    ? `${managed}${job.target.provider}${model}`
    : "no agent selected";
}

function workspaceLabel(workspace: WorkspaceSummary): string {
  return workspace.title?.trim() || workspace.name;
}

function firstLine(value: string | null): string | null {
  if (!value) return null;
  const line = value.split("\n")[0]?.trim() ?? "";
  return line.length > 200 ? `${line.slice(0, 197)}…` : line || null;
}

function hasScriptExtension(name: string): boolean {
  const lower = name.toLowerCase();
  return SCRIPT_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

function interpreterFor(path: string): string | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".py")) return "python3";
  if (lower.endsWith(".sh") || lower.endsWith(".bash")) return "bash";
  if (lower.endsWith(".zsh")) return "zsh";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "node";
  if (lower.endsWith(".rb")) return "ruby";
  if (lower.endsWith(".pl")) return "perl";
  if (lower.endsWith(".php")) return "php";
  return null;
}

interface ScriptFileDraft {
  path: string;
  /** Empty when the interpreter is inferred from the file extension. */
  interpreter: string;
  extraArgs: string[];
}

/**
 * Reads a script-file job back into the form. Jobs saved by Browse store the interpreter in
 * `command` and the script path as the first argument; older jobs may store the path in
 * `command` itself.
 */
function scriptFileFromJob(job: { command: string; args: string[] }): ScriptFileDraft | null {
  const first = job.args[0];
  if (first !== undefined) {
    const detected = interpreterFor(first);
    if (detected && job.command.trim() === detected) {
      return { path: first, interpreter: "", extraArgs: job.args.slice(1) };
    }
    return null;
  }
  if (interpreterFor(job.command)) {
    return { path: job.command, interpreter: "", extraArgs: [] };
  }
  return null;
}

/* --------------------------------------------------------------------------------------------
 * Styles
 * ------------------------------------------------------------------------------------------ */

function useStyles(theme: Theme, compact: boolean) {
  return useMemo(
    () =>
      StyleSheet.create({
        screen: { flex: 1, backgroundColor: theme.colors.surface0 },
        header: {
          paddingHorizontal: 16,
          paddingVertical: 12,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
        },
        title: { color: theme.colors.foreground, fontSize: 20, fontWeight: "700", flexShrink: 1 },
        subtitle: { color: theme.colors.foregroundMuted, fontSize: 11, marginTop: 1 },
        updateBanner: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 16,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        body: { flex: 1, flexDirection: compact ? "column" : "row" },
        list: {
          width: compact ? "100%" : 320,
          borderRightWidth: compact ? 0 : 1,
          borderColor: theme.colors.border,
        },
        listCompact: { flex: 1 },
        listScroll: { flexGrow: 1 },
        listFooter: {
          paddingHorizontal: 16,
          paddingVertical: 10,
          borderTopWidth: 1,
          borderColor: theme.colors.border,
          flexDirection: "row",
          gap: 18,
        },
        detailPane: { flex: 1, minWidth: 0 },
        detailScroll: { padding: 20, gap: 22, paddingBottom: 40 },
        row: { flexDirection: "row", alignItems: "center", gap: 8 },
        wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" },
        grow: { flex: 1, minWidth: 0 },
        text: { color: theme.colors.foreground, fontSize: 13 },
        muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
        small: { color: theme.colors.foregroundMuted, fontSize: 11 },
        section: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600",
          letterSpacing: 0.4,
        },
        jobRow: {
          paddingHorizontal: 16,
          paddingVertical: 12,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          gap: 4,
        },
        jobRowActive: { backgroundColor: theme.colors.surface2 },
        jobName: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600", flexShrink: 1 },
        jobMeta: { color: theme.colors.foregroundMuted, fontSize: 11 },
        pill: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
        },
        pillText: { fontSize: 11, fontWeight: "600" },
        dot: { width: 7, height: 7, borderRadius: 4 },
        strip: { flexDirection: "row", gap: 2, height: 6 },
        stripBar: { flex: 1, borderRadius: 2 },
        button: {
          paddingHorizontal: 12,
          paddingVertical: 7,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          alignItems: "center",
        },
        buttonPrimary: {
          paddingHorizontal: 12,
          paddingVertical: 7,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
          alignItems: "center",
        },
        buttonText: { color: theme.colors.foreground, fontSize: 12, fontWeight: "600" },
        buttonPrimaryText: {
          color: theme.colors.accentForeground,
          fontSize: 12,
          fontWeight: "600",
        },
        buttonDisabled: { opacity: 0.4 },
        link: { color: theme.colors.foregroundMuted, fontSize: 12, paddingVertical: 2 },
        danger: { color: theme.colors.statusDanger, fontSize: 12 },
        divider: { height: 1, backgroundColor: theme.colors.border },
        runRow: {
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          gap: 4,
        },
        runHead: { flexDirection: "row", alignItems: "center", gap: 8 },
        runMeta: { color: theme.colors.foregroundMuted, fontSize: 11 },
        details: {
          backgroundColor: theme.colors.surface1,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          padding: 10,
          gap: 6,
        },
        code: { color: theme.colors.foreground, fontFamily: MONO, fontSize: 11 },
        field: { gap: 4 },
        label: { color: theme.colors.foregroundMuted, fontSize: 11 },
        input: {
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          color: theme.colors.foreground,
          backgroundColor: theme.colors.surface0,
          fontSize: 13,
        },
        inputMulti: { minHeight: 58, textAlignVertical: "top" },
        pickerRow: {
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 9,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          backgroundColor: theme.colors.surface0,
        },
        optionRow: {
          paddingVertical: 9,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        choice: {
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        choiceActive: { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent },
        choiceText: { color: theme.colors.foreground, fontSize: 12 },
        choiceActiveText: { color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" },
        empty: { padding: 24, gap: 8 },
        emptyTitle: { color: theme.colors.foreground, fontSize: 16, fontWeight: "600" },
        emptyText: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
        back: { flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 4 },
        badge: {
          minWidth: 18,
          height: 18,
          borderRadius: 9,
          paddingHorizontal: 5,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.statusDanger,
        },
        badgeText: { color: "#fff", fontSize: 11, fontWeight: "600" },
        settingLine: { flexDirection: "row", gap: 10, paddingVertical: 5 },
        settingLabel: { width: 96, color: theme.colors.foregroundMuted, fontSize: 12 },
        settingValue: { flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: 12 },
      }),
    [theme, compact],
  );
}

type Styles = ReturnType<typeof useStyles>;

/* --------------------------------------------------------------------------------------------
 * Small pieces
 * ------------------------------------------------------------------------------------------ */

function Button({
  label,
  onPress,
  primary,
  disabled,
  styles,
  accessibilityLabel,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
  styles: Styles;
  accessibilityLabel?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={[primary ? styles.buttonPrimary : styles.button, disabled ? styles.buttonDisabled : null]}
    >
      <Text style={primary ? styles.buttonPrimaryText : styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

function StatusPill({
  status,
  running,
  theme,
  styles,
}: {
  status: RunStatus | null;
  running?: boolean;
  theme: Theme;
  styles: Styles;
}) {
  const look = statusLook(status, running);
  const color = toneColor(look.tone, theme);
  return (
    <View style={[styles.pill, { borderColor: color }]}>
      <Icon name={look.icon} size={11} color={color} />
      <Text style={[styles.pillText, { color }]}>{look.label}</Text>
    </View>
  );
}

function Strip({ statuses, theme, styles }: { statuses: RunStatus[]; theme: Theme; styles: Styles }) {
  if (statuses.length === 0) return null;
  return (
    <View
      style={styles.strip}
      accessible
      accessibilityRole="image"
      accessibilityLabel={`Last ${statuses.length} runs: ${countsText(countRuns(statuses))}`}
    >
      {statuses.map((status, index) => (
        <View
          key={`${index}-${status}`}
          style={[styles.stripBar, { backgroundColor: toneColor(statusLook(status).tone, theme) }]}
        />
      ))}
    </View>
  );
}

function Choice({
  label,
  active,
  onPress,
  styles,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
  styles: Styles;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={[styles.choice, active ? styles.choiceActive : null]}
    >
      <Text style={active ? styles.choiceActiveText : styles.choiceText}>{label}</Text>
    </Pressable>
  );
}

function SettingLine({ label, value, styles }: { label: string; value: string; styles: Styles }) {
  return (
    <View style={styles.settingLine}>
      <Text style={styles.settingLabel}>{label}</Text>
      <Text style={styles.settingValue}>{value}</Text>
    </View>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
  multiline,
  keyboardType,
  styles,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  multiline?: boolean;
  keyboardType?: "default" | "numeric" | "numbers-and-punctuation";
  styles: Styles;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={styles.muted.color}
        multiline={multiline}
        keyboardType={keyboardType}
        autoCapitalize="none"
        autoCorrect={false}
        style={[styles.input, multiline ? styles.inputMulti : null]}
      />
    </View>
  );
}

/* --------------------------------------------------------------------------------------------
 * Screen
 * ------------------------------------------------------------------------------------------ */

function DoormanScreen({ theme, host, layout, params }: PluginScreenProps) {
  const toast = useToast();
  const styles = useStyles(theme, layout.compact);
  const settings = useSettings(JobsSettings);
  const queryClient = useQueryClient();
  const stateRpc = useRpc(StateRpc);
  const runNowRpc = useRpc(RunNowRpc);
  const clearBadgeRpc = useRpc(ClearBadgeRpc);
  const setupRpc = useRpc(SetupRpc);
  const updateCheckRpc = useRpc(UpdateCheckRpc);
  const updateApplyRpc = useRpc(UpdateApplyRpc);
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [applyingUpdate, setApplyingUpdate] = useState(false);

  const jobs: Job[] = settings.status === "ready" ? settings.values.jobs : [];
  const [selectedId, setSelectedId] = useState<string | null>(params.jobId ?? null);
  const [editing, setEditing] = useState<Job | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const [deleting, setDeleting] = useState<Job | null>(null);
  const [jsonMode, setJsonMode] = useState<"export" | "import" | null>(null);

  useEffect(() => {
    if (params.jobId) setSelectedId(params.jobId);
  }, [params.jobId]);

  const desktopId = selectedId ?? jobs[0]?.id ?? null;
  const focusId = layout.compact ? selectedId : desktopId;
  const selected = focusId ? jobs.find((job) => job.id === focusId) ?? null : null;

  const stateQuery = useQuery({
    queryKey: ["doorman", "state", focusId ?? null],
    queryFn: () => stateRpc({ jobId: focusId ?? undefined, limit: 20 }),
    refetchInterval: 5_000,
  });
  const state = stateQuery.data;
  const runtimeOf = (jobId: string): JobRuntime | undefined =>
    state?.jobs.find((item) => item.jobId === jobId);
  const runtime = focusId ? runtimeOf(focusId) : undefined;
  const runs = state?.recentRuns ?? [];

  const setupQuery = useQuery({
    queryKey: ["doorman", "setup"],
    queryFn: () => setupRpc({}),
    staleTime: 60_000,
  });

  const clearBadge = useMutation({
    mutationFn: () => clearBadgeRpc({}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["doorman"] }),
  });
  useEffect(() => {
    clearBadge.mutate();
    // Opening the screen clears the failure badge once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runNow = useMutation({
    mutationFn: (jobId: string) => runNowRpc({ jobId }),
    onSuccess: (result) => {
      if (!result.started) {
        toast.show(result.reason ?? "Nothing started", { variant: "warning" });
        return;
      }
      toast.show("Run started", { variant: "info" });
      void queryClient.invalidateQueries({ queryKey: ["doorman"] });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error)),
  });

  const checkUpdate = async () => {
    setCheckingUpdate(true);
    try {
      const result = await updateCheckRpc({});
      setUpdate(result);
      if (result.error) {
        toast.error(result.error);
      } else if (result.updateAvailable) {
        toast.show(`Update available: ${shortRevision(result.latestRevision)}`, {
          variant: "info",
        });
      } else {
        toast.show(`Doorman is up to date (${shortRevision(result.currentRevision)})`, {
          variant: "success",
        });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const installUpdate = async () => {
    setApplyingUpdate(true);
    try {
      const result = await updateApplyRpc({});
      if (!result.started) {
        toast.error(result.error ?? "Could not start the update");
        setApplyingUpdate(false);
        return;
      }
      toast.show("Updating Doorman. Paseo will reload the plugin.", { variant: "info" });
      // If no restart follows (for example the remote moved back), let the button recover.
      setTimeout(() => setApplyingUpdate(false), 60_000);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      setApplyingUpdate(false);
    }
  };

  const saveJobs = async (next: Job[]): Promise<boolean> => {
    if (settings.status !== "ready") {
      toast.error("Job settings are not available yet");
      return false;
    }
    // Settings travel as JSON values; Zod optional fields can leave explicit `undefined` keys
    // that the transport rejects as "Invalid input". Serializing first drops them.
    const values = JSON.parse(JSON.stringify({ jobs: next })) as { jobs: Job[] };
    const saved = await settings.save(values, settings.revision);
    if (!saved) {
      toast.error(settings.saveError ?? "Could not save. Another client may have changed the jobs.");
    }
    return saved;
  };

  const setEnabled = async (job: Job, enabled: boolean) => {
    if (await saveJobs(jobs.map((item) => (item.id === job.id ? { ...item, enabled } : item)))) {
      toast.show(enabled ? "Job enabled" : "Job paused", { variant: "success" });
    }
  };

  const removeJob = async (job: Job) => {
    const next = jobs.filter((item) => item.id !== job.id);
    if (await saveJobs(next)) {
      setDeleting(null);
      setSelectedId(next[0]?.id ?? null);
      toast.show("Job deleted", { variant: "success" });
    }
  };

  const saveEdited = async (job: Job) => {
    const exists = jobs.some((item) => item.id === job.id);
    const next = exists ? jobs.map((item) => (item.id === job.id ? job : item)) : [...jobs, job];
    if (await saveJobs(next)) {
      setEditing(null);
      setSelectedId(job.id);
      toast.show(exists ? "Job updated" : "Job created", { variant: "success" });
    }
  };

  const startNew = () => {
    setEditing(defaultJob());
    setEditorKey((key) => key + 1);
  };
  const startEdit = (job: Job) => {
    setEditing({ ...job });
    setEditorKey((key) => key + 1);
  };

  const attention = jobs.filter((job) => (runtimeOf(job.id)?.consecutiveFailures ?? 0) > 0).length;
  const subtitle = `${host.label} · ${jobs.length} job${jobs.length === 1 ? "" : "s"}${
    attention ? ` · ${attention} need attention` : ""
  }`;

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <View style={styles.grow}>
          <Text style={styles.title}>Doorman</Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {subtitle}
          </Text>
        </View>
        <Button
          label={checkingUpdate ? "Checking…" : "Check update"}
          disabled={checkingUpdate}
          onPress={() => void checkUpdate()}
          styles={styles}
        />
        <Button label="New job" primary onPress={startNew} styles={styles} />
      </View>

      {update?.updateAvailable ? (
        <View style={styles.updateBanner}>
          <Text style={styles.text}>
            Update available · {shortRevision(update.currentRevision)} →{" "}
            {shortRevision(update.latestRevision)}
          </Text>
          <View style={styles.grow} />
          <Button
            label={applyingUpdate ? "Updating…" : "Update now"}
            primary
            disabled={applyingUpdate}
            onPress={() => void installUpdate()}
            styles={styles}
          />
          <Pressable accessibilityRole="button" onPress={() => setUpdate(null)}>
            <Text style={styles.link}>Dismiss</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.body}>
        {layout.compact && selected ? null : (
          <View style={[styles.list, layout.compact ? styles.listCompact : null]}>
            <ScrollView contentContainerStyle={styles.listScroll}>
              {settings.status === "loading" ? (
                <View style={styles.empty}>
                  <Text style={styles.muted}>Loading jobs…</Text>
                </View>
              ) : settings.status === "error" || settings.status === "invalid" ? (
                <View style={styles.empty}>
                  <Text style={styles.emptyTitle}>Job settings are unavailable</Text>
                  <Text style={styles.emptyText}>{settings.error}</Text>
                  <Button label="Reset" onPress={() => void settings.reset()} styles={styles} />
                </View>
              ) : jobs.length === 0 ? (
                <View style={styles.empty}>
                  <Text style={styles.emptyTitle}>No jobs yet</Text>
                  <Text style={styles.emptyText}>
                    A job runs your script on a schedule. The script answers with JSON; only when
                    it says launch does Doorman start an agent.
                  </Text>
                  <Button label="New job" primary onPress={startNew} styles={styles} />
                </View>
              ) : (
                jobs.map((job) => (
                  <JobRow
                    key={job.id}
                    job={job}
                    runtime={runtimeOf(job.id)}
                    now={state?.now ?? Date.now()}
                    active={!layout.compact && job.id === focusId}
                    theme={theme}
                    styles={styles}
                    onPress={() => setSelectedId(job.id)}
                  />
                ))
              )}
            </ScrollView>
            <View style={styles.listFooter}>
              <Pressable accessibilityRole="button" onPress={() => setJsonMode("export")}>
                <Text style={styles.link}>Export</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={() => setJsonMode("import")}>
                <Text style={styles.link}>Import</Text>
              </Pressable>
            </View>
          </View>
        )}

        {selected ? (
          <View style={styles.detailPane}>
            <Detail
              job={selected}
              runtime={runtime}
              runs={runs}
              now={state?.now ?? Date.now()}
              theme={theme}
              styles={styles}
              compact={layout.compact}
              running={runNow.isPending}
              onRun={() => runNow.mutate(selected.id)}
              onToggle={() => void setEnabled(selected, !selected.enabled)}
              onEdit={() => startEdit(selected)}
              onDelete={() => setDeleting(selected)}
              onBack={() => setSelectedId(null)}
            />
          </View>
        ) : layout.compact ? null : (
          <View style={styles.detailPane}>
            <View style={styles.empty}>
              <Text style={styles.emptyText}>Select a job to see its status.</Text>
            </View>
          </View>
        )}
      </View>

      <Modal
        title={editing && jobs.some((job) => job.id === editing.id) ? "Edit job" : "New job"}
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        {editing ? (
          <JobForm
            key={editorKey}
            job={editing}
            theme={theme}
            styles={styles}
            profiles={setupQuery.data?.profiles ?? []}
            providers={setupQuery.data?.providers ?? []}
            projects={setupQuery.data?.projects ?? []}
            workspaces={setupQuery.data?.workspaces ?? []}
            home={setupQuery.data?.home ?? ""}
            setupError={setupQuery.data?.errors.join("\n") ?? null}
            onCancel={() => setEditing(null)}
            onSave={(job) => void saveEdited(job)}
          />
        ) : null}
      </Modal>

      <Modal
        title={jsonMode === "export" ? "Export jobs" : "Import jobs"}
        open={jsonMode !== null}
        onOpenChange={(open) => {
          if (!open) setJsonMode(null);
        }}
      >
        {jsonMode ? (
          <JobsJson
            mode={jsonMode}
            jobs={jobs}
            styles={styles}
            onClose={() => setJsonMode(null)}
            onImport={async (next) => {
              if (await saveJobs(next)) {
                setJsonMode(null);
                setSelectedId(next[0]?.id ?? null);
                toast.show("Jobs imported", { variant: "success" });
              }
            }}
          />
        ) : null}
      </Modal>

      <Modal
        title="Delete job"
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
      >
        {deleting ? (
          <Modal.Content>
            <Text style={styles.text}>Delete “{deleting.name}”?</Text>
            <Text style={styles.muted}>
              The job definition is removed from settings. Run history stays on disk.
            </Text>
            <View style={styles.wrap}>
              <Button label="Delete" primary onPress={() => void removeJob(deleting)} styles={styles} />
              <Button label="Cancel" onPress={() => setDeleting(null)} styles={styles} />
            </View>
          </Modal.Content>
        ) : null}
      </Modal>
    </View>
  );
}

/* --------------------------------------------------------------------------------------------
 * List row
 * ------------------------------------------------------------------------------------------ */

function JobRow({
  job,
  runtime,
  now,
  active,
  theme,
  styles,
  onPress,
}: {
  job: Job;
  runtime: JobRuntime | undefined;
  now: number;
  active: boolean;
  theme: Theme;
  styles: Styles;
  onPress: () => void;
}) {
  const reason = firstLine(runtime?.lastReason ?? null);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${job.name}, ${statusLook(runtime?.lastStatus ?? null, runtime?.running).label}`}
      onPress={onPress}
      style={[styles.jobRow, active ? styles.jobRowActive : null]}
    >
      <View style={styles.row}>
        <Text style={styles.jobName} numberOfLines={1}>
          {job.name}
        </Text>
        <View style={styles.grow} />
        {job.enabled ? null : <Text style={styles.small}>Paused</Text>}
        <StatusPill status={runtime?.lastStatus ?? null} running={runtime?.running} theme={theme} styles={styles} />
      </View>
      <Text style={styles.jobMeta} numberOfLines={1}>
        {job.mode === "agent" ? "agent · " : ""}
        {scheduleText(job)} · {nextText(runtime?.nextRunAt ?? null, now)}
      </Text>
      <Text style={styles.jobMeta} numberOfLines={1}>
        {reason ?? lastText(runtime?.lastRunAt ?? null, now)}
      </Text>
    </Pressable>
  );
}

/* --------------------------------------------------------------------------------------------
 * Detail
 * ------------------------------------------------------------------------------------------ */

function Detail({
  job,
  runtime,
  runs,
  now,
  theme,
  styles,
  compact,
  running,
  onRun,
  onToggle,
  onEdit,
  onDelete,
  onBack,
}: {
  job: Job;
  runtime: JobRuntime | undefined;
  runs: RunRecord[];
  now: number;
  theme: Theme;
  styles: Styles;
  compact: boolean;
  running: boolean;
  onRun: () => void;
  onToggle: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onBack: () => void;
}) {
  const statuses = runtime?.recentStatuses ?? [];
  const counts = countRuns(statuses);
  const reason = firstLine(runtime?.lastReason ?? null);
  const duration =
    runtime?.lastDurationMs !== null && runtime?.lastDurationMs !== undefined
      ? formatDuration(runtime.lastDurationMs)
      : null;

  return (
    <ScrollView contentContainerStyle={styles.detailScroll}>
      {compact ? (
        <Pressable accessibilityRole="button" onPress={onBack} style={styles.back}>
          <Text style={styles.muted}>‹ Jobs</Text>
        </Pressable>
      ) : null}

      <View style={{ gap: 6 }}>
        <View style={styles.row}>
          <Text style={styles.title} numberOfLines={1}>
            {job.name}
          </Text>
          <View style={styles.grow} />
          <StatusPill status={runtime?.lastStatus ?? null} running={runtime?.running} theme={theme} styles={styles} />
        </View>
        <Text style={styles.muted}>
          {scheduleText(job)} · {nextText(runtime?.nextRunAt ?? null, now)}
          {job.enabled ? "" : " · paused"}
        </Text>
        <Text style={styles.muted}>
          {runtime?.lastRunAt ? `${lastText(runtime.lastRunAt, now)}${duration ? ` · ${duration}` : ""}` : "Never run"}
          {runtime && runtime.consecutiveFailures > 1
            ? ` · ${runtime.consecutiveFailures} failures in a row`
            : ""}
        </Text>
        {reason ? <Text style={styles.text}>{reason}</Text> : null}
      </View>

      <View style={styles.wrap}>
        <Button
          label={runtime?.running ? "Running…" : "Run now"}
          primary
          disabled={running || Boolean(runtime?.running)}
          onPress={onRun}
          styles={styles}
        />
        <Button label={job.enabled ? "Pause" : "Enable"} onPress={onToggle} styles={styles} />
        <Button label="Edit" onPress={onEdit} styles={styles} />
        <Pressable accessibilityRole="button" onPress={onDelete} style={styles.link}>
          <Text style={styles.danger}>Delete</Text>
        </Pressable>
      </View>

      <View style={{ gap: 8 }}>
        <View style={styles.row}>
          <Text style={styles.section}>RECENT RUNS</Text>
          <View style={styles.grow} />
          <Text style={styles.small}>{statuses.length ? countsText(counts) : "none"}</Text>
        </View>
        <Strip statuses={statuses} theme={theme} styles={styles} />
        {runs.length === 0 ? (
          <Text style={styles.muted}>No runs yet. Press “Run now” or wait for the schedule.</Text>
        ) : (
          runs
            .slice()
            .reverse()
            .map((run) => <RunRow key={run.runId} run={run} now={now} theme={theme} styles={styles} />)
        )}
      </View>

      <View style={{ gap: 2 }}>
        <Text style={styles.section}>SETUP</Text>
        {job.mode === "agent" ? (
          <SettingLine label="Prompt" value={job.agentPrompt} styles={styles} />
        ) : (
          <SettingLine label="Script" value={[job.command, ...job.args].join(" ")} styles={styles} />
        )}
        {job.mode === "script" && job.agentPrompt ? (
          <SettingLine label="Prompt · optional" value={job.agentPrompt} styles={styles} />
        ) : null}
        <SettingLine label="Runs in" value={job.cwd || "daemon working directory"} styles={styles} />
        <SettingLine label="Window" value={windowText(job.window)} styles={styles} />
        {job.target.kind !== "agent" ? (
          <SettingLine
            label="Workspace"
            value={job.workspaceId ? job.workspaceName || job.workspaceId : "Auto (Paseo picks one per new agent)"}
            styles={styles}
          />
        ) : null}
        <SettingLine label="Agent" value={targetText(job)} styles={styles} />
        <SettingLine label="Timeout" value={formatDuration(job.timeoutMs)} styles={styles} />
        {(job.schedule.kind === "cron" || job.window) && job.timeZone ? (
          <SettingLine label="Time zone" value={job.timeZone} styles={styles} />
        ) : null}
      </View>
    </ScrollView>
  );
}

function RunRow({
  run,
  now,
  theme,
  styles,
}: {
  run: RunRecord;
  now: number;
  theme: Theme;
  styles: Styles;
}) {
  const [open, setOpen] = useState(false);
  const look = statusLook(run.status);
  const duration = run.finishedAt === null ? now - run.startedAt : run.finishedAt - run.startedAt;
  return (
    <View style={styles.runRow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${look.label}, ${new Date(run.startedAt).toLocaleString()}`}
        onPress={() => setOpen((value) => !value)}
      >
        <View style={styles.runHead}>
          <Icon name={look.icon} size={13} color={toneColor(look.tone, theme)} />
          <Text style={styles.text}>{look.label}</Text>
          <Text style={styles.runMeta} numberOfLines={1}>
            {new Date(run.startedAt).toLocaleTimeString()} · {formatDuration(duration)}
            {run.exitCode !== null ? ` · exit ${run.exitCode}` : ""}
            {run.trigger === "manual" ? " · manual" : ""}
          </Text>
          <View style={styles.grow} />
          <Text style={styles.runMeta}>{open ? "less" : "details"}</Text>
        </View>
        {run.reason && !open ? (
          <Text style={styles.runMeta} numberOfLines={1}>
            {run.reason}
          </Text>
        ) : null}
      </Pressable>
      {open ? (
        <View style={styles.details}>
          {run.reason ? <Text style={styles.muted}>{run.reason}</Text> : null}
          {run.error ? <Text style={styles.muted}>error: {run.error}</Text> : null}
          {run.agentId ? <Text style={styles.muted}>agent: {run.agentId}</Text> : null}
          {run.promptTruncated ? <Text style={styles.muted}>prompt cut to 8 KB</Text> : null}
          {run.prompt ? (
            <View style={{ gap: 2 }}>
              <Text style={styles.section}>PROMPT</Text>
              <Text style={styles.code}>{run.prompt}</Text>
            </View>
          ) : null}
          {run.stdoutTail ? (
            <View style={{ gap: 2 }}>
              <Text style={styles.section}>STDOUT</Text>
              <Text style={styles.code}>{run.stdoutTail}</Text>
            </View>
          ) : null}
          {run.stderrTail ? (
            <View style={{ gap: 2 }}>
              <Text style={styles.section}>STDERR</Text>
              <Text style={styles.code}>{run.stderrTail}</Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/* --------------------------------------------------------------------------------------------
 * Form
 * ------------------------------------------------------------------------------------------ */

const REPEAT_PRESETS = [
  { label: "15 min", minutes: 15 },
  { label: "30 min", minutes: 30 },
  { label: "1 hour", minutes: 60 },
  { label: "6 hours", minutes: 360 },
  { label: "24 hours", minutes: 1_440 },
];

const CRON_PRESETS = [
  { label: "Every 15 min", expression: "*/15 * * * *" },
  { label: "Hourly", expression: "0 * * * *" },
  { label: "Daily 09:00", expression: "0 9 * * *" },
  { label: "Weekdays 09:00", expression: "0 9 * * 1-5" },
];

function defaultJob(): Job {
  return {
    id: newJobId(),
    name: "",
    enabled: true,
    mode: "script",
    schedule: { kind: "every", everyMs: 1_800_000 },
    window: null,
    command: "",
    args: [],
    agentPrompt: "",
    agentTitle: "",
    cwd: "",
    workspaceId: null,
    workspaceName: null,
    env: {},
    timeoutMs: 300_000,
    target: { kind: "new", provider: "pi" },
    timeZone: "",
    archivePrevious: false,
    archiveOnFinish: true,
  };
}

function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) continue;
    env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
  return env;
}

function envText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

type FormView = "form" | "script" | "project" | "workspace" | "profile";

function JobForm({
  job,
  theme,
  styles,
  profiles,
  providers,
  projects,
  workspaces,
  home,
  setupError,
  onCancel,
  onSave,
}: {
  job: Job;
  theme: Theme;
  styles: Styles;
  profiles: ProfileSummary[];
  providers: ProviderSummary[];
  projects: ProjectSummary[];
  workspaces: WorkspaceSummary[];
  home: string;
  setupError: string | null;
  onCancel: () => void;
  onSave: (job: Job) => void;
}) {
  const browseRpc = useRpc(BrowseRpc);
  const [draft, setDraft] = useState<Job>(job);
  const initialScript = scriptFileFromJob(job);
  const [scriptMode, setScriptMode] = useState<"file" | "command">(
    initialScript || (!job.command.trim() && job.args.length === 0) ? "file" : "command",
  );
  const [scriptPath, setScriptPath] = useState(initialScript?.path ?? "");
  const [scriptInterpreter, setScriptInterpreter] = useState(initialScript?.interpreter ?? "");
  const [commandText, setCommandText] = useState(job.command);
  const [argsText, setArgsText] = useState(
    (initialScript ? initialScript.extraArgs : job.args).join("\n"),
  );
  const [envValue, setEnvValue] = useState(envText(job.env));
  const [repeatText, setRepeatText] = useState(
    job.schedule.kind === "every" ? String(Math.round(job.schedule.everyMs / 60_000)) : "30",
  );
  const [windowEnabled, setWindowEnabled] = useState(job.window !== null);
  const [windowStartText, setWindowStartText] = useState(
    job.window ? clockText(job.window.startMinute) : "06:00",
  );
  const [windowEndText, setWindowEndText] = useState(
    job.window ? clockText(job.window.endMinute) : "23:00",
  );
  const [advanced, setAdvanced] = useState(
    Boolean(job.cwd || Object.keys(job.env).length || job.timeZone),
  );
  const [view, setView] = useState<FormView>("form");
  const [error, setError] = useState<string | null>(null);
  const [browse, setBrowse] = useState<BrowseResult | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [pathText, setPathText] = useState(job.cwd || home);
  const [onlyScripts, setOnlyScripts] = useState(true);
  const [agentSearch, setAgentSearch] = useState("");
  const [agentFilter, setAgentFilter] = useState<string>("all");
  const [workspaceSearch, setWorkspaceSearch] = useState("");

  const patch = (value: Partial<Job>) => setDraft((current) => ({ ...current, ...value }));

  const openScriptPicker = async () => {
    setView("script");
    setPathText(draft.cwd || home);
    setBrowseLoading(true);
    try {
      setBrowse(await browseRpc({ path: draft.cwd || home }));
    } catch (browseError) {
      setBrowse({
        path: draft.cwd || home,
        parent: null,
        entries: [],
        error: browseError instanceof Error ? browseError.message : String(browseError),
      });
    } finally {
      setBrowseLoading(false);
    }
  };

  const loadPath = async (path: string) => {
    setPathText(path);
    setBrowseLoading(true);
    try {
      setBrowse(await browseRpc({ path }));
    } catch (browseError) {
      setBrowse({
        path,
        parent: null,
        entries: [],
        error: browseError instanceof Error ? browseError.message : String(browseError),
      });
    } finally {
      setBrowseLoading(false);
    }
  };

  const chooseScript = (path: string) => {
    setScriptMode("file");
    setScriptPath(path);
    setScriptInterpreter("");
    setView("form");
  };

  const switchScriptMode = (mode: "file" | "command") => {
    if (mode === "command" && scriptMode === "file") {
      setCommandText(
        scriptInterpreter.trim() || interpreterFor(scriptPath) || scriptPath || commandText,
      );
    }
    if (mode === "file" && scriptMode === "command" && !scriptPath && interpreterFor(commandText)) {
      setScriptPath(commandText);
    }
    setScriptMode(mode);
  };

  const selectedProfileId = isModelTarget(draft.target) ? draft.target.profileId : undefined;
  const currentProfile = selectedProfileId
    ? profiles.find((profile) => profile.id === selectedProfileId) ?? null
    : null;
  const currentTarget = isModelTarget(draft.target) ? draft.target : null;
  const managedDraft = draft.target.kind === "managed" ? draft.target : null;
  const currentProvider = currentTarget?.provider
    ? providers.find((provider) => provider.id === currentTarget.provider) ?? null
    : null;
  const currentModel =
    currentProvider && currentTarget?.model
      ? currentProvider.models.find((model) => model.id === currentTarget.model) ?? null
      : null;
  const currentTargetLabel = currentProfile
    ? currentProfile.name
    : currentTarget?.provider
      ? `${currentProvider?.label ?? currentTarget.provider}${
          currentTarget.model ? ` / ${currentModel?.label ?? currentTarget.model}` : ""
        }`
      : "Choose an agent";
  const currentTargetDetail = currentProfile
    ? `${currentProfile.provider}${currentProfile.model ? `/${currentProfile.model}` : ""}`
    : currentModel
      ? `${currentProvider?.id ?? currentTarget?.provider}/${currentModel.id}`
      : currentTarget?.provider
        ? "Pick a model, or type provider/model below"
        : "Use a saved profile or pick a model";
  const currentProject = projects.find((project) => project.path === draft.cwd) ?? null;

  const chooseProject = (project: ProjectSummary) => {
    patch({ cwd: project.path });
    setPathText(project.path);
    setView("form");
  };

  const currentWorkspace =
    draft.workspaceId !== null ? workspaces.find((workspace) => workspace.id === draft.workspaceId) ?? null : null;
  const chooseWorkspace = (workspace: WorkspaceSummary | null) => {
    patch({
      workspaceId: workspace ? workspace.id : null,
      workspaceName: workspace ? workspaceLabel(workspace) : null,
    });
    setView("form");
  };

  const chooseProfile = (profile: ProfileSummary | null) => {
    if (!isModelTarget(draft.target)) return;
    setDraft((current) => {
      if (!isModelTarget(current.target)) return current;
      return {
        ...current,
        target: profile
          ? {
              ...current.target,
              profileId: profile.id,
              profileName: profile.name,
              provider: profile.provider,
              model: profile.model ?? undefined,
            }
          : { ...current.target, profileId: undefined, profileName: undefined },
      };
    });
    setView("form");
  };

  const chooseModel = (provider: ProviderSummary, model: ProviderModelSummary) => {
    if (!isModelTarget(draft.target)) return;
    setDraft((current) => {
      if (!isModelTarget(current.target)) return current;
      return {
        ...current,
        target: {
          ...current.target,
          profileId: undefined,
          profileName: undefined,
          provider: provider.id,
          model: model.id,
        },
      };
    });
    setView("form");
  };

  const patchTarget = (
    value: Partial<
      Pick<Extract<JobTarget, { kind: "new" }>, "profileId" | "profileName" | "provider" | "model" | "cwd">
    >,
  ) => {
    setDraft((current) =>
      isModelTarget(current.target)
        ? { ...current, target: { ...current.target, ...value } }
        : current,
    );
  };

  const patchManaged = (
    value: Partial<Pick<ManagedTarget, "maxAgeMs" | "rotateAtContextPercent">>,
  ) => {
    setDraft((current) =>
      current.target.kind === "managed"
        ? { ...current, target: { ...current.target, ...value } }
        : current,
    );
  };

  const patchAgentId = (id: string) => {
    setDraft((current) =>
      current.target.kind === "agent"
        ? { ...current, target: { kind: "agent", id } }
        : current,
    );
  };

  const submit = () => {
    let schedule: Job["schedule"];
    if (draft.schedule.kind === "every") {
      const minutes = Number(repeatText);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        setError("Repeat needs a positive number of minutes");
        return;
      }
      schedule = { kind: "every", everyMs: Math.max(1_000, Math.round(minutes * 60_000)) };
    } else {
      const expression = draft.schedule.expression.trim();
      const fields = expression.split(/\s+/u);
      if (fields.length !== 5 || !/^[0-9*/,\-\s]+$/u.test(expression)) {
        setError("Cron needs 5 fields: minute hour day month weekday");
        return;
      }
      schedule = { kind: "cron", expression };
    }

    let window: DailyWindow | null = null;
    if (windowEnabled) {
      const startMinute = parseClock(windowStartText);
      const endMinute = parseClock(windowEndText);
      if (startMinute === null || endMinute === null) {
        setError("Use 24-hour times like 06:00 and 23:00");
        return;
      }
      if (startMinute === endMinute) {
        setError("The window start and end must differ");
        return;
      }
      window = { startMinute, endMinute };
    }

    const extraArgs = argsText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    let command = draft.command.trim();
    let args = draft.args;
    if (draft.mode === "script") {
      if (scriptMode === "file") {
        const path = scriptPath.trim();
        if (!path) {
          setError("Choose a script file or enter its path");
          return;
        }
        const interpreter = scriptInterpreter.trim() || interpreterFor(path) || "";
        if (interpreter) {
          command = interpreter;
          args = [path, ...extraArgs];
        } else {
          command = path;
          args = extraArgs;
        }
      } else {
        command = commandText.trim();
        args = extraArgs;
      }
    }
    let target: JobTarget = draft.target;
    if (target.kind === "agent") {
      if (!target.id.trim()) {
        setError("Enter the id of the agent to message");
        return;
      }
      target = { kind: "agent", id: target.id.trim() };
    } else {
      if (!target.profileId && !target.provider.trim()) {
        setError("Choose a Paseo profile or enter a provider");
        return;
      }
      target = {
        ...target,
        provider: target.provider.trim(),
        model: target.model?.trim() || undefined,
        cwd: target.cwd?.trim() || undefined,
      };
    }

    const next: Job = {
      ...draft,
      name: draft.name.trim() || "Untitled job",
      command,
      args,
      agentPrompt: draft.agentPrompt.trim(),
      agentTitle: draft.agentTitle.trim(),
      env: parseEnv(envValue),
      cwd: draft.cwd.trim(),
      timeZone: draft.timeZone.trim(),
      workspaceId: draft.workspaceId ?? null,
      workspaceName: draft.workspaceId ? draft.workspaceName ?? draft.workspaceId : null,
      schedule,
      window,
      target,
    };
    if (next.mode === "script" && !next.command) {
      setError("Choose a script or enter a command");
      return;
    }
    if (next.mode === "agent" && !next.agentPrompt) {
      setError("Write the prompt the agent should receive");
      return;
    }
    const parsed = JobSchema.safeParse(next);
    if (!parsed.success) {
      setError(parsed.error.issues.map((issue) => issue.message).join("; "));
      return;
    }
    setError(null);
    onSave(parsed.data);
  };

  if (view === "script") {
    const entries = (browse?.entries ?? []).filter((entry) => {
      if (entry.kind === "dir") return true;
      if (!onlyScripts) return true;
      return hasScriptExtension(entry.name) || entry.executable;
    });
    return (
      <Modal.Content>
        <View style={styles.row}>
          <Pressable accessibilityRole="button" onPress={() => setView("form")} style={styles.back}>
            <Text style={styles.muted}>‹ Back</Text>
          </Pressable>
          <View style={styles.grow} />
          <Choice label="Scripts only" active={onlyScripts} onPress={() => setOnlyScripts(true)} styles={styles} />
          <Choice label="All files" active={!onlyScripts} onPress={() => setOnlyScripts(false)} styles={styles} />
        </View>
        <Text style={styles.muted}>{browse?.path ?? pathText}</Text>
        <View style={styles.row}>
          <TextInput
            value={pathText}
            onChangeText={setPathText}
            onSubmitEditing={() => void loadPath(pathText)}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="/path/to/script"
            placeholderTextColor={styles.muted.color}
            style={[styles.input, styles.grow]}
          />
          <Button label="Open" onPress={() => void loadPath(pathText)} styles={styles} />
        </View>
        {browse?.parent ? (
          <Pressable accessibilityRole="button" onPress={() => void loadPath(browse.parent!)}>
            <Text style={styles.muted}>↑ {browse.parent}</Text>
          </Pressable>
        ) : null}
        {browseLoading ? <Text style={styles.muted}>Loading…</Text> : null}
        {browse?.error ? <Text style={styles.danger}>{browse.error}</Text> : null}
        <View>
          {entries.map((entry) => (
            <Pressable
              key={entry.path}
              accessibilityRole="button"
              onPress={() => {
                if (entry.kind === "dir") void loadPath(entry.path);
                else chooseScript(entry.path);
              }}
              style={{ paddingVertical: 10, borderBottomWidth: 1, borderColor: theme.colors.border }}
            >
              <View style={styles.row}>
                <Icon
                  name={entry.kind === "dir" ? "Folder" : "FileCode"}
                  size={14}
                  color={entry.kind === "dir" ? theme.colors.accent : theme.colors.foregroundMuted}
                />
                <Text style={styles.text} numberOfLines={1}>
                  {entry.name}
                </Text>
                <View style={styles.grow} />
                {entry.kind === "file" ? (
                  <Text style={styles.small}>{entry.executable ? "executable" : ""}</Text>
                ) : null}
              </View>
            </Pressable>
          ))}
        </View>
        <Text style={styles.small}>
          Choosing a file fills the Script path and picks its interpreter. Extra arguments stay
          in Arguments.
        </Text>
      </Modal.Content>
    );
  }

  if (view === "project") {
    return (
      <Modal.Content>
        <Pressable accessibilityRole="button" onPress={() => setView("form")} style={styles.back}>
          <Text style={styles.muted}>‹ Back</Text>
        </Pressable>
        <Text style={styles.section}>RUN IN PROJECT</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            patch({ cwd: "" });
            setView("form");
          }}
          style={{ paddingVertical: 10, borderBottomWidth: 1, borderColor: theme.colors.border }}
        >
          <Text style={styles.text}>Daemon directory</Text>
          <Text style={styles.small}>Use the daemon's working directory</Text>
        </Pressable>
        {projects.map((project) => (
          <Pressable
            key={project.id}
            accessibilityRole="button"
            onPress={() => chooseProject(project)}
            style={{ paddingVertical: 10, borderBottomWidth: 1, borderColor: theme.colors.border }}
          >
            <View style={styles.row}>
              <Icon name="FolderGit2" size={14} color={theme.colors.foregroundMuted} />
              <Text style={styles.text}>{project.name}</Text>
              <View style={styles.grow} />
              {project.path === draft.cwd ? <Text style={styles.small}>selected</Text> : null}
            </View>
            <Text style={styles.small}>{project.path}</Text>
          </Pressable>
        ))}
        {projects.length === 0 ? <Text style={styles.muted}>No projects on this host.</Text> : null}
      </Modal.Content>
    );
  }

  if (view === "workspace") {
    const query = workspaceSearch.trim().toLowerCase();
    const visibleWorkspaces = workspaces.filter(
      (workspace) =>
        query === "" ||
        [workspaceLabel(workspace), workspace.name, workspace.directory, workspace.projectName].some(
          (value) => value?.toLowerCase().includes(query),
        ),
    );
    return (
      <Modal.Content>
        <Pressable accessibilityRole="button" onPress={() => setView("form")} style={styles.back}>
          <Text style={styles.muted}>‹ Back</Text>
        </Pressable>
        <Text style={styles.section}>WORKSPACE</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => chooseWorkspace(null)}
          style={{ paddingVertical: 10, borderBottomWidth: 1, borderColor: theme.colors.border }}
        >
          <View style={styles.row}>
            <Text style={styles.text}>Auto</Text>
            <View style={styles.grow} />
            {draft.workspaceId === null ? <Text style={styles.small}>selected</Text> : null}
          </View>
          <Text style={styles.small}>
            Paseo picks a workspace per new agent (previous behaviour)
          </Text>
        </Pressable>
        <TextInput
          value={workspaceSearch}
          onChangeText={setWorkspaceSearch}
          placeholder="Search workspaces…"
          placeholderTextColor={styles.muted.color}
          autoCapitalize="none"
          autoCorrect={false}
          style={styles.input}
        />
        {visibleWorkspaces.map((workspace) => (
          <Pressable
            key={workspace.id}
            accessibilityRole="button"
            onPress={() => chooseWorkspace(workspace)}
            style={{ paddingVertical: 10, borderBottomWidth: 1, borderColor: theme.colors.border }}
          >
            <View style={styles.row}>
              <Icon name="FolderGit2" size={14} color={theme.colors.foregroundMuted} />
              <Text style={styles.text} numberOfLines={1}>
                {workspaceLabel(workspace)}
              </Text>
              <View style={styles.grow} />
              {workspace.id === draft.workspaceId ? (
                <Text style={styles.small}>selected</Text>
              ) : null}
            </View>
            <Text style={styles.small} numberOfLines={1}>
              {workspace.projectName}
              {workspace.directory ? ` · ${workspace.directory}` : ""}
            </Text>
          </Pressable>
        ))}
        {workspaces.length === 0 ? (
          <Text style={styles.muted}>No workspaces on this host.</Text>
        ) : null}
        {workspaces.length > 0 && visibleWorkspaces.length === 0 ? (
          <Text style={styles.muted}>No workspaces match “{workspaceSearch}”.</Text>
        ) : null}
      </Modal.Content>
    );
  }

  if (view === "profile") {
    const query = agentSearch.trim().toLowerCase();
    const matches = (...values: Array<string | null | undefined>) =>
      query === "" || values.some((value) => value?.toLowerCase().includes(query));
    const visibleProfiles = profiles.filter((profile) =>
      matches(profile.name, profile.provider, profile.model),
    );
    const providerRows = providers
      .filter((provider) => agentFilter === "all" || agentFilter === provider.id)
      .map((provider) => ({
        provider,
        models: provider.models.filter((model) =>
          matches(provider.label, model.id, model.label, model.description),
        ),
      }))
      .filter((row) => row.models.length > 0);
    const showProfiles = agentFilter === "all" || agentFilter === "profiles";
    const modelLimit = query ? 60 : 12;

    return (
      <Modal.Content>
        <Pressable accessibilityRole="button" onPress={() => setView("form")} style={styles.back}>
          <Text style={styles.muted}>‹ Back</Text>
        </Pressable>
        <TextInput
          value={agentSearch}
          onChangeText={setAgentSearch}
          placeholder="Search models and profiles…"
          placeholderTextColor={styles.muted.color}
          autoCapitalize="none"
          autoCorrect={false}
          style={styles.input}
        />
        <View style={styles.wrap}>
          <Choice
            label="All"
            active={agentFilter === "all"}
            onPress={() => setAgentFilter("all")}
            styles={styles}
          />
          <Choice
            label="Profiles"
            active={agentFilter === "profiles"}
            onPress={() => setAgentFilter("profiles")}
            styles={styles}
          />
          {providers.map((provider) => (
            <Choice
              key={provider.id}
              label={provider.label}
              active={agentFilter === provider.id}
              onPress={() => setAgentFilter(provider.id)}
              styles={styles}
            />
          ))}
        </View>

        {showProfiles ? (
          <>
            <Text style={styles.section}>PROFILES</Text>
            {visibleProfiles.map((profile) => (
              <Pressable
                key={profile.id}
                accessibilityRole="button"
                onPress={() => chooseProfile(profile)}
                style={styles.optionRow}
              >
                <View style={styles.grow}>
                  <Text style={styles.text}>{profile.name}</Text>
                  <Text style={styles.small} numberOfLines={1}>
                    {profile.provider}
                    {profile.model ? `/${profile.model}` : ""}
                  </Text>
                </View>
                {profile.id === currentProfile?.id ? (
                  <Text style={styles.small}>selected</Text>
                ) : null}
              </Pressable>
            ))}
            {visibleProfiles.length === 0 ? (
              <Text style={styles.muted}>No saved profiles match “{agentSearch}”.</Text>
            ) : null}
          </>
        ) : null}

        {providerRows.map(({ provider, models }) => {
          const shown = models.slice(0, modelLimit);
          return (
            <View key={provider.id} style={{ gap: 2 }}>
              <Text style={styles.section}>{provider.label.toUpperCase()}</Text>
              {provider.description && !query ? (
                <Text style={styles.small}>{provider.description}</Text>
              ) : null}
              {shown.map((model) => {
                const selected =
                  !currentProfile &&
                  currentTarget?.provider === provider.id &&
                  currentTarget?.model === model.id;
                return (
                  <Pressable
                    key={model.id}
                    accessibilityRole="button"
                    onPress={() => chooseModel(provider, model)}
                    style={styles.optionRow}
                  >
                    <View style={styles.grow}>
                      <View style={styles.row}>
                        <Text style={styles.text} numberOfLines={1}>
                          {model.label}
                        </Text>
                        {model.isDefault ? <Text style={styles.small}>default</Text> : null}
                        {model.legacy ? <Text style={styles.small}>legacy</Text> : null}
                      </View>
                      <Text style={styles.small} numberOfLines={1}>
                        {provider.id}/{model.id}
                        {model.description ? ` · ${model.description}` : ""}
                      </Text>
                    </View>
                    {selected ? <Text style={styles.small}>selected</Text> : null}
                  </Pressable>
                );
              })}
              {models.length > shown.length ? (
                <Text style={styles.small}>
                  {models.length - shown.length} more {provider.label} models — search to narrow.
                </Text>
              ) : null}
            </View>
          );
        })}

        {providers.length === 0 ? (
          <Text style={styles.muted}>
            No Paseo models are available on this host. Use a custom provider below.
          </Text>
        ) : null}
        {query && visibleProfiles.length === 0 && providerRows.length === 0 ? (
          <Text style={styles.muted}>No models or profiles match “{agentSearch}”.</Text>
        ) : null}

        <Pressable
          accessibilityRole="button"
          onPress={() => chooseProfile(null)}
          style={styles.optionRow}
        >
          <View style={styles.grow}>
            <Text style={styles.text}>Custom provider</Text>
            <Text style={styles.small}>Type a provider or provider/model yourself</Text>
          </View>
        </Pressable>
        {profiles.length === 0 ? (
          <Text style={styles.muted}>
            No saved agent profiles on this host. Create one in Paseo's settings, or pick a model
            above.
          </Text>
        ) : null}
      </Modal.Content>
    );
  }

  const repeatActive = draft.schedule.kind === "every";
  return (
    <Modal.Content>
      <Field
        label="Name"
        value={draft.name}
        onChange={(name) => patch({ name })}
        placeholder="Inbox triage"
        styles={styles}
      />

      <View style={styles.field}>
        <Text style={styles.label}>On each run</Text>
        <View style={styles.wrap}>
          <Choice
            label="Run a script (gate)"
            active={draft.mode === "script"}
            onPress={() => patch({ mode: "script" })}
            styles={styles}
          />
          <Choice
            label="Start an agent"
            active={draft.mode === "agent"}
            onPress={() => patch({ mode: "agent" })}
            styles={styles}
          />
        </View>
        <Text style={styles.small}>
          {draft.mode === "script"
            ? "The script decides. Only launch: true starts an agent."
            : "No script: the schedule sends this prompt to the agent directly."}
        </Text>
      </View>

      <View style={styles.field}>
        <Text style={styles.label}>Project</Text>
        <Pressable accessibilityRole="button" onPress={() => setView("project")} style={styles.pickerRow}>
          <Icon name="FolderGit2" size={14} color={theme.colors.foregroundMuted} />
          <View style={styles.grow}>
            <Text style={styles.text} numberOfLines={1}>
              {currentProject?.name ?? "Daemon directory"}
            </Text>
            <Text style={styles.small} numberOfLines={1}>
              {draft.cwd || "the daemon's working directory"}
            </Text>
          </View>
          <Text style={styles.small}>Change</Text>
        </Pressable>
      </View>

      {draft.target.kind !== "agent" ? (
        <View style={styles.field}>
          <Text style={styles.label}>Workspace</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setView("workspace")}
            style={styles.pickerRow}
          >
            <Icon name="FolderGit2" size={14} color={theme.colors.foregroundMuted} />
            <View style={styles.grow}>
              <Text style={styles.text} numberOfLines={1}>
                {currentWorkspace
                  ? workspaceLabel(currentWorkspace)
                  : draft.workspaceId
                    ? draft.workspaceName || draft.workspaceId
                    : "Auto"}
              </Text>
              <Text style={styles.small} numberOfLines={1}>
                {draft.workspaceId
                  ? currentWorkspace?.directory ||
                    currentWorkspace?.projectName ||
                    "all agents of this job stay in this workspace"
                  : "Paseo picks a workspace per new agent"}
              </Text>
            </View>
            <Text style={styles.small}>Change</Text>
          </Pressable>
          <Text style={styles.small}>
            {draft.workspaceId
              ? "New and managed agents are created inside this workspace. When a managed agent expires, the next one replaces it in the same workspace."
              : "Choose a workspace to keep every agent of this job together. Jobs saved before this option stay on Auto."}
          </Text>
        </View>
      ) : null}

      {draft.mode === "script" ? (
        <View style={styles.field}>
          <Text style={styles.label}>Script</Text>
          <View style={styles.wrap}>
            <Choice
              label="Script file"
              active={scriptMode === "file"}
              onPress={() => switchScriptMode("file")}
              styles={styles}
            />
            <Choice
              label="Command"
              active={scriptMode === "command"}
              onPress={() => switchScriptMode("command")}
              styles={styles}
            />
          </View>
          {scriptMode === "file" ? (
            <>
              <View style={styles.row}>
                <TextInput
                  value={scriptPath}
                  onChangeText={setScriptPath}
                  placeholder="/path/to/script.py"
                  placeholderTextColor={styles.muted.color}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[styles.input, styles.grow]}
                />
                <Button label="Browse" onPress={() => void openScriptPicker()} styles={styles} />
              </View>
              <Field
                label="Arguments · optional, one per line"
                value={argsText}
                onChange={setArgsText}
                placeholder="--flag"
                multiline
                styles={styles}
              />
              <Field
                label="Interpreter · optional, inferred from the file"
                value={scriptInterpreter}
                onChange={setScriptInterpreter}
                placeholder={
                  scriptPath
                    ? interpreterFor(scriptPath) ?? "run the file directly"
                    : "python3"
                }
                styles={styles}
              />
              <Text style={styles.small}>
                The script path stays in Script; Arguments holds only extra flags. A .py, .sh,
                .js or .rb file picks its interpreter automatically.
              </Text>
            </>
          ) : (
            <>
              <TextInput
                value={commandText}
                onChangeText={setCommandText}
                placeholder="/path/to/script.py or python3"
                placeholderTextColor={styles.muted.color}
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.input}
              />
              <Field
                label="Arguments · one per line"
                value={argsText}
                onChange={setArgsText}
                placeholder="--flag"
                multiline
                styles={styles}
              />
              <Text style={styles.small}>
                The command and its arguments are executed directly, without a shell.
              </Text>
            </>
          )}
          <Field
            label="Prompt · optional"
            value={draft.agentPrompt}
            onChange={(agentPrompt) => patch({ agentPrompt })}
            placeholder="Used when the script's JSON has no prompt"
            multiline
            styles={styles}
          />
          <Text style={styles.small}>
            Print {'{"launch": true}'} to start an agent. The prompt comes from this field, from the
            script's JSON, or both — this field's text is placed first.
          </Text>
        </View>
      ) : (
        <View style={styles.field}>
          <Field
            label="Prompt"
            value={draft.agentPrompt}
            onChange={(agentPrompt) => patch({ agentPrompt })}
            placeholder="What should the agent do?"
            multiline
            styles={styles}
          />
          <Field
            label="Agent title · optional"
            value={draft.agentTitle}
            onChange={(agentTitle) => patch({ agentTitle })}
            placeholder="defaults to the job name"
            styles={styles}
          />
        </View>
      )}

      <View style={styles.field}>
        <Text style={styles.label}>Schedule</Text>
        <View style={styles.wrap}>
          <Choice
            label="Repeat"
            active={repeatActive}
            onPress={() => patch({ schedule: { kind: "every", everyMs: 1_800_000 } })}
            styles={styles}
          />
          <Choice
            label="Cron"
            active={!repeatActive}
            onPress={() => patch({ schedule: { kind: "cron", expression: "0 9 * * *" } })}
            styles={styles}
          />
        </View>
        {repeatActive ? (
          <>
            <View style={styles.wrap}>
              {REPEAT_PRESETS.map((preset) => (
                <Choice
                  key={preset.minutes}
                  label={preset.label}
                  active={Number(repeatText) === preset.minutes}
                  onPress={() => {
                    setRepeatText(String(preset.minutes));
                    patch({ schedule: { kind: "every", everyMs: preset.minutes * 60_000 } });
                  }}
                  styles={styles}
                />
              ))}
            </View>
            <Field
              label="Every N minutes"
              value={repeatText}
              onChange={(value) => {
                setRepeatText(value);
                const minutes = Number(value);
                if (Number.isFinite(minutes) && minutes > 0) {
                  patch({ schedule: { kind: "every", everyMs: Math.round(minutes * 60_000) } });
                }
              }}
              keyboardType="numeric"
              styles={styles}
            />
          </>
        ) : (
          <>
            <View style={styles.wrap}>
              {CRON_PRESETS.map((preset) => (
                <Choice
                  key={preset.expression}
                  label={preset.label}
                  active={draft.schedule.kind === "cron" && draft.schedule.expression === preset.expression}
                  onPress={() => patch({ schedule: { kind: "cron", expression: preset.expression } })}
                  styles={styles}
                />
              ))}
            </View>
            <Field
              label="Cron expression"
              value={draft.schedule.kind === "cron" ? draft.schedule.expression : "0 9 * * *"}
              onChange={(expression) => patch({ schedule: { kind: "cron", expression } })}
              placeholder="0 9 * * *"
              styles={styles}
            />
            <Text style={styles.small}>minute hour day month weekday · job time zone</Text>
          </>
        )}
        <View style={styles.wrap}>
          <Choice
            label="All day"
            active={!windowEnabled}
            onPress={() => setWindowEnabled(false)}
            styles={styles}
          />
          <Choice
            label="Time window"
            active={windowEnabled}
            onPress={() => setWindowEnabled(true)}
            styles={styles}
          />
        </View>
        {windowEnabled ? (
          <>
            <View style={styles.wrap}>
              <View style={styles.grow}>
                <Field
                  label="From"
                  value={windowStartText}
                  onChange={setWindowStartText}
                  placeholder="06:00"
                  styles={styles}
                />
              </View>
              <View style={styles.grow}>
                <Field
                  label="Until"
                  value={windowEndText}
                  onChange={setWindowEndText}
                  placeholder="23:00"
                  styles={styles}
                />
              </View>
            </View>
            <Field
              label="Time zone · IANA, empty = daemon local"
              value={draft.timeZone}
              onChange={(timeZone) => patch({ timeZone })}
              placeholder="Asia/Shanghai"
              styles={styles}
            />
            <Text style={styles.small}>
              Runs only between these times. Both ends count, and From later than Until crosses
              midnight.
            </Text>
          </>
        ) : null}
      </View>

      <View style={styles.field}>
        <Text style={styles.label}>Agent</Text>
        <View style={styles.wrap}>
          <Choice
            label="New agent"
            active={draft.target.kind === "new"}
            onPress={() => patch({ target: { kind: "new", provider: "pi" } })}
            styles={styles}
          />
          <Choice
            label="Managed agent"
            active={draft.target.kind === "managed"}
            onPress={() =>
              patch({
                target: {
                  kind: "managed",
                  provider: "pi",
                  maxAgeMs: 7 * MANAGED_DAY_MS,
                  rotateAtContextPercent: 90,
                },
              })
            }
            styles={styles}
          />
          <Choice
            label="Existing agent"
            active={draft.target.kind === "agent"}
            onPress={() => patch({ target: { kind: "agent", id: "" } })}
            styles={styles}
          />
        </View>
        {isModelTarget(draft.target) ? (
          <>
            <Pressable accessibilityRole="button" onPress={() => setView("profile")} style={styles.pickerRow}>
              <Icon name="UserRound" size={14} color={theme.colors.foregroundMuted} />
              <View style={styles.grow}>
                <Text style={styles.text} numberOfLines={1}>
                  {currentTargetLabel}
                </Text>
                <Text style={styles.small} numberOfLines={1}>
                  {currentTargetDetail}
                </Text>
              </View>
              <Text style={styles.small}>Change</Text>
            </Pressable>
            {!draft.target.profileId ? (
              <Field
                label="Provider or provider/model"
                value={draft.target.provider}
                onChange={(provider) => patchTarget({ provider })}
                placeholder="pi"
                styles={styles}
              />
            ) : null}
          </>
        ) : (
          <Field
            label="Agent id"
            value={draft.target.id}
            onChange={patchAgentId}
            placeholder="agent id"
            styles={styles}
          />
        )}
        {managedDraft ? (
          <>
            <Text style={styles.label}>Reuse for</Text>
            <View style={styles.wrap}>
              <Choice
                label="1 day"
                active={managedDraft.maxAgeMs === MANAGED_DAY_MS}
                onPress={() => patchManaged({ maxAgeMs: MANAGED_DAY_MS })}
                styles={styles}
              />
              <Choice
                label="1 week"
                active={managedDraft.maxAgeMs === 7 * MANAGED_DAY_MS}
                onPress={() => patchManaged({ maxAgeMs: 7 * MANAGED_DAY_MS })}
                styles={styles}
              />
              <Choice
                label="1 month"
                active={managedDraft.maxAgeMs === 30 * MANAGED_DAY_MS}
                onPress={() => patchManaged({ maxAgeMs: 30 * MANAGED_DAY_MS })}
                styles={styles}
              />
              <Choice
                label="No time limit"
                active={managedDraft.maxAgeMs === null}
                onPress={() => patchManaged({ maxAgeMs: null })}
                styles={styles}
              />
            </View>
            <Text style={styles.label}>Rotate near context limit</Text>
            <View style={styles.wrap}>
              {[75, 90, 95].map((percent) => (
                <Choice
                  key={percent}
                  label={`${percent}%`}
                  active={managedDraft.rotateAtContextPercent === percent}
                  onPress={() => patchManaged({ rotateAtContextPercent: percent })}
                  styles={styles}
                />
              ))}
              <Choice
                label="Off"
                active={managedDraft.rotateAtContextPercent === null}
                onPress={() => patchManaged({ rotateAtContextPercent: null })}
                styles={styles}
              />
            </View>
            <Text style={styles.small}>
              Creates one agent for this period and reuses it. Titles look like
              “Nightly · 2026-12-13”; an expired agent is archived and replaced by a fresh
              session in the same workspace.
            </Text>
          </>
        ) : null}
        <Text style={styles.small}>
          {draft.mode === "script"
            ? "The script decides; the prompt can come from this job or the script."
            : "Each run sends the prompt above to this agent."}
        </Text>
        {draft.target.kind === "new" ? (
          <>
            <Choice
              label={
                draft.archiveOnFinish
                  ? "Archive each run when it finishes: on"
                  : "Archive each run when it finishes: off"
              }
              active={draft.archiveOnFinish}
              onPress={() => patch({ archiveOnFinish: !draft.archiveOnFinish })}
              styles={styles}
            />
            <Text style={styles.small}>
              Like a Paseo schedule: the finished conversation is archived, so the list stays
              clear. Turn off to keep every run.
            </Text>
          </>
        ) : null}
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: advanced }}
        onPress={() => setAdvanced((value) => !value)}
        style={styles.row}
      >
        <Text style={styles.section}>ADVANCED</Text>
        <View style={styles.grow} />
        <Text style={styles.small}>{advanced ? "Hide" : "Show"}</Text>
      </Pressable>

      {advanced ? (
        <View style={{ gap: 12 }}>
          <Field
            label="Working directory · ${VAR} allowed"
            value={draft.cwd}
            onChange={(cwd) => patch({ cwd })}
            placeholder="empty = daemon working directory"
            styles={styles}
          />
          <Field
            label="Environment · KEY=VALUE per line"
            value={envValue}
            onChange={setEnvValue}
            placeholder="DOORMAN_DEMO_TRIGGER=/tmp/doorman-trigger"
            multiline
            styles={styles}
          />
          <Field
            label="Timeout in seconds"
            value={String(Math.round(draft.timeoutMs / 1_000))}
            onChange={(value) => {
              const seconds = Number(value);
              if (Number.isFinite(seconds) && seconds > 0) {
                patch({ timeoutMs: Math.round(seconds * 1_000) });
              }
            }}
            keyboardType="numeric"
            styles={styles}
          />
          {draft.schedule.kind === "cron" && !windowEnabled ? (
            <Field
              label="Time zone · IANA, empty = daemon local"
              value={draft.timeZone}
              onChange={(timeZone) => patch({ timeZone })}
              placeholder="Asia/Shanghai"
              styles={styles}
            />
          ) : null}
          {isModelTarget(draft.target) && !draft.target.profileId ? (
            <Field
              label="Model · optional"
              value={draft.target.model ?? ""}
              onChange={(model) => patchTarget({ model })}
              placeholder="first listed model when empty"
              styles={styles}
            />
          ) : null}
          {isModelTarget(draft.target) ? (
            <Field
              label="Agent working directory · optional"
              value={draft.target.cwd ?? ""}
              onChange={(cwd) => patchTarget({ cwd })}
              placeholder="defaults to the job's directory"
              styles={styles}
            />
          ) : null}
        </View>
      ) : null}

      {setupError ? <Text style={styles.small}>{setupError}</Text> : null}
      {error ? <Text style={styles.danger}>{error}</Text> : null}
      <View style={styles.wrap}>
        <Button label="Save" primary onPress={submit} styles={styles} />
        <Button label="Cancel" onPress={onCancel} styles={styles} />
      </View>
    </Modal.Content>
  );
}

/* --------------------------------------------------------------------------------------------
 * Export / import
 * ------------------------------------------------------------------------------------------ */

function JobsJson({
  mode,
  jobs,
  styles,
  onClose,
  onImport,
}: {
  mode: "export" | "import";
  jobs: Job[];
  styles: Styles;
  onClose: () => void;
  onImport: (jobs: Job[]) => Promise<void>;
}) {
  const toast = useToast();
  const [text, setText] = useState(
    mode === "export" ? JSON.stringify({ jobs }, null, 2) : '{\n  "jobs": []\n}',
  );
  const [error, setError] = useState<string | null>(null);

  const importJobs = async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (parseError) {
      setError(parseError instanceof Error ? parseError.message : String(parseError));
      return;
    }
    const candidate = Array.isArray(parsed) ? { jobs: parsed } : parsed;
    const validated = JobsSettings.schema.safeParse(candidate);
    if (!validated.success) {
      setError(validated.error.issues.map((issue) => issue.message).join("; "));
      return;
    }
    setError(null);
    await onImport((validated.data as { jobs: Job[] }).jobs);
  };

  return (
    <Modal.Content>
      <Text style={styles.muted}>
        {mode === "export"
          ? "Copy this JSON. ${VAR} placeholders stay literal, so jobs can move between hosts."
          : "Paste a jobs document. Missing fields use their defaults."}
      </Text>
      <TextInput
        value={text}
        onChangeText={setText}
        multiline
        editable={mode === "import"}
        autoCapitalize="none"
        autoCorrect={false}
        style={[styles.input, styles.inputMulti, { minHeight: 220, fontFamily: MONO, fontSize: 11 }]}
      />
      {error ? <Text style={styles.danger}>{error}</Text> : null}
      <View style={styles.wrap}>
        {mode === "import" ? (
          <Button label="Import" primary onPress={() => void importJobs()} styles={styles} />
        ) : (
          <Button
            label="Copy"
            primary
            onPress={() => {
              copyText(text).then(
                () => toast.show("Copied", { variant: "success" }),
                (copyError: unknown) =>
                  toast.error(copyError instanceof Error ? copyError.message : String(copyError)),
              );
            }}
            styles={styles}
          />
        )}
        <Button label="Close" onPress={onClose} styles={styles} />
      </View>
    </Modal.Content>
  );
}

/* --------------------------------------------------------------------------------------------
 * Sidebar badge
 * ------------------------------------------------------------------------------------------ */

function DoormanSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const stateRpc = useRpc(StateRpc);
  const clearBadgeRpc = useRpc(ClearBadgeRpc);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["doorman", "badge"],
    queryFn: () => stateRpc({ limit: 1 }),
    refetchInterval: 5_000,
  });
  const count = query.data?.badge.count ?? 0;
  return (
    <SidebarRow
      icon="DoorOpen"
      label="Doorman"
      active={currentScreen?.screenId === "doorman"}
      trailing={
        count > 0 ? (
          <View
            style={{
              minWidth: 18,
              height: 18,
              borderRadius: 9,
              paddingHorizontal: 5,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: theme.colors.statusDanger,
            }}
          >
            <Text style={{ color: "#fff", fontSize: 11, fontWeight: "600" }}>
              {count > 99 ? "99+" : count}
            </Text>
          </View>
        ) : undefined
      }
      onPress={() => {
        if (count > 0) {
          void clearBadgeRpc({}).then(
            () => queryClient.invalidateQueries({ queryKey: ["doorman"] }),
            () => {},
          );
        }
        openScreen({ screenId: "doorman" });
      }}
    />
  );
}

/* --------------------------------------------------------------------------------------------
 * Registration
 * ------------------------------------------------------------------------------------------ */

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "doorman", title: "Doorman", Component: DoormanScreen });
  client.addSidebarHeaderItem({ id: "doorman", title: "Doorman", Component: DoormanSidebarItem });
  return () => {};
}