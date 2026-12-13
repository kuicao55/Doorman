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
  ClearBadgeRpc,
  JobSchema,
  JobsSettings,
  RunNowRpc,
  StateRpc,
  newJobId,
  type Job,
  type JobRuntime,
  type JobTarget,
  type RunRecord,
  type RunStatus,
} from "../shared/contracts";

/* --------------------------------------------------------------------------------------------
 * Formatting and status vocabulary
 * ------------------------------------------------------------------------------------------ */

const MONO = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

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

type Tone = "success" | "muted" | "danger" | "accent" | "none";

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
      return { label: "Bad contract", icon: "CircleHelp", tone: "danger" };
    case "launch_failed":
      return { label: "Launch failed", icon: "CircleAlert", tone: "danger" };
    default:
      return { label: "Not run yet", icon: "Circle", tone: "none" };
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

function stripColor(status: RunStatus, theme: Theme): string {
  return toneColor(statusLook(status).tone, theme);
}

interface Summary {
  launched: number;
  quiet: number;
  failed: number;
  running: number;
  settled: number;
  ok: number;
  rate: number | null;
}

function summarize(statuses: RunStatus[]): Summary {
  let launched = 0;
  let quiet = 0;
  let failed = 0;
  let running = 0;
  for (const status of statuses) {
    if (status === "launched") launched += 1;
    else if (status === "quiet") quiet += 1;
    else if (status === "running") running += 1;
    else failed += 1;
  }
  const settled = launched + quiet + failed;
  const ok = launched + quiet;
  return {
    launched,
    quiet,
    failed,
    running,
    settled,
    ok,
    rate: settled ? Math.round((ok / settled) * 100) : null,
  };
}

