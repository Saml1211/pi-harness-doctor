import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const JEV_MODEL = "jev-latest";

const ALLOWED_MACOS_SOUNDS = new Set([
  "Basso", "Blow", "Bottle", "Frog", "Funk", "Glass", "Hero", "Morse", "Ping", "Pop", "Purr", "Sosumi", "Submarine", "Tink",
]);

export interface ProbeResult {
  name: string;
  ok: boolean;
  message: string;
  latencyMs?: number;
  /** Not applicable on this platform: shown, but excluded from the pass count. */
  na?: boolean;
}

export interface DoctorOptions {
  /** Pi's registry (getAllTools/getCommands/getSettings); lets detection see package-installed extensions. */
  pi?: Partial<Pick<ExtensionAPI, "getAllTools" | "getCommands" | "getSettings">>;
  platform?: NodeJS.Platform;
  /** Home directory to inspect instead of the real one (tests). */
  home?: string;
}

export interface DoctorReport {
  timestamp: string;
  totalOk: number;
  totalProbes: number;
  probes: ProbeResult[];
  markdown: string;
}

function resolveJevApiKey(home = homedir()): string | undefined {
  if (process.env.TYPESAFE_API_KEY?.trim()) {
    return process.env.TYPESAFE_API_KEY.trim();
  }
  try {
    const configPath = join(home, ".pi/agent/pi-jev.json");
    if (existsSync(configPath)) {
      const cfg = JSON.parse(readFileSync(configPath, "utf8"));
      if (cfg.apiKey?.trim()) return cfg.apiKey.trim();
      if (cfg.apiKeyFile) {
        const keyFilePath = cfg.apiKeyFile.replace(/^~(?=$|\/)/, home);
        if (existsSync(keyFilePath)) {
          return readFileSync(keyFilePath, "utf8").trim();
        }
      }
    }
  } catch {}
  return undefined;
}

