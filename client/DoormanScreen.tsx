import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type PluginClientContext,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { Modal, SidebarRow, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  type TextStyle,
  type ViewStyle,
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
 * Small helpers
 * ------------------------------------------------------------------------------------------ */

const MONO = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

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
  if (at === null) return "not scheduled";
  const delta = at - now;
  const abs = Math.abs(delta);
  if (abs < 45_000) return delta >= 0 ? "in a moment" : "just now";
  const text =
    abs < 3_600_000
      ? formatDuration(abs)
      : new Date(at).toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        });
  return delta >= 0 ? `in ${text}` : `${text} ago`;
}

function statusLabel(status: RunStatus | null): string {
  switch (status) {
    case "running":
      return "running";
    case "launched":
      return "launched";
    case "quiet":
      return "quiet";
    case "failed":
      return "failed";
    case "invalid_contract":
      return "invalid contract";
    case "launch_failed":
      return "launch failed";
    default:
      return "never run";
  }
}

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

function statusColor(status: RunStatus | null, theme: Theme): string {
  switch (status) {
    case "running":
      return theme.colors.accent;
    case "launched":
      return theme.colors.statusSuccess;
    case "quiet":
      return theme.colors.foregroundMuted;
    case "failed":
    case "launch_failed":
    case "invalid_contract":
      return theme.colors.statusDanger;
    default:
      return theme.colors.border;
  }
}

/** A compact reading of the common cron shapes; anything else shows the raw expression too. */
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
  if (minuteStep && all([hour, dom, month, dow])) {
    return `every ${minuteStep[1]} min`;
  }
  const numeric = (value: string) => /^\d+$/u.test(value);
  if (numeric(minute) && hour === "*" && all([dom, month, dow])) {
    return `hourly at :${pad(Number(minute))}`;
  }
  if (numeric(minute) && numeric(hour) && all([dom, month, dow])) {
    return `daily at ${pad(Number(hour))}:${pad(Number(minute))}`;
  }
  if (numeric(minute) && numeric(hour) && all([month]) && !all([dom, dow])) {
    return `${expression} (${pad(Number(hour))}:${pad(Number(minute))})`;
  }
  return `cron ${expression}`;
}