function summaryText(summary: Summary): string {
  if (summary.settled === 0 && summary.running === 0) return "No runs yet";
  const parts: string[] = [];
  if (summary.ok) parts.push(`${summary.ok} ok`);
  if (summary.failed) parts.push(`${summary.failed} failed`);
  if (summary.running) parts.push(`${summary.running} running`);
  return parts.join(" · ") || "No runs yet";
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

function formatRelative(at: number | null, now: number): string {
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

function nextText(nextRunAt: number | null, now: number): string {
  return nextRunAt === null ? "Not scheduled" : `Next ${formatRelative(nextRunAt, now)}`;
}

function lastText(lastRunAt: number | null, now: number): string {
  return lastRunAt === null ? "Never run" : `Last run ${formatRelative(lastRunAt, now)}`;
}

/** A compact reading of the common cron shapes; anything else shows the raw expression. */
function describeSchedule(job: Job): string {
  if (job.schedule.kind === "every") {
    return `every ${formatDuration(job.schedule.everyMs)}`;
  }
  const expression = job.schedule.expression.trim();
  const fields = expression.split(/\s+/u);
  if (fields.length !== 5) return `cron ${expression}`;
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  const all = (values: string[]) => values.every((value) => value === "*");
  if (all(fields)) return "every minute";
  const minuteStep = /^\*\/(\d+)$/u.exec(minute);
  if (minuteStep && all([hour, dom, month, dow])) return `every ${minuteStep[1]} min`;
  const numeric = (value: string) => /^\d+$/u.test(value);
  if (numeric(minute) && hour === "*" && all([dom, month, dow])) {
    return `hourly at :${pad(Number(minute))}`;
  }
  if (numeric(minute) && numeric(hour) && all([dom, month, dow])) {
    return `daily at ${pad(Number(hour))}:${pad(Number(minute))}`;
  }
  if (numeric(minute) && numeric(hour) && all([month]) && !all([dom, dow])) {
    return `cron ${expression} · ${pad(Number(hour))}:${pad(Number(minute))}`;
  }
  return `cron ${expression}`;
}

function formatEveryInput(everyMs: number): string {
  const minutes = everyMs / 60_000;
  return Number.isInteger(minutes) ? String(minutes) : String(Math.round(minutes));
}

/* --------------------------------------------------------------------------------------------
 * Styles
 * ------------------------------------------------------------------------------------------ */

function useDoormanStyles(theme: Theme, compact: boolean) {
  return useMemo(
    () =>
      StyleSheet.create({
        screen: {
          flex: 1,
          backgroundColor: theme.colors.surface0,
          flexDirection: compact ? "column" : "row",
        },
        topbar: {
          paddingHorizontal: 16,
          paddingVertical: 12,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
        },
        topbarTitle: { color: theme.colors.foreground, fontSize: 18, fontWeight: "600" },
        topbarSub: { color: theme.colors.foregroundMuted, fontSize: 12, marginTop: 1 },
        grow: { flex: 1 },
        body: { flex: 1, flexDirection: compact ? "column" : "row" },
        listPane: {
          width: compact ? "100%" : 320,
          maxHeight: compact ? undefined : undefined,
          borderRightWidth: compact ? 0 : 1,
          borderColor: theme.colors.border,
        },
        listFooter: {
          padding: 12,
          borderTopWidth: 1,
          borderColor: theme.colors.border,
          flexDirection: "row",
          gap: 8,
        },
        detailPane: { flex: 1, minWidth: 0 },
        detailScroll: { padding: 20, gap: 16 },
        text: { color: theme.colors.foreground, fontSize: 13 },
        muted: { color: theme.colors.foregroundMuted, fontSize: 12 },
        section: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          letterSpacing: 0.6,
          fontWeight: "600",
        },
        row: { flexDirection: "row", alignItems: "center", gap: 8 },
        wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" },
        dot: { width: 7, height: 7, borderRadius: 4 },
        card: {
          paddingHorizontal: 14,
          paddingVertical: 12,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          gap: 6,
        },
        cardActive: { backgroundColor: theme.colors.surface2 },
        cardName: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600", flexShrink: 1 },
        cardMeta: { color: theme.colors.foregroundMuted, fontSize: 11 },
        chip: {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
        },
        chipText: { fontSize: 11, fontWeight: "600" },
        chipQuiet: {
          borderColor: theme.colors.border,
          color: theme.colors.foregroundMuted,
        },
        strip: { flexDirection: "row", gap: 2, height: 8, marginTop: 2 },
        stripBar: { flex: 1, borderRadius: 2 },
        legend: { flexDirection: "row", flexWrap: "wrap", gap: 12, marginTop: 8 },
        legendItem: { flexDirection: "row", alignItems: "center", gap: 5 },
        legendText: { color: theme.colors.foregroundMuted, fontSize: 11 },
        hero: {
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 12,
          backgroundColor: theme.colors.surface1,
          padding: 16,
          gap: 12,
        },
        heroTitle: { color: theme.colors.foreground, fontSize: 22, fontWeight: "600" },
        heroMeta: { color: theme.colors.foregroundMuted, fontSize: 12 },
        heroReason: { color: theme.colors.foreground, fontSize: 13 },
        rateRow: { flexDirection: "row", alignItems: "flex-end", gap: 12 },
        rateNumber: { color: theme.colors.foreground, fontSize: 30, fontWeight: "700" },
        rateLabel: { color: theme.colors.foregroundMuted, fontSize: 11, marginBottom: 5 },
        rateStats: { flex: 1, gap: 2 },
        rateStatsText: { color: theme.colors.foregroundMuted, fontSize: 12 },
        pill: {
          paddingHorizontal: 11,
          paddingVertical: 7,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        pillPrimary: {
          paddingHorizontal: 12,
          paddingVertical: 7,
          borderRadius: 999,
          backgroundColor: theme.colors.accent,
        },
        pillText: { color: theme.colors.foreground, fontSize: 12 },
        pillPrimaryText: { color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" },
        pillDangerText: { color: theme.colors.statusDanger, fontSize: 12 },
        mutedAction: { color: theme.colors.foregroundMuted, fontSize: 12, padding: 6 },
        block: {
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 10,
          padding: 14,
          gap: 8,
          backgroundColor: theme.colors.surface1,
        },
        runRow: {
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          paddingVertical: 8,
          gap: 4,
        },
        runTime: { color: theme.colors.foregroundMuted, fontSize: 11 },
        runReason: { color: theme.colors.foregroundMuted, fontSize: 12 },
        code: { color: theme.colors.foreground, fontSize: 11, fontFamily: MONO },
        codeBlock: {
          backgroundColor: theme.colors.surface2,
          borderRadius: 8,
          padding: 10,
          gap: 6,
        },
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
        inputMulti: { minHeight: 68, textAlignVertical: "top" },
        label: { color: theme.colors.foregroundMuted, fontSize: 11, marginBottom: 4 },
        field: { gap: 2 },
        divider: { height: 1, backgroundColor: theme.colors.border },
        empty: { padding: 24, gap: 8, alignItems: "center" },
        emptyTitle: { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" },
        emptyText: { color: theme.colors.foregroundMuted, fontSize: 12, textAlign: "center" },
        back: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
        },
        backText: { color: theme.colors.foregroundMuted, fontSize: 12 },
        accordionHead: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingVertical: 4,
        },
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
        dangerText: { color: theme.colors.statusDanger, fontSize: 13 },
      }),
    [theme, compact],
  );
}

type Styles = ReturnType<typeof useDoormanStyles>;

/* --------------------------------------------------------------------------------------------
 * Shared bits
 * ------------------------------------------------------------------------------------------ */

function StatusChip({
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
    <View style={[styles.chip, { borderColor: color }]}>
      <Icon name={look.icon} size={11} color={color} />
      <Text style={[styles.chipText, { color }]}>{look.label}</Text>
    </View>
  );
}

function StatusStrip({
  statuses,
  theme,
  styles,
}: {
  statuses: RunStatus[];
  theme: Theme;
  styles: Styles;
}) {
  const summary = summarize(statuses);
  if (statuses.length === 0) {
    return <Text style={styles.muted}>No runs yet</Text>;
  }
  const entries: Array<[string, number, Tone]> = [];
  if (summary.launched) entries.push(["launched", summary.launched, "success"]);
  if (summary.quiet) entries.push(["quiet", summary.quiet, "muted"]);
  if (summary.failed) entries.push(["failed", summary.failed, "danger"]);
  if (summary.running) entries.push(["running", summary.running, "accent"]);
  return (
    <View style={{ gap: 0 }}>
      <View
        style={styles.strip}
        accessible
        accessibilityRole="image"
        accessibilityLabel={`Run history, last ${statuses.length}: ${summaryText(summary)}`}
      >
        {statuses.map((status, index) => (
          <View
            key={`${index}-${status}`}
            style={[styles.stripBar, { backgroundColor: stripColor(status, theme) }]}
          />
        ))}
      </View>
      <View style={styles.legend}>
        {entries.map(([label, count, tone]) => (
          <View key={label} style={styles.legendItem}>
            <View style={[styles.dot, { backgroundColor: toneColor(tone, theme) }]} />
            <Text style={styles.legendText}>
              {label} {count}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function SuccessTile({
  statuses,
  theme,
  styles,
}: {
  statuses: RunStatus[];
  theme: Theme;
  styles: Styles;
}) {
  const summary = summarize(statuses);
  return (
    <View style={styles.rateRow}>
      <View>
        <Text style={styles.rateNumber}>
          {summary.rate === null ? "—" : `${summary.rate}%`}
        </Text>
        <Text style={styles.rateLabel}>success rate</Text>
      </View>
      <View style={styles.rateStats}>
        <Text style={styles.rateStatsText}>
          {summary.ok} ok · {summary.failed} failed
          {summary.running ? ` · ${summary.running} running` : ""}
        </Text>
        <Text style={styles.rateStatsText}>
          Last {statuses.length} run{statuses.length === 1 ? "" : "s"}
        </Text>
      </View>
    </View>
  );
}

function Button({
  label,
  onPress,
  primary,
  danger,
  disabled,
  styles,
  accessibilityLabel,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  styles: Styles;
  accessibilityLabel?: string;
}) {
  const base = primary ? styles.pillPrimary : styles.pill;
  const textStyle = primary
    ? styles.pillPrimaryText
    : danger
      ? styles.pillDangerText
      : styles.pillText;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={[base, disabled ? { opacity: 0.45 } : null]}
    >
      <Text style={textStyle}>{label}</Text>
    </Pressable>
  );
}

/* --------------------------------------------------------------------------------------------
 * Screen
 * ------------------------------------------------------------------------------------------ */

function DoormanScreen({ theme, layout, params }: PluginScreenProps) {
  const toast = useToast();
  const settings = useSettings(JobsSettings);
  const queryClient = useQueryClient();
  const stateRpc = useRpc(StateRpc);
  const runNowRpc = useRpc(RunNowRpc);
  const clearBadgeRpc = useRpc(ClearBadgeRpc);
  const styles = useDoormanStyles(theme, layout.compact);

  const jobs: Job[] = settings.status === "ready" ? settings.values.jobs : [];
  const [selectedId, setSelectedId] = useState<string | null>(params.jobId ?? null);
  useEffect(() => {
    // Notifications open this screen with `params.jobId`; follow it if the screen is already mounted.
    if (params.jobId) setSelectedId(params.jobId);
  }, [params.jobId]);
  const [editingJob, setEditingJob] = useState<Job | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const [jsonMode, setJsonMode] = useState<"export" | "import" | null>(null);
  const [deletingJob, setDeletingJob] = useState<Job | null>(null);
  const [showConfig, setShowConfig] = useState(false);

  const desktopId = selectedId ?? jobs[0]?.id ?? null;
  const focusId = layout.compact ? (selectedId ? selectedId : null) : desktopId;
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

  const clearBadge = useMutation({
    mutationFn: () => clearBadgeRpc({}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["doorman"] });
    },
  });
  useEffect(() => {
    clearBadge.mutate();
    // Once per screen mount: opening the screen clears the failure badge.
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

  const saveJobs = async (next: Job[]): Promise<boolean> => {
    if (settings.status !== "ready") {
      toast.error("Job settings are not available yet");
      return false;
    }
    const saved = await settings.save({ jobs: next }, settings.revision);
    if (!saved) {
      toast.error(settings.saveError ?? "Could not save jobs; another client may have changed them");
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
      setDeletingJob(null);
      setSelectedId(next[0]?.id ?? null);
      toast.show("Job deleted", { variant: "success" });
    }
  };

  const saveEdited = async (job: Job) => {
    const exists = jobs.some((item) => item.id === job.id);
    const next = exists ? jobs.map((item) => (item.id === job.id ? job : item)) : [...jobs, job];
    if (await saveJobs(next)) {
      setEditingJob(null);
      setSelectedId(job.id);
      toast.show(exists ? "Job updated" : "Job created", { variant: "success" });
    }
  };

  const newJob = () => {
    setEditingJob(defaultJob());
    setEditorKey((key) => key + 1);
  };
  const editJob = (job: Job) => {
    setEditingJob({ ...job });
    setEditorKey((key) => key + 1);
    setShowConfig(false);
  };

  const failing = jobs.filter((job) => {
    const info = runtimeOf(job.id);
    return (
      info &&
      ["failed", "launch_failed", "invalid_contract"].includes(info.lastStatus ?? "") &&
      (info.consecutiveFailures > 0 || info.lastRunAt !== null)
    );
  }).length;
  const summaryLine =
    jobs.length === 0
      ? "No jobs yet"
      : `${jobs.length} job${jobs.length === 1 ? "" : "s"}${failing ? ` · ${failing} needing attention` : " · all healthy"}`;

  const detail = selected ? (
    <DetailPane
      job={selected}
      runtime={runtime}
      runs={runs}
      now={state?.now ?? Date.now()}
      theme={theme}
      styles={styles}
      compact={layout.compact}
      showConfig={showConfig}
      onToggleConfig={() => setShowConfig((value) => !value)}
      onRun={() => runNow.mutate(selected.id)}
      runPending={runNow.isPending}
      onToggleEnabled={() => void setEnabled(selected, !selected.enabled)}
      onEdit={() => editJob(selected)}
      onDelete={() => setDeletingJob(selected)}
      onBack={() => setSelectedId(null)}
    />
  ) : null;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View style={styles.topbar}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.topbarTitle}>Doorman</Text>
          <Text style={styles.topbarSub}>{summaryLine}</Text>
        </View>
        <Button label="＋ New job" primary onPress={newJob} styles={styles} />
      </View>

      <View style={styles.body}>
        {(layout.compact && selected) ? null : (
          <View style={styles.listPane}>
            <ScrollView>
              {settings.status === "loading" ? (
                <View style={styles.empty}>
                  <Text style={styles.muted}>Loading jobs…</Text>
                </View>
              ) : settings.status === "error" || settings.status === "invalid" ? (
                <View style={styles.empty}>
                  <Text style={styles.emptyTitle}>Job settings are unavailable</Text>
                  <Text style={styles.emptyText}>{settings.error}</Text>
                  <Button label="Reset to defaults" onPress={() => void settings.reset()} styles={styles} />
                </View>
              ) : jobs.length === 0 ? (
                <View style={styles.empty}>
                  <Text style={styles.emptyTitle}>No jobs yet</Text>
                  <Text style={styles.emptyText}>
                    Create a job that runs a script. The script decides whether an agent starts.
                  </Text>
                  <Button label="＋ New job" primary onPress={newJob} styles={styles} />
                </View>
              ) : (
                jobs.map((job) => (
                  <JobCard
                    key={job.id}
                    job={job}
                    runtime={runtimeOf(job.id)}
                    active={!layout.compact && job.id === focusId}
                    now={state?.now ?? Date.now()}
                    theme={theme}
                    styles={styles}
                    onPress={() => setSelectedId(job.id)}
                  />
                ))
              )}
            </ScrollView>
            <View style={styles.listFooter}>
              <Pressable accessibilityRole="button" style={styles.mutedAction} onPress={() => setJsonMode("export")}>
                <Text style={styles.muted}>Export</Text>
              </Pressable>
              <Pressable accessibilityRole="button" style={styles.mutedAction} onPress={() => setJsonMode("import")}>
                <Text style={styles.muted}>Import</Text>
              </Pressable>
            </View>
          </View>
        )}

        {selected ? (
          <View style={styles.detailPane}>
            {detail}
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
        title={editingJob && jobs.some((job) => job.id === editingJob.id) ? "Edit job" : "New job"}
        open={editingJob !== null}
        onOpenChange={(open) => {
          if (!open) setEditingJob(null);
        }}
      >
        {editingJob ? (
          <JobEditor
            key={editorKey}
            job={editingJob}
            theme={theme}
            styles={styles}
            onCancel={() => setEditingJob(null)}
            onSave={(job) => void saveEdited(job)}
          />
        ) : null}
      </Modal>

      <Modal
        title={jsonMode === "export" ? "Export jobs JSON" : "Import jobs JSON"}
        open={jsonMode !== null}
        onOpenChange={(open) => {
          if (!open) setJsonMode(null);
        }}
      >
        {jsonMode ? (
          <JobsJsonPanel
            mode={jsonMode}
            jobs={jobs}
            theme={theme}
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
        open={deletingJob !== null}
        onOpenChange={(open) => {
          if (!open) setDeletingJob(null);
        }}
      >
        {deletingJob ? (
          <View style={{ padding: 20, gap: 14 }}>
            <Text style={styles.text}>
              Delete “{deletingJob.name}”? Run history stays on disk; the job definition is removed
              from settings.
            </Text>
            <View style={styles.wrap}>
              <Button label="Delete" primary onPress={() => void removeJob(deletingJob)} styles={styles} />
              <Button label="Cancel" onPress={() => setDeletingJob(null)} styles={styles} />
            </View>
          </View>
        ) : null}
      </Modal>
    </View>
  );
}

/* --------------------------------------------------------------------------------------------
 * Job card
 * ------------------------------------------------------------------------------------------ */

function JobCard({
  job,
  runtime,
  active,
  now,
  theme,
  styles,
  onPress,
}: {
  job: Job;
  runtime: JobRuntime | undefined;
  active: boolean;
  now: number;
  theme: Theme;
  styles: Styles;
  onPress: () => void;
}) {
  const statuses = runtime?.recentStatuses ?? [];
  const summary = summarize(statuses);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Job ${job.name}, ${statusLook(runtime?.lastStatus ?? null, runtime?.running).label}`}
      onPress={onPress}
      style={[styles.card, active ? styles.cardActive : null]}
    >
      <View style={styles.row}>
        <Text style={styles.cardName} numberOfLines={1}>
          {job.name}
        </Text>
        <View style={{ flex: 1 }} />
        {job.enabled ? null : (
          <View style={[styles.chip, styles.chipQuiet]}>
            <Text style={[styles.chipText, { color: theme.colors.foregroundMuted }]}>Paused</Text>
          </View>
        )}
        <StatusChip status={runtime?.lastStatus ?? null} running={runtime?.running} theme={theme} styles={styles} />
      </View>
      <Text style={styles.cardMeta}>
        {describeSchedule(job)} · {nextText(runtime?.nextRunAt ?? null, now)}
      </Text>
      {statuses.length ? (
        <View style={styles.row}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={styles.strip} accessible accessibilityLabel={`Last ${statuses.length} runs: ${summaryText(summary)}`}>
              {statuses.map((status, index) => (
                <View
                  key={`${index}-${status}`}
                  style={[styles.stripBar, { backgroundColor: stripColor(status, theme) }]}
                />
              ))}
            </View>
          </View>
          <Text style={styles.cardMeta}>{summaryText(summary)}</Text>
        </View>
      ) : (
        <Text style={styles.cardMeta}>
          {lastText(runtime?.lastRunAt ?? null, now)}
        </Text>
      )}
    </Pressable>
  );
}

/* --------------------------------------------------------------------------------------------
 * Detail
 * ------------------------------------------------------------------------------------------ */

function DetailPane({
  job,
  runtime,
  runs,
  now,
  theme,
  styles,
  compact,
  showConfig,
  onToggleConfig,
  onRun,
  runPending,
  onToggleEnabled,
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
  showConfig: boolean;
  onToggleConfig: () => void;
  onRun: () => void;
  runPending: boolean;
  onToggleEnabled: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onBack: () => void;
}) {
  const statuses = runtime?.recentStatuses ?? [];
  const lastReason = runFirstLine(runtime?.lastReason ?? null);
  return (
    <ScrollView contentContainerStyle={styles.detailScroll}>
      {compact ? (
        <Pressable accessibilityRole="button" onPress={onBack} style={styles.back}>
          <Text style={styles.backText}>‹ Jobs</Text>
        </Pressable>
      ) : null}

      <View style={styles.hero}>
        <View style={styles.row}>
          <StatusChip status={runtime?.lastStatus ?? null} running={runtime?.running} theme={theme} styles={styles} />
          <View style={{ flex: 1 }} />
          <Button
            label={runtime?.running ? "Running…" : "Run now"}
            primary
            disabled={runPending || Boolean(runtime?.running)}
            onPress={onRun}
            styles={styles}
          />
        </View>
        <View style={{ gap: 2 }}>
          <Text style={styles.heroTitle}>{job.name}</Text>
          <Text style={styles.heroMeta}>
            {describeSchedule(job)} · {nextText(runtime?.nextRunAt ?? null, now)}
            {job.enabled ? "" : " · paused"}
          </Text>
        </View>
        <Text style={styles.heroMeta}>
          {lastText(runtime?.lastRunAt ?? null, now)}
          {runtime?.lastDurationMs !== null && runtime?.lastDurationMs !== undefined
            ? ` · took ${formatDuration(runtime.lastDurationMs)}`
            : ""}
        </Text>
        {lastReason ? <Text style={styles.heroReason}>{lastReason}</Text> : null}
        {runtime && runtime.consecutiveFailures > 0 ? (
          <Text style={styles.dangerText}>
            {runtime.consecutiveFailures} consecutive failure
            {runtime.consecutiveFailures === 1 ? "" : "s"}
          </Text>
        ) : null}
        <SuccessTile statuses={statuses} theme={theme} styles={styles} />
        <StatusStrip statuses={statuses} theme={theme} styles={styles} />
      </View>

      <View style={styles.wrap}>
        <Button
          label={job.enabled ? "Pause" : "Enable"}
          onPress={onToggleEnabled}
          styles={styles}
        />
        <Button label="Edit" onPress={onEdit} styles={styles} />
        <View style={{ flex: 1 }} />
        <Pressable accessibilityRole="button" style={styles.mutedAction} onPress={onDelete}>
          <Text style={styles.muted}>Delete</Text>
        </Pressable>
      </View>

      <View style={{ gap: 6 }}>
        <Text style={styles.section}>RECENT RUNS</Text>
        {runs.length === 0 ? (
          <Text style={styles.muted}>
            No runs yet. Press “Run now” or wait for the schedule.
          </Text>
        ) : (
          runs
            .slice()
            .reverse()
            .map((run) => (
              <RunRow
                key={run.runId}
                run={run}
                now={now}
                theme={theme}
                styles={styles}
              />
            ))
        )}
      </View>

      <View style={styles.block}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showConfig }}
          onPress={onToggleConfig}
          style={styles.accordionHead}
        >
          <Text style={styles.section}>CONFIGURATION</Text>
          <Text style={styles.muted}>{showConfig ? "Hide" : "Show"}</Text>
        </Pressable>
        {showConfig ? (
          <View style={{ gap: 8 }}>
            <Text style={styles.code}>{[job.command, ...job.args].join(" ")}</Text>
            <ConfigLine label="Working directory" value={job.cwd || "(daemon working directory)"} styles={styles} />
            <ConfigLine label="Timeout" value={formatDuration(job.timeoutMs)} styles={styles} />
            {job.schedule.kind === "cron" && job.timeZone ? (
              <ConfigLine label="Time zone" value={job.timeZone} styles={styles} />
            ) : null}
            <ConfigLine
              label="Launch target"
              value={
                job.target.kind === "new"
                  ? `new agent · ${job.target.provider}${job.target.model ? `/${job.target.model}` : ""}`
                  : `existing agent · ${job.target.id}`
              }
              styles={styles}
            />
            {Object.keys(job.env).length ? (
              <View style={{ gap: 2 }}>
                <Text style={styles.label}>Environment</Text>
                <Text style={styles.code}>
                  {Object.entries(job.env)
                    .map(([key, value]) => `${key}=${value}`)
                    .join("\n")}
                </Text>
              </View>
            ) : null}
            <Text style={styles.muted}>
              {job.archivePrevious
                ? "Archives the agent this job launched last time."
                : "Does not archive previous agents."}
            </Text>
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}

function ConfigLine({ label, value, styles }: { label: string; value: string; styles: Styles }) {
  return (
    <View style={styles.row}>
      <Text style={[styles.label, { marginBottom: 0, minWidth: 110 }]}>{label}</Text>
      <Text style={styles.code}>{value}</Text>
    </View>
  );
}

function runFirstLine(value: string | null): string | null {
  if (!value) return null;
  const line = value.split("\n")[0]?.trim() ?? "";
  return line.length > 160 ? `${line.slice(0, 157)}…` : line || null;
}

/* --------------------------------------------------------------------------------------------
 * Run row
 * ------------------------------------------------------------------------------------------ */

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
  const duration = run.finishedAt === null ? now - run.startedAt : run.finishedAt - run.startedAt;
  const look = statusLook(run.status);
  return (
    <View style={styles.runRow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${look.label} run at ${new Date(run.startedAt).toLocaleString()}`}
        onPress={() => setOpen((value) => !value)}
      >
        <View style={styles.row}>
          <Icon name={look.icon} size={13} color={toneColor(look.tone, theme)} />
          <Text style={styles.text}>{look.label}</Text>
          <Text style={styles.runTime}>
            {new Date(run.startedAt).toLocaleTimeString()} · {formatDuration(duration)}
            {run.exitCode !== null ? ` · exit ${run.exitCode}` : ""}
            {run.trigger === "manual" ? " · manual" : ""}
          </Text>
          <View style={{ flex: 1 }} />
          <Text style={styles.runTime}>{open ? "less" : "more"}</Text>
        </View>
        {run.reason && !open ? (
          <Text style={styles.runReason} numberOfLines={1}>
            {run.reason}
          </Text>
        ) : null}
      </Pressable>
      {open ? (
        <View style={styles.codeBlock}>
          {run.reason ? <Text style={styles.muted}>{run.reason}</Text> : null}
          {run.error ? <Text style={styles.muted}>error: {run.error}</Text> : null}
          {run.agentId ? <Text style={styles.muted}>agent: {run.agentId}</Text> : null}
          {run.promptTruncated ? <Text style={styles.muted}>prompt truncated to 8 KB</Text> : null}
          {run.prompt ? (
            <View style={{ gap: 2 }}>
              <Text style={styles.section}>PROMPT</Text>
              <Text style={styles.code}>{run.prompt}</Text>
            </View>
          ) : null}
          {run.stdoutTail ? (
            <View style={{ gap: 2 }}>
              <Text style={styles.section}>STDOUT (TAIL)</Text>
              <Text style={styles.code}>{run.stdoutTail}</Text>
            </View>
          ) : null}
          {run.stderrTail ? (
            <View style={{ gap: 2 }}>
              <Text style={styles.section}>STDERR (TAIL)</Text>
              <Text style={styles.code}>{run.stderrTail}</Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/* --------------------------------------------------------------------------------------------
 * Editor
 * ------------------------------------------------------------------------------------------ */

const CRON_PRESETS: Array<{ label: string; expression: string }> = [
  { label: "15 min", expression: "*/15 * * * *" },
  { label: "30 min", expression: "*/30 * * * *" },
  { label: "Hourly", expression: "0 * * * *" },
  { label: "Every 6 h", expression: "0 */6 * * *" },
  { label: "Daily 09:00", expression: "0 9 * * *" },
];
const INTERVAL_PRESETS = [
  { label: "15m", minutes: 15 },
  { label: "30m", minutes: 30 },
  { label: "1h", minutes: 60 },
  { label: "6h", minutes: 360 },
  { label: "24h", minutes: 1_440 },
];

function defaultJob(): Job {
  return {
    id: newJobId(),
    name: "",
    enabled: true,
    schedule: { kind: "cron", expression: "*/30 * * * *" },
    command: "python3",
    args: ["examples/gate.py"],
    cwd: "",
    env: {},
    timeoutMs: 300_000,
    target: { kind: "new", provider: "pi" },
    timeZone: "",
    archivePrevious: false,
  };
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
  keyboardType?: "default" | "numeric";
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
      style={[styles.pill, active ? styles.pillPrimary : null]}
    >
      <Text style={active ? styles.pillPrimaryText : styles.pillText}>{label}</Text>
    </Pressable>
  );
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

function JobEditor({
  job,
  theme,
  styles,
  onCancel,
  onSave,
}: {
  job: Job;
  theme: Theme;
  styles: Styles;
  onCancel: () => void;
  onSave: (job: Job) => void;
}) {
  const [draft, setDraft] = useState<Job>(job);
  const [argsText, setArgsText] = useState(job.args.join("\n"));
  const [envTextValue, setEnvTextValue] = useState(envText(job.env));
  const [everyMinutes, setEveryMinutes] = useState(
    job.schedule.kind === "every" ? formatEveryInput(job.schedule.everyMs) : "30",
  );
  const [advanced, setAdvanced] = useState(
    Boolean(job.cwd || Object.keys(job.env).length || job.timeZone || job.target.kind === "agent"),
  );
  const [error, setError] = useState<string | null>(null);

  const patch = (value: Partial<Job>) => setDraft((current) => ({ ...current, ...value }));
  const patchTarget = (value: Partial<JobTarget>) =>
    setDraft((current) => ({
      ...current,
      target: { ...current.target, ...value } as JobTarget,
    }));

  const submit = () => {
    const args = argsText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const env = parseEnv(envTextValue);
    let schedule: Job["schedule"];
    if (draft.schedule.kind === "every") {
      const minutes = Number(everyMinutes);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        setError("The interval must be a positive number of minutes");
        return;
      }
      schedule = { kind: "every", everyMs: Math.max(1_000, Math.round(minutes * 60_000)) };
    } else {
      const expression = draft.schedule.expression.trim();
      const fields = expression.split(/\s+/u);
      if (fields.length !== 5 || !/^[0-9*/,\-\s]+$/u.test(expression)) {
        setError("Cron needs 5 fields using numbers, * , / , - and comma");
        return;
      }
      schedule = { kind: "cron", expression };
    }
    const next: Job = {
      ...draft,
      args,
      env,
      schedule,
      name: draft.name.trim() || "Untitled job",
      command: draft.command.trim(),
      cwd: draft.cwd.trim(),
      timeZone: draft.timeZone.trim(),
    };
    if (!next.command) {
      setError("Command is required");
      return;
    }
    if (next.target.kind === "new") {
      if (!next.target.provider.trim()) {
        setError("Provider is required for a new agent");
        return;
      }
      next.target = {
        kind: "new",
        provider: next.target.provider.trim(),
        model: next.target.model?.trim() || undefined,
        cwd: next.target.cwd?.trim() || undefined,
      };
    } else if (!next.target.id.trim()) {
      setError("Agent id is required");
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

  const cronActive = draft.schedule.kind === "cron" ? draft.schedule.expression : null;
  const intervalActive =
    draft.schedule.kind === "every" ? Math.round(draft.schedule.everyMs / 60_000) : null;

  return (
    <ScrollView contentContainerStyle={{ padding: 20, gap: 18 }}>
      <Field
        label="Name"
        value={draft.name}
        onChange={(name) => patch({ name })}
        placeholder="Inbox triage"
        styles={styles}
      />

      <View style={{ gap: 8 }}>
        <Text style={styles.section}>SCRIPT</Text>
        <Field
          label="Command (no shell)"
          value={draft.command}
          onChange={(command) => patch({ command })}
          placeholder="python3"
          styles={styles}
        />
        <Field
          label="Arguments · one per line"
          value={argsText}
          onChange={setArgsText}
          placeholder="examples/gate.py"
          multiline
          styles={styles}
        />
      </View>

      <View style={{ gap: 8 }}>
        <Text style={styles.section}>SCHEDULE</Text>
        <View style={styles.wrap}>
          <Choice
            label="Cron"
            active={draft.schedule.kind === "cron"}
            styles={styles}
            onPress={() =>
              patch({
                schedule: { kind: "cron", expression: cronActive ?? "*/30 * * * *" },
              })
            }
          />
          <Choice
            label="Fixed interval"
            active={draft.schedule.kind === "every"}
            styles={styles}
            onPress={() => patch({ schedule: { kind: "every", everyMs: 1_800_000 } })}
          />
        </View>
        {draft.schedule.kind === "cron" ? (
          <>
            <View style={styles.wrap}>
              {CRON_PRESETS.map((preset) => (
                <Choice
                  key={preset.expression}
                  label={preset.label}
                  active={cronActive === preset.expression}
                  styles={styles}
                  onPress={() => patch({ schedule: { kind: "cron", expression: preset.expression } })}
                />
              ))}
            </View>
            <Field
              label="Cron expression · minute hour day month weekday"
              value={draft.schedule.expression}
              onChange={(expression) => patch({ schedule: { kind: "cron", expression } })}
              placeholder="*/30 8-21 * * *"
              styles={styles}
            />
          </>
        ) : (
          <>
            <View style={styles.wrap}>
              {INTERVAL_PRESETS.map((preset) => (
                <Choice
                  key={preset.minutes}
                  label={preset.label}
                  active={intervalActive === preset.minutes}
                  styles={styles}
                  onPress={() => {
                    setEveryMinutes(String(preset.minutes));
                    patch({
                      schedule: { kind: "every", everyMs: preset.minutes * 60_000 },
                    });
                  }}
                />
              ))}
            </View>
            <Field
              label="Minutes between runs"
              value={everyMinutes}
              onChange={(value) => {
                setEveryMinutes(value);
                const minutes = Number(value);
                if (Number.isFinite(minutes) && minutes > 0) {
                  patch({ schedule: { kind: "every", everyMs: Math.round(minutes * 60_000) } });
                }
              }}
              keyboardType="numeric"
              styles={styles}
            />
          </>
        )}
      </View>

      <View style={{ gap: 8 }}>
        <Text style={styles.section}>WHEN THE SCRIPT SAYS GO</Text>
        <Text style={styles.muted}>
          The script prints a small JSON object. Only “launch: true” starts an agent.
        </Text>
        <View style={styles.wrap}>
          <Choice
            label="New agent"
            active={draft.target.kind === "new"}
            styles={styles}
            onPress={() => patchTarget({ kind: "new", provider: "pi" } as JobTarget)}
          />
          <Choice
            label="Existing agent"
            active={draft.target.kind === "agent"}
            styles={styles}
            onPress={() => patchTarget({ kind: "agent", id: "" } as JobTarget)}
          />
        </View>
        {draft.target.kind === "new" ? (
          <Field
            label="Provider (or provider/model)"
            value={draft.target.provider}
            onChange={(provider) => patchTarget({ provider })}
            placeholder="pi"
            styles={styles}
          />
        ) : (
          <Field
            label="Agent id"
            value={draft.target.id}
            onChange={(id) => patchTarget({ id })}
            placeholder="agent id"
            styles={styles}
          />
        )}
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: advanced }}
        onPress={() => setAdvanced((value) => !value)}
        style={styles.accordionHead}
      >
        <Text style={styles.section}>ADVANCED</Text>
        <Text style={styles.muted}>{advanced ? "Hide" : "Show"}</Text>
      </Pressable>

      {advanced ? (
        <View style={{ gap: 12 }}>
          <Field
            label="Working directory · supports ${VAR}"
            value={draft.cwd}
            onChange={(cwd) => patch({ cwd })}
            placeholder="defaults to the daemon's directory"
            styles={styles}
          />
          <Field
            label="Environment · KEY=VALUE per line"
            value={envTextValue}
            onChange={setEnvTextValue}
            placeholder="DOORMAN_DEMO_TRIGGER=/tmp/doorman-trigger"
            multiline
            styles={styles}
          />
          <Field
            label="Timeout · seconds"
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
          {draft.schedule.kind === "cron" ? (
            <Field
              label="Time zone · IANA, empty = daemon local"
              value={draft.timeZone}
              onChange={(timeZone) => patch({ timeZone })}
              placeholder="Asia/Shanghai"
              styles={styles}
            />
          ) : null}
          {draft.target.kind === "new" ? (
            <>
              <Field
                label="Model · optional"
                value={draft.target.model ?? ""}
                onChange={(model) => patchTarget({ model })}
                placeholder="first listed model when empty"
                styles={styles}
              />
              <Field
                label="Agent working directory · optional"
                value={draft.target.cwd ?? ""}
                onChange={(cwd) => patchTarget({ cwd })}
                placeholder="defaults to the job's directory"
                styles={styles}
              />
            </>
          ) : null}
          <Choice
            label={draft.archivePrevious ? "Archive previous agent: on" : "Archive previous agent: off"}
            active={draft.archivePrevious}
            styles={styles}
            onPress={() => patch({ archivePrevious: !draft.archivePrevious })}
          />
        </View>
      ) : null}

      {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{error}</Text> : null}
      <View style={styles.wrap}>
        <Button label="Save job" primary onPress={submit} styles={styles} />
        <Button label="Cancel" onPress={onCancel} styles={styles} />
      </View>
    </ScrollView>
  );
}

/* --------------------------------------------------------------------------------------------
 * Export / import
 * ------------------------------------------------------------------------------------------ */

function JobsJsonPanel({
  mode,
  jobs,
  theme,
  styles,
  onClose,
  onImport,
}: {
  mode: "export" | "import";
  jobs: Job[];
  theme: Theme;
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
    const value = (validated.data as { jobs: Job[] }).jobs;
    setError(null);
    await onImport(value);
  };

  return (
    <ScrollView contentContainerStyle={{ padding: 20, gap: 12 }}>
      <Text style={styles.muted}>
        {mode === "export"
          ? "Copy this JSON. ${VAR} placeholders stay literal so jobs move between machines."
          : "Paste a jobs document. Fields you leave out use their defaults."}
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
      {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{error}</Text> : null}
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
    </ScrollView>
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