export function playAudioChime(sound = "Glass"): boolean {
  if (process.platform !== "darwin") return false;
  // Strict allowlist validation prevents path traversal
  if (!ALLOWED_MACOS_SOUNDS.has(sound)) return false;

  const soundPath = `/System/Library/Sounds/${sound}.aiff`;
  if (!existsSync(soundPath) || !existsSync("/usr/bin/afplay")) return false;

  try {
    const child = spawn("/usr/bin/afplay", [soundPath], {
      detached: true,
      stdio: "ignore",
    });
    // Critical: attach error handler before unref to prevent unhandled node error events
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// ponytail: mirrors self-compact's resolveConfig (same env vars, defaults, ordering rule) instead of
// importing it, since the extensions ship as separate repos. Update both if the thresholds change.
export function selfCompactThresholds(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const pct = (v: any, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 10 && n <= 99 ? Math.round(n) : d;
  };

  // Try reading ~/.pi/agent/self-compact.json if available
  let fileCfg: any = {};
  try {
    const cfgPath = env.PI_SELF_COMPACT_CONFIG_FILE || join(home, ".pi/agent/self-compact.json");
    if (existsSync(cfgPath)) fileCfg = JSON.parse(readFileSync(cfgPath, "utf8")) || {};
  } catch {}

  const enabled = env.PI_SELF_COMPACT_ENABLED !== undefined
    ? !["false", "0", "off", "no"].includes(env.PI_SELF_COMPACT_ENABLED.trim().toLowerCase())
    : fileCfg.enabled ?? true;

  let nudge = pct(env.PI_SELF_COMPACT_WARNING_PCT, pct(fileCfg.nudgePct ?? fileCfg.warningPct, 75));
  let auto = pct(env.PI_SELF_COMPACT_AUTO_PCT, pct(fileCfg.autoCompactPct ?? fileCfg.autoPct, 88));
  let force = pct(env.PI_SELF_COMPACT_FORCE_PCT, pct(fileCfg.forcePct, 94));

  const winEnv = env.PI_SELF_COMPACT_WORKING_WINDOW ?? fileCfg.workingWindowTokens ?? fileCfg.workingWindow;
  const cap = /^\d+$/.test(String(winEnv ?? "")) && Number.isSafeInteger(Number(winEnv)) ? Number(winEnv) : 0; // mirrors self-compact (default 0 = uncapped)
  if (!(nudge < auto && auto < force)) [nudge, auto, force] = [75, 88, 94];

  const status = enabled ? "" : " [DISABLED]";
  return `Nudge ${nudge}%, Auto-compact ${auto}%, Force ${force}% of ${cap ? `min(window, ${cap / 1000}K)` : "the whole window"}${status}`;
}

// Installed = registered with Pi by an extension (also true for `pi install` packages) OR the legacy
// extensions/<file> exists. getCommands() also lists prompt templates and skills, and getAllTools() lists
// built-ins, so a bare name match is not enough: commands must have source "extension", tools must not be built-in.
function detect(pi: DoctorOptions["pi"], extDir: string, file: string, tools: string[], commands: string[]): "loaded" | "file present" | null {
  try {
    const t = new Set(pi?.getAllTools?.().filter((x) => !String((x as any).sourceInfo?.path ?? "").startsWith("builtin:")).map((x) => x.name));
    const c = new Set(pi?.getCommands?.().filter((x) => x.source === "extension").map((x) => x.name));
    if (tools.some((n) => t.has(n)) || commands.some((n) => c.has(n))) return "loaded";
  } catch {}
  return existsSync(join(extDir, file)) ? "file present" : null;
}

const notFound = (file: string) => `Not registered with Pi and ~/.pi/agent/extensions/${file} not found`;

// Every subprocess probe is synchronous, so a hung executable must be killed rather than block Pi.
const PROBE_TIMEOUT_MS = 3000;

// No shell: cmd.exe on Windows does not honour single quotes.
function runs(cmd: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync(cmd, args, { stdio: [input === undefined ? "ignore" : "pipe", "ignore", "ignore"], input, env, windowsHide: true, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL" });
    return true;
  } catch {
    return false;
  }
}

// Windows: `bash` on PATH may be WSL, so probe the shell Pi itself would use (Git Bash by default).
async function shellWorks(win: boolean, shellPath?: string): Promise<boolean> {
  if (!win) return runs("bash", ["-c", "exit 0"]);
  const host = await import("@earendil-works/pi-coding-agent").catch(() => undefined);
  // A standalone test may have no Pi SDK; do not mask a broken *configured* shell with fallback Git Bash.
  if (!host?.getShellConfig) return runs(shellPath ?? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"), ["-c", "exit 0"]);
  try {
    const c = host.getShellConfig(shellPath);
    if (c.commandTransport === "stdin") return runs(c.shell, c.args, "exit 0\n");
    if (c.commandTransport === "env") {
      const key = host.SHELL_COMMAND_ENV_VAR;
      return typeof key === "string" && !!key && runs(c.shell, c.args, undefined, { ...process.env, [key]: "exit 0" });
    }
    return runs(c.shell, [...c.args, "exit 0"]);
  } catch { return false; }
}

export async function runHarnessDoctor(cwd = process.cwd(), opts: DoctorOptions = {}): Promise<DoctorReport> {
  const probes: ProbeResult[] = [];
  const home = opts.home ?? homedir();
  const extDir = join(home, ".pi/agent/extensions");
  const { pi } = opts;
  const win = (opts.platform ?? process.platform) === "win32";

  // 1. self-compact probe
  const t0 = Date.now();
  const sc = detect(pi, extDir, "self-compact.ts", ["self_compact"], ["self-compact"]);
  const stateDir = process.env.PI_SELF_COMPACT_STATE_DIR || join(home, ".pi/state/continuation-notes"); // matches self-compact
  probes.push({
    name: "self-compact",
    ok: !!sc,
    message: sc
      ? `Installed (${sc}; ${selfCompactThresholds()} | State: ${stateDir})`
      : notFound("self-compact.ts"),
    latencyMs: Date.now() - t0,
  });

  // 2. auto-validate probe
  const t1 = Date.now();
  const av = detect(pi, extDir, "auto-validate.ts", [], ["auto-validate"]);
  const bunBin = existsSync(join(home, ".bun/bin/bun")) ? join(home, ".bun/bin/bun") : "bun";
  const bunOk = runs(bunBin, ["--version"]);
  // Probe exactly the interpreter auto-validate invokes (python on win32: python3 is often a Store stub).
  const py = win ? "python" : "python3";
  const pyOk = runs(py, ["-I", "-c", "import sys"]);
  const shOk = await shellWorks(win, pi?.getSettings?.().shellPath);

  const avOk = !!av && bunOk && pyOk && shOk;
  probes.push({
    name: "auto-validate",
    ok: avOk,
    message: avOk
      ? `Installed (${av}); checker binaries present (bun, ${win ? "python" : "python3"}, ${win ? "shell" : "bash"})`
      : [
          av ? "" : notFound("auto-validate.ts"),
          bunOk && pyOk && shOk ? "" : `Missing components: ${[!bunOk && "bun", !pyOk && py, !shOk && "bash"].filter(Boolean).join(" ")}`,
        ].filter(Boolean).join("; "),
    latencyMs: Date.now() - t1,
  });

  // 3. prime probe
  const t2 = Date.now();
  const prime = detect(pi, extDir, "prime.ts", ["prime"], ["prime"]);
  let gitBranch = "unknown";
  // No shell, so the timeout kills git itself rather than a wrapper shell that leaves git holding the pipe.
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL" }).trim();
  try {
    gitBranch = git(["branch", "--show-current"]) || "main";
  } catch {
    try {
      gitBranch = git(["rev-parse", "--abbrev-ref", "HEAD"]) || "main";
    } catch {}
  }
  const primeOk = !!prime && gitBranch !== "unknown";
  probes.push({
    name: "prime",
    ok: primeOk,
    message: primeOk
      ? `Installed (${prime}; git branch here: ${gitBranch})`
      : !prime ? notFound("prime.ts") : "Git unreachable (no branch here)",
    latencyMs: Date.now() - t2,
  });

  // 4. cmux-race probe
  const t3 = Date.now();
  const cmux = detect(pi, extDir, "cmux-race.ts", ["cmux_race"], ["cmux-race"]);
  const cmuxSocket = process.env.CMUX_SOCKET_PATH;
  // An env var alone, or an ordinary file at that path, is not a socket (still not a connectivity test)
  let socketExists = false;
  try {
    socketExists = Boolean(cmuxSocket) && statSync(cmuxSocket!).isSocket();
  } catch {}
  probes.push({
    name: "cmux-race",
    ok: win || (!!cmux && socketExists),
    na: win,
    message: win
      ? "Not applicable on Windows (cmux is macOS-only)"
      : !cmux
      ? notFound("cmux-race.ts")
      : socketExists
      ? `Installed (${cmux}); cmux socket present (not connected to)`
      : cmuxSocket
      ? `Installed (${cmux}); CMUX_SOCKET_PATH is not a socket`
      : `Installed (${cmux}); not inside cmux (no socket)`,
    latencyMs: Date.now() - t3,
  });

  // 5. adw probe
  const t4 = Date.now();
  const adw = detect(pi, extDir, "adw.ts", ["adw"], ["adw"]);
  probes.push({
    name: "adw (verification gate)",
    ok: !!adw,
    message: adw
      ? `Installed (${adw}; verification gate: Jev scope, tests, diff stat, readiness)`
      : notFound("adw.ts"),
    latencyMs: Date.now() - t4,
  });

  // 6. TypeSafe Jev System One probe
  const t5 = Date.now();
  const jevApiKey = resolveJevApiKey(home);
  let jevOk = false;
  let jevLatency = 0;
  if (jevApiKey) {
    const pingController = new AbortController();
    const pingTimer = setTimeout(() => pingController.abort(), 3500);
    try {
      const res = await fetch(JEV_ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer ${jevApiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          state: "ping",
          model: JEV_MODEL,
          questions: { is_healthy: { type: "noul", instructions: "Is this probe healthy?" } },
        }),
        signal: pingController.signal,
      });
      if (res.ok) {
        const json = (await res.json()) as any;
        const noul = json?.answers?.is_healthy?.noul;
        if (typeof noul === "number" && Number.isFinite(noul)) {
          jevOk = true;
          jevLatency = Date.now() - t5;
        }
      }
    } catch {
    } finally {
      clearTimeout(pingTimer);
    }
  }
  probes.push({
    name: "TypeSafe Jev",
    ok: jevOk,
    message: jevOk
      ? `Connected (System One: ${jevLatency}ms)`
      : jevApiKey ? "API unreachable or ping timed out" : "API key unconfigured",
    latencyMs: jevLatency || Date.now() - t5,
  });

  // 7. Audio Telemetry probe
  const t6 = Date.now();
  const audioOk = win || (existsSync("/usr/bin/afplay") && existsSync("/System/Library/Sounds/Glass.aiff"));
  probes.push({
    name: "Audio Telemetry",
    ok: audioOk,
    na: win,
    message: win
      ? "Not applicable on Windows (afplay is macOS-only)"
      : audioOk ? "afplay and system sounds present" : "afplay or audio assets missing",
    latencyMs: Date.now() - t6,
  });

  const counted = probes.filter((p) => !p.na);
  const totalOk = counted.filter((p) => p.ok).length;
  const lines: string[] = [
    `### 🩺 Pi Agentic Harness Doctor Report`,
    `Status: **${totalOk}/${counted.length} checks passed** (${Math.round((totalOk / counted.length) * 100)}%). These are presence checks (Pi registry or extension files, binaries, socket); only the Jev probe makes a live call. Extension behaviour is not exercised here; each repo's tests do that.\n`,
  ];

  for (const p of probes) {
    const icon = p.na ? "➖" : p.ok ? "✅" : "⚠️";
    const lat = p.latencyMs !== undefined ? ` [${p.latencyMs}ms]` : "";
    lines.push(`- ${icon} **${p.name}**: ${p.message}${lat}`);
  }

  return {
    timestamp: new Date().toISOString(),
    totalOk,
    totalProbes: counted.length,
    probes,
    markdown: lines.join("\n"),
  };
}

export default function (pi: ExtensionAPI) {
  // 1. Tool: harness_doctor (conforming to Pi's 5-argument execute signature)
  pi.registerTool({
    name: "harness_doctor",
    label: "Harness Doctor & Health Check",
    description:
      "Runs sub-150ms diagnostic probes across the entire custom agentic stack (self-compact, auto-validate, prime, cmux-race, adw, TypeSafe Jev, audio telemetry).",
    promptSnippet: "Use harness_doctor for a quick inventory: extension files, checker binaries, cmux socket, live Jev reachability.",
    parameters: Type.Object({
      playChime: Type.Optional(Type.Boolean({ description: "Play a test audio chime (default: false)" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (params.playChime) {
        playAudioChime("Glass");
      }

      const effectiveCtx: ExtensionContext | undefined = ctx;
      effectiveCtx?.ui?.notify?.("[harness-doctor] Running diagnostic probes...", "info");
      const report = await runHarnessDoctor(effectiveCtx?.cwd || process.cwd(), { pi });

      return {
        content: [{ type: "text", text: report.markdown }],
      };
    },
  });

  // 2. Slash Command: /harness-doctor
  pi.registerCommand("harness-doctor", {
    description: "Run diagnostic health check on all custom agentic extensions",
    handler: async (_args, ctx) => {
      ctx.ui?.notify?.("Running harness doctor...", "info");
      const report = await runHarnessDoctor(ctx.cwd || process.cwd(), { pi });
      ctx.ui?.notify?.(
        `[harness-doctor] ${report.totalOk}/${report.totalProbes} checks passed (presence inventory)`,
        report.totalOk === report.totalProbes ? "info" : "warning",
      );
    },
  });
}