function jobLookup(runtimes: JobRuntime[], jobId: string): JobRuntime | undefined {
  return runtimes.find((runtime) => runtime.jobId === jobId);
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

  const jobs: Job[] = settings.status === "ready" ? settings.values.jobs : [];
  const [selectedId, setSelectedId] = useState<string | null>(params.jobId ?? null);
  const [editorKey, setEditorKey] = useState<string | null>(null);
  const [editingJob, setEditingJob] = useState<Job | null>(null);
  const [showJson, setShowJson] = useState<"export" | "import" | null>(null);
  const [deletingJob, setDeletingJob] = useState<Job | null>(null);

  const selected = jobs.find((job) => job.id === selectedId) ?? jobs[0];
  const jobId = selected?.id;

  const stateQuery = useQuery({
    queryKey: ["doorman", "state", jobId ?? null],
    queryFn: () => stateRpc({ jobId, limit: 20 }),
    refetchInterval: 5_000,
  });
  const state = stateQuery.data;

  const clearBadge = useMutation({
    mutationFn: () => clearBadgeRpc({}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["doorman"] });
    },
  });
  useEffect(() => {
    clearBadge.mutate();
    // Clear once per screen mount, as the failure badge says.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runNow = useMutation({
    mutationFn: (id: string) => runNowRpc({ jobId: id }),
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
      toast.error(settings.saveError ?? "Could not save jobs (another client may have changed them)");
    }
    return saved;
  };

  const setEnabled = async (job: Job, enabled: boolean) => {
    const next = jobs.map((item) => (item.id === job.id ? { ...item, enabled } : item));
    if (await saveJobs(next)) {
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
      setEditorKey(null);
      setSelectedId(job.id);
      toast.show(exists ? "Job updated" : "Job created", { variant: "success" });
    }
  };

  const styles = useMemo(() => {
    const base = buildDetailStyles(theme, layout.compact);
    return {
      ...base,
      screen: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
      },
      list: {
        width: layout.compact ? ("100%" as const) : 280,
        maxHeight: layout.compact ? 260 : undefined,
        borderRightWidth: layout.compact ? 0 : 1,
        borderBottomWidth: layout.compact ? 1 : 0,
        borderColor: theme.colors.border,
      },
      listHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        padding: 12,
        borderBottomWidth: 1,
        borderColor: theme.colors.border,
        gap: 8,
      },
      detail: { flex: 1, minWidth: 0 },
      detailScroll: { padding: 20, gap: 16 },
      title: { ...base.text, fontSize: 20, fontWeight: "600" as const },
      wrap: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      card: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        padding: 14,
        gap: 10,
      },
      jobRow: {
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderColor: theme.colors.border,
        gap: 4,
      },
    };
  }, [theme, layout.compact]);

  const runtime = jobId ? jobLookup(state?.jobs ?? [], jobId) : undefined;
  const runs = state?.recentRuns ?? [];

  return (
    <View style={styles.screen}>
      <View style={styles.list}>
        <View style={styles.listHeader}>
          <Text style={styles.title}>Doorman</Text>
          <View style={styles.row}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Import jobs"
              style={styles.pill}
              onPress={() => setShowJson("import")}
            >
              <Text style={styles.pillText}>Import</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="New job"
              style={styles.pillPrimary}
              onPress={() => {
                setEditingJob(defaultJob());
                setEditorKey("new");
              }}
            >
              <Text style={styles.pillPrimaryText}>New job</Text>
            </Pressable>
          </View>
        </View>
        <ScrollView>
          {jobs.length === 0 ? (
            <View style={{ padding: 16, gap: 6 }}>
              <Text style={styles.text}>No jobs yet.</Text>
              <Text style={styles.muted}>
                Create one that runs a script. The script decides whether an agent starts.
              </Text>
            </View>
          ) : null}
          {jobs.map((job) => {
            const jobRuntime = jobLookup(state?.jobs ?? [], job.id);
            const active = job.id === jobId;
            const color = jobRuntime?.running
              ? theme.colors.accent
              : statusColor(jobRuntime?.lastStatus ?? null, theme);
            return (
              <Pressable
                key={job.id}
                accessibilityRole="button"
                accessibilityLabel={`Job ${job.name}`}
                onPress={() => setSelectedId(job.id)}
                style={{
                  ...styles.jobRow,
                  backgroundColor: active ? theme.colors.surface2 : "transparent",
                }}
              >
                <View style={styles.row}>
                  <View style={[styles.dot, { backgroundColor: color }]} />
                  <Text style={[styles.text, { flex: 1, fontWeight: active ? "600" : "400" }]}>
                    {job.name}
                  </Text>
                  {job.enabled ? null : <Text style={styles.muted}>paused</Text>}
                </View>
                <Text style={styles.muted}>
                  {describeSchedule(job)} · next{" "}
                  {formatRelative(jobRuntime?.nextRunAt ?? null, state?.now ?? Date.now())}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      <View style={styles.detail}>
        {settings.status === "loading" ? (
          <View style={{ padding: 20 }}>
            <Text style={styles.muted}>Loading jobs…</Text>
          </View>
        ) : settings.status === "error" || settings.status === "invalid" ? (
          <View style={{ padding: 20, gap: 8 }}>
            <Text style={styles.text}>Job settings are unavailable.</Text>
            <Text style={styles.muted}>
              {settings.status === "invalid" ? settings.error : settings.status === "error" ? settings.error : ""}
            </Text>
            <Pressable style={styles.pill} accessibilityRole="button" onPress={() => void settings.reset()}>
              <Text style={styles.pillText}>Reset to defaults</Text>
            </Pressable>
          </View>
        ) : selected ? (
          <ScrollView contentContainerStyle={styles.detailScroll}>
            <View style={styles.row}>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={styles.title}>{selected.name}</Text>
                <Text style={styles.muted}>
                  {describeSchedule(selected)} · {selected.enabled ? "enabled" : "paused"}
                </Text>
              </View>
              <View style={styles.wrap}>
                <Pressable
                  accessibilityRole="button"
                  style={styles.pillPrimary}
                  onPress={() => runNow.mutate(selected.id)}
                  disabled={runNow.isPending || Boolean(runtime?.running)}
                >
                  <Text style={styles.pillPrimaryText}>
                    {runtime?.running ? "Running…" : "Run now"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={styles.pill}
                  onPress={() => void setEnabled(selected, !selected.enabled)}
                >
                  <Text style={styles.pillText}>{selected.enabled ? "Pause" : "Enable"}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={styles.pill}
                  onPress={() => {
                    setEditingJob(selected);
                    setEditorKey(selected.id);
                  }}
                >
                  <Text style={styles.pillText}>Edit</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={styles.pill}
                  onPress={() => setDeletingJob(selected)}
                >
                  <Text style={styles.pillText}>Delete</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  style={styles.pill}
                  onPress={() => setShowJson("export")}
                >
                  <Text style={styles.pillText}>Export</Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.card}>
              <View style={styles.row}>
                <View style={[styles.dot, { backgroundColor: statusColor(runtime?.lastStatus ?? null, theme) }]} />
                <Text style={styles.text}>
                  {runtime?.running ? "Running now" : statusLabel(runtime?.lastStatus ?? null)}
                </Text>
                <Text style={styles.muted}>
                  · next {formatRelative(runtime?.nextRunAt ?? null, state?.now ?? Date.now())}
                </Text>
              </View>
              <Text style={styles.muted}>
                Last run {formatRelative(runtime?.lastRunAt ?? null, state?.now ?? Date.now())}
                {runtime?.consecutiveFailures
                  ? ` · ${runtime.consecutiveFailures} consecutive failure${runtime.consecutiveFailures === 1 ? "" : "s"}`
                  : ""}
              </Text>
            </View>

            <View style={styles.card}>
              <Text style={styles.section}>COMMAND</Text>
              <Text style={styles.mono}>
                {[selected.command, ...selected.args].join(" ")}
              </Text>
              <Text style={styles.muted}>cwd: {selected.cwd || "(daemon working directory)"}</Text>
              <Text style={styles.muted}>
                timeout: {formatDuration(selected.timeoutMs)}
                {selected.timeZone ? ` · zone: ${selected.timeZone}` : ""}
              </Text>
              {Object.keys(selected.env).length ? (
                <Text style={styles.mono}>
                  {Object.entries(selected.env)
                    .map(([key, value]) => `${key}=${value}`)
                    .join("\n")}
                </Text>
              ) : null}
              <Text style={styles.muted}>
                target:{" "}
                {selected.target.kind === "new"
                  ? `new agent · ${selected.target.provider}${selected.target.model ? `/${selected.target.model}` : ""}`
                  : `agent ${selected.target.id}`}
                {selected.archivePrevious ? " · archive previous" : ""}
              </Text>
            </View>

            <View style={{ gap: 8 }}>
              <Text style={styles.section}>RECENT RUNS</Text>
              {runs.length === 0 ? (
                <Text style={styles.muted}>No runs recorded yet.</Text>
              ) : null}
              {runs
                .slice()
                .reverse()
                .map((run) => (
                  <RunRow key={run.runId} run={run} theme={theme} styles={styles} now={state?.now ?? Date.now()} />
                ))}
            </View>
          </ScrollView>
        ) : (
          <View style={{ padding: 20 }}>
            <Text style={styles.muted}>Create a job to get started.</Text>
          </View>
        )}
      </View>

      <Modal
        title={editingJob && jobs.some((job) => job.id === editingJob.id) ? "Edit job" : "New job"}
        open={editingJob !== null}
        onOpenChange={(open) => {
          if (!open) {
            setEditingJob(null);
            setEditorKey(null);
          }
        }}
      >
        {editingJob ? (
          <JobEditor
            key={editorKey ?? "editor"}
            job={editingJob}
            theme={theme}
            onCancel={() => {
              setEditingJob(null);
              setEditorKey(null);
            }}
            onSave={(job) => void saveEdited(job)}
          />
        ) : null}
      </Modal>

      <Modal
        title={showJson === "export" ? "Export jobs JSON" : "Import jobs JSON"}
        open={showJson !== null}
        onOpenChange={(open) => {
          if (!open) setShowJson(null);
        }}
      >
        {showJson ? (
          <JobsJsonPanel
            mode={showJson}
            jobs={jobs}
            theme={theme}
            onClose={() => setShowJson(null)}
            onImport={async (next) => {
              if (await saveJobs(next)) {
                setShowJson(null);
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
          <View style={{ gap: 12 }}>
            <Text style={styles.text}>
              Delete “{deletingJob.name}”? Its run history stays on disk.
            </Text>
            <View style={styles.wrap}>
              <Pressable
                accessibilityRole="button"
                style={styles.pillPrimary}
                onPress={() => void removeJob(deletingJob)}
              >
                <Text style={styles.pillPrimaryText}>Delete</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={styles.pill}
                onPress={() => setDeletingJob(null)}
              >
                <Text style={styles.pillText}>Cancel</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </Modal>
    </View>
  );
}

/* --------------------------------------------------------------------------------------------
 * Run row
 * ------------------------------------------------------------------------------------------ */

function RunRow({
  run,
  theme,
  styles,
  now,
}: {
  run: RunRecord;
  theme: Theme;
  styles: ReturnType<typeof buildDetailStyles>;
  now: number;
}) {
  const [open, setOpen] = useState(false);
  const duration =
    run.finishedAt === null ? now - run.startedAt : run.finishedAt - run.startedAt;
  return (
    <View style={styles.codeBlock}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Run ${statusLabel(run.status)}`}
        onPress={() => setOpen((value) => !value)}
        style={styles.row}
      >
        <View style={[styles.dot, { backgroundColor: statusColor(run.status, theme) }]} />
        <Text style={styles.text}>{statusLabel(run.status)}</Text>
        <Text style={styles.muted}>
          {new Date(run.startedAt).toLocaleTimeString()} · {formatDuration(duration)}
          {run.exitCode !== null ? ` · exit ${run.exitCode}` : ""}
        </Text>
        <Text style={[styles.muted, { marginLeft: "auto" }]}>{open ? "hide" : "logs"}</Text>
      </Pressable>
      {run.reason ? <Text style={styles.muted}>{run.reason}</Text> : null}
      {run.agentId ? (
        <Text style={styles.muted}>agent: {run.agentId}</Text>
      ) : null}
      {run.promptTruncated ? (
        <Text style={styles.muted}>prompt truncated to 8 KB</Text>
      ) : null}
      {open ? (
        <View style={{ gap: 6 }}>
          {run.error ? <Text style={styles.muted}>error: {run.error}</Text> : null}
          {run.prompt ? (
            <View style={{ gap: 2 }}>
              <Text style={styles.section}>PROMPT</Text>
              <Text style={styles.mono}>{run.prompt}</Text>
            </View>
          ) : null}
          {run.stdoutTail ? (
            <View style={{ gap: 2 }}>
              <Text style={styles.section}>STDOUT (TAIL)</Text>
              <Text style={styles.mono}>{run.stdoutTail}</Text>
            </View>
          ) : null}
          {run.stderrTail ? (
            <View style={{ gap: 2 }}>
              <Text style={styles.section}>STDERR (TAIL)</Text>
              <Text style={styles.mono}>{run.stderrTail}</Text>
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

function buildDetailStyles(theme: Theme, compact: boolean) {
  const text: TextStyle = { color: theme.colors.foreground, fontSize: 13 };
  return {
    text,
    muted: { ...text, color: theme.colors.foregroundMuted },
    section: { ...text, fontSize: 11, color: theme.colors.foregroundMuted, letterSpacing: 0.6 },
    row: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
    dot: { width: 8, height: 8, borderRadius: 4 },
    mono: { ...text, fontFamily: MONO, fontSize: 11 },
    codeBlock: {
      backgroundColor: theme.colors.surface2,
      borderRadius: 8,
      padding: 10,
      gap: 4,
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
    label: { ...text, fontSize: 12, color: theme.colors.foregroundMuted, marginBottom: 4 },
    pill: {
      paddingHorizontal: 10,
      paddingVertical: 6,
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
    pillText: { ...text, fontSize: 12 },
    pillPrimaryText: { ...text, fontSize: 12, color: theme.colors.accentForeground },
    compact,
  } as const;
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
  styles: ReturnType<typeof buildDetailStyles>;
}) {
  return (
    <View style={{ gap: 4 }}>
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
        style={[styles.input, multiline ? { minHeight: 72, textAlignVertical: "top" } : null]}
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
  styles: ReturnType<typeof buildDetailStyles>;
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

function defaultJob(): Job {
  return {
    id: newJobId(),
    name: "New job",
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

function JobEditor({
  job,
  theme,
  onCancel,
  onSave,
}: {
  job: Job;
  theme: Theme;
  onCancel: () => void;
  onSave: (job: Job) => void;
}) {
  const styles = buildDetailStyles(theme, false);
  const [draft, setDraft] = useState<Job>(job);
  const [argsText, setArgsText] = useState(job.args.join("\n"));
  const [envTextValue, setEnvTextValue] = useState(envText(job.env));
  const [everyMinutes, setEveryMinutes] = useState(
    job.schedule.kind === "every" ? String(job.schedule.everyMs / 60_000) : "30",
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
        setError("Interval must be a positive number of minutes");
        return;
      }
      schedule = { kind: "every", everyMs: Math.max(1_000, Math.round(minutes * 60_000)) };
    } else {
      const fields = draft.schedule.expression.trim().split(/\s+/u);
      if (fields.length !== 5 || !/^[0-9*/,\-\s]+$/u.test(draft.schedule.expression)) {
        setError("Cron needs 5 fields using numbers, *, /, - and ,");
        return;
      }
      schedule = { kind: "cron", expression: draft.schedule.expression.trim() };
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

  return (
    <ScrollView contentContainerStyle={{ padding: 20, gap: 14 }}>
      <Field
        label="Name"
        value={draft.name}
        onChange={(name) => patch({ name })}
        styles={styles}
      />
      <View style={{ gap: 6 }}>
        <Text style={styles.label}>Schedule</Text>
        <View style={styles.row}>
          <Choice
            label="Cron"
            active={draft.schedule.kind === "cron"}
            styles={styles}
            onPress={() =>
              patch({
                schedule: {
                  kind: "cron",
                  expression:
                    draft.schedule.kind === "cron" ? draft.schedule.expression : "*/30 * * * *",
                },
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
            <Field
              label="Cron (minute hour day month weekday)"
              value={draft.schedule.expression}
              onChange={(expression) => patch({ schedule: { kind: "cron", expression } })}
              placeholder="*/30 8-21 * * *"
              styles={styles}
            />
            <Field
              label="Time zone (IANA, empty = daemon local)"
              value={draft.timeZone}
              onChange={(timeZone) => patch({ timeZone })}
              placeholder="Asia/Shanghai"
              styles={styles}
            />
          </>
        ) : (
          <Field
            label="Every (minutes)"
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
        )}
      </View>
      <Field
        label="Command (not run through a shell)"
        value={draft.command}
        onChange={(command) => patch({ command })}
        placeholder="python3"
        styles={styles}
      />
      <Field
        label="Arguments (one per line)"
        value={argsText}
        onChange={setArgsText}
        placeholder="examples/gate.py"
        multiline
        styles={styles}
      />
      <Field
        label="Working directory (supports ${VAR})"
        value={draft.cwd}
        onChange={(cwd) => patch({ cwd })}
        placeholder="/path/to/project"
        styles={styles}
      />
      <Field
        label="Environment (KEY=VALUE per line, supports ${VAR})"
        value={envTextValue}
        onChange={setEnvTextValue}
        placeholder="DOORMAN_DEMO_TRIGGER=/tmp/doorman-trigger"
        multiline
        styles={styles}
      />
      <Field
        label="Timeout (seconds)"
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

      <View style={{ gap: 6 }}>
        <Text style={styles.label}>Launch target</Text>
        <View style={styles.row}>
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
          <>
            <Field
              label="Provider (or provider/model)"
              value={draft.target.provider}
              onChange={(provider) => patchTarget({ provider })}
              placeholder="pi"
              styles={styles}
            />
            <Field
              label="Model (optional)"
              value={draft.target.model ?? ""}
              onChange={(model) => patchTarget({ model })}
              placeholder="first listed model when empty"
              styles={styles}
            />
            <Field
              label="Agent cwd (optional)"
              value={draft.target.cwd ?? ""}
              onChange={(cwd) => patchTarget({ cwd })}
              placeholder="defaults to the job's cwd"
              styles={styles}
            />
          </>
        ) : (
          <Field
            label="Agent id"
            value={draft.target.id}
            onChange={(id) => patchTarget({ id })}
            placeholder="agent id"
            styles={styles}
          />
        )}
        <Choice
          label={draft.archivePrevious ? "Archive previous agent: on" : "Archive previous agent: off"}
          active={draft.archivePrevious}
          styles={styles}
          onPress={() => patch({ archivePrevious: !draft.archivePrevious })}
        />
      </View>

      {error ? <Text style={{ ...styles.text, color: theme.colors.statusDanger }}>{error}</Text> : null}
      <View style={styles.row}>
        <Pressable accessibilityRole="button" style={styles.pillPrimary} onPress={submit}>
          <Text style={styles.pillPrimaryText}>Save</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={styles.pill} onPress={onCancel}>
          <Text style={styles.pillText}>Cancel</Text>
        </Pressable>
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
  onClose,
  onImport,
}: {
  mode: "export" | "import";
  jobs: Job[];
  theme: Theme;
  onClose: () => void;
  onImport: (jobs: Job[]) => Promise<void>;
}) {
  const styles = buildDetailStyles(theme, false);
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
    const jobsValue = (validated.data as { jobs: Job[] }).jobs;
    setError(null);
    await onImport(jobsValue);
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
        style={[styles.input, { minHeight: 240, fontFamily: MONO, fontSize: 11, textAlignVertical: "top" }]}
      />
      {error ? <Text style={{ ...styles.text, color: theme.colors.statusDanger }}>{error}</Text> : null}
      <View style={styles.row}>
        {mode === "import" ? (
          <Pressable accessibilityRole="button" style={styles.pillPrimary} onPress={() => void importJobs()}>
            <Text style={styles.pillPrimaryText}>Import</Text>
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            style={styles.pillPrimary}
            onPress={() => {
              copyText(text).then(
                () => toast.show("Copied", { variant: "success" }),
                (copyError: unknown) =>
                  toast.error(copyError instanceof Error ? copyError.message : String(copyError)),
              );
            }}
          >
            <Text style={styles.pillPrimaryText}>Copy</Text>
          </Pressable>
        )}
        <Pressable accessibilityRole="button" style={styles.pill} onPress={onClose}>
          <Text style={styles.pillText}>Close</Text>
        </Pressable>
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
  const styles = useMemo(
    () => ({
      badge: {
        minWidth: 18,
        height: 18,
        borderRadius: 9,
        paddingHorizontal: 5,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: theme.colors.statusDanger,
      } as ViewStyle,
      badgeText: { color: "#fff", fontSize: 11, fontWeight: "600" } as TextStyle,
    }),
    [theme],
  );
  return (
    <SidebarRow
      icon="DoorOpen"
      label="Doorman"
      active={currentScreen?.screenId === "doorman"}
      trailing={
        count > 0 ? (
          <View style={styles.badge}>
            <Text style={styles.badgeText}>{count > 99 ? "99+" : count}</Text>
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