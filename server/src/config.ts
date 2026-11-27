import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..", "..");

const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(appRoot, ".data"));

/** The Risk judge's venv the image builds from the `judge/` uv project (issue #126). Owned by root,
 * read-only to the `node` user and to agents; it is not a skills directory and is on no pi path. */
export const JUDGE_VENV = "/opt/workbench/judge-venv";
export const JUDGE_VENV_PYTHON = `${JUDGE_VENV}/bin/python`;
/** A developer's own `uv sync` venv in the repo (AGENTS.md "Checks"): what the server and the tests
 * use where the image venv is not built. */
export const JUDGE_REPO_VENV_PYTHON = path.join(appRoot, "judge", ".venv", "bin", "python");

/** The Python that runs the Risk judge's TypeSafe SDK call: `TYPESAFE_PYTHON` — a relative value
 * named from the repo root — else the image venv's Python, else the repo's own `judge/.venv`. */
export function judgePython(env: NodeJS.ProcessEnv, exists: (p: string) => boolean = (p) => fs.existsSync(p)): string {
  const named = env.TYPESAFE_PYTHON?.trim();
  if (named) return path.resolve(appRoot, named);
  return exists(JUDGE_VENV_PYTHON) ? JUDGE_VENV_PYTHON : JUDGE_REPO_VENV_PYTHON;
}

export const config = {
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? "0.0.0.0",
  dataDir,
  dbFile: path.join(dataDir, "workbench.db"),
  /** pi's agent dir (PI_CODING_AGENT_DIR): models.json, settings.json, trust, auth. Regenerated from the db. */
  piAgentDir: path.join(dataDir, "pi-agent"),
  /** pi session JSONL files, so a session can resume after its process exits. */
  piSessionsDir: path.join(dataDir, "pi-sessions"),
  /** The workbench user's home: where `~/.ssh` is materialized for the agent (ADR 0001). */
  agentHome: process.env.HOME ? path.resolve(process.env.HOME) : os.homedir(),
  reposDir: path.join(dataDir, "repos"),
  worktreesDir: path.join(dataDir, "worktrees"),
  /** The skill library's install directory (issue #114): the skills the user added from git.
   * It is in the data volume so an install survives a restart, and it is not a skills directory:
   * pi never scans it (ADR 0004). */
  installedSkillsDir: path.join(dataDir, "installed-skills"),
  piBin: process.env.PI_BIN ?? "pi",
  /** Global skills baked into the image (mattpocock/skills at a pinned commit). */
  skillsDir: path.resolve(process.env.SKILLS_DIR ?? path.join(appRoot, ".skills")),
  /** Skills baked into the image that only some sessions load (the TypeSafe skill); pi never scans it. */
  optionalSkillsDir: path.resolve(process.env.OPTIONAL_SKILLS_DIR ?? path.join(appRoot, ".optional-skills")),
  extensionPath: path.resolve(process.env.PI_EXTENSION ?? path.join(appRoot, "pi-extension", "workbench.ts")),
  webDir: path.resolve(process.env.WEB_DIR ?? path.join(appRoot, "web", "dist")),
  masterKey: process.env.WORKBENCH_MASTER_KEY ?? "",
  /** How long the risk judge may take before a permission falls back to the user. */
  autoApproveTimeoutMs: Number(process.env.AUTO_APPROVE_TIMEOUT_MS ?? 60_000),
  /** The Python that holds the TypeSafe SDK for the Risk judge (issue #126): `TYPESAFE_PYTHON`. */
  typesafePython: judgePython(process.env),
  /** How long the frontier reviewer may take before a permission falls back to the user. */
  reviewerTimeoutMs: Number(process.env.REVIEWER_TIMEOUT_MS ?? 120_000),
  /** How long a stop-rule "minute" is; tests shorten it to trip the time limit fast. */
  stopRuleMinuteMs: Number(process.env.STOP_RULE_MINUTE_MS ?? 60_000),
  githubApi: process.env.GITHUB_API_URL ?? "https://api.github.com",
  /** Where repos are cloned from; tests point it at local bare repos. */
  githubCloneBase: process.env.GITHUB_CLONE_BASE ?? "https://github.com",
  defaults: {
    baseUrl: process.env.LLM_BASE_URL ?? "http://host.docker.internal:8080/v1",
    modelId: process.env.LLM_MODEL ?? "Qwen3.8-27B-radiance",
    contextWindow: Number(process.env.LLM_CONTEXT_WINDOW ?? 262144),
    maxTokens: Number(process.env.LLM_MAX_TOKENS ?? 32768),
  },
};

/** The TypeSafe skill (typesafe-ai/skills): a dir in the optional skills dir, loaded per session. */
export const TYPESAFE_SKILL = "typesafe-ai";
/** The marker file setup-matt-pocock-skills writes; its absence means the repo still needs setup. */
export const SETUP_MARKER = "docs/agents/issue-tracker.md";
export const SETUP_SKILL = "setup-matt-pocock-skills";
export const PROVIDER_ID = "workbench";
