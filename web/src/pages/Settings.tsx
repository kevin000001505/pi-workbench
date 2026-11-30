import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { notificationsEnabled, setNotifications, useStore } from "../store.tsx";
import type { ApprovalRule, ApprovalSettings, AutoApproveSettings, JudgeKind, JudgeModels, JudgeProtocol, ModelSettings, PipelineSettings, ProbeResult, ReviewerProvider, ReviewerSettings } from "../types.ts";
import { JEV_DEFAULT_BASE_URL, JEV_DEFAULT_MODEL, REVIEWER_DEFAULT_URL } from "../types.ts";
import { PageHeader, Spinner } from "../ui.tsx";

const THINKING_FORMATS = ["", "qwen-chat-template", "qwen", "chat-template", "openai", "deepseek"];

function ModelForm() {
  const { toast } = useStore();
  const [m, setM] = useState<ModelSettings | null>(null);
  const [models, setModels] = useState<string[] | null>(null);
  const [probe, setProbe] = useState<string | null>(null);
  const [test, setTest] = useState<ProbeResult | "running" | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.get<{ model: ModelSettings }>("/api/settings").then((s) => setM(s.model)).catch((e) => toast(e.message, "error"));
  }, [toast]);

  const fetchModels = async (baseUrl: string) => {
    setProbe("Checking…");
    try {
      const ids = await api.post<string[]>("/api/models", { baseUrl });
      setModels(ids);
      setProbe(`${ids.length} model${ids.length === 1 ? "" : "s"} at this endpoint`);
    } catch (e) {
      setModels(null);
      setProbe(`Unreachable: ${(e as Error).message}`);
    }
  };
  useEffect(() => {
    if (m) void fetchModels(m.baseUrl);
    // Probe once on load; afterwards on demand.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m === null]);

  /** Calls the endpoint the way a session does, and shows which step fails and why. */
  const runTest = async () => {
    if (!m) return;
    setTest("running");
    try {
      const r = await api.post<ProbeResult>("/api/models/test", { baseUrl: m.baseUrl, modelId: m.modelId });
      setTest(r);
      if (r.models.length) setModels(r.models);
    } catch (e) {
      setTest(null);
      toast((e as Error).message, "error");
    }
  };

  if (!m) return <Spinner />;
  const set = <K extends keyof ModelSettings>(k: K, v: ModelSettings[K]) => setM({ ...m, [k]: v });

  return (
    <form
      className="card form"
      onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        try {
          setM(await api.put<ModelSettings>("/api/settings/model", m));
          toast("Model settings saved. New and resumed sessions use them.");
        } catch (err) {
          toast((err as Error).message, "error");
        } finally {
          setSaving(false);
        }
      }}
    >
      <h3>Model</h3>
      <label>
        OpenAI-compatible base URL
        <div className="row gap">
          <input className="input mono grow" value={m.baseUrl} onChange={(e) => set("baseUrl", e.target.value)} />
          <button type="button" className="btn btn-sm" disabled={test === "running"} onClick={runTest}>
            {test === "running" ? <Spinner small /> : null} Test
          </button>
        </div>
        {probe && !test && <span className={`small ${probe.startsWith("Unreachable") ? "text-error" : "muted"}`}>{probe}</span>}
      </label>
      {test === "running" && <p className="muted small">Calling the model; the first call can take a while if llama-swap has to load it…</p>}
      {test && test !== "running" && (
        <div className={`probe ${test.ok ? "probe-ok" : "probe-fail"}`}>
          {test.checks.map((c) => (
            <div key={c.name} className="probe-check">
              <div className="row gap">
                <span className={c.ok ? "text-ok" : "text-error"}>{c.ok ? "✓" : "✕"}</span>
                <strong>{c.name === "Chat" ? `Chat with ${m.modelId}` : "List models"}</strong>
                <span className="mono small muted ellipsis grow">
                  {c.name === "Chat" ? "POST" : "GET"} {c.url}
                </span>
                <span className="mono small muted">
                  {c.status ? `HTTP ${c.status}` : "no reply"} · {(c.ms / 1000).toFixed(1)}s
                </span>
              </div>
              {c.hint && <p className="probe-hint">{c.hint}</p>}
              {!c.ok && c.excerpt && <pre className="code probe-excerpt">{c.excerpt}</pre>}
            </div>
          ))}
          {test.ok && <p className="small text-ok">Sessions can reach this model.</p>}
        </div>
      )}
      <div className="grid2">
        <label>
          Model ID
          <input className="input mono" list="model-ids" value={m.modelId} onChange={(e) => set("modelId", e.target.value)} />
          <datalist id="model-ids">{models?.map((id) => <option key={id} value={id} />)}</datalist>
          {models && !models.includes(m.modelId) && <span className="small text-warn">Not in this endpoint’s model list.</span>}
        </label>
        <label>
          Context window (tokens)
          <input className="input mono" type="number" min={1024} value={m.contextWindow} onChange={(e) => set("contextWindow", Number(e.target.value))} />
          <span className="muted small">{Math.round(m.contextWindow / 1024)}K · pi compacts before it fills</span>
        </label>
        <label>
          Max output tokens
          <input className="input mono" type="number" min={256} value={m.maxTokens} onChange={(e) => set("maxTokens", Number(e.target.value))} />
        </label>
        <label>
          Thinking parameters
          <select className="input" value={m.thinkingFormat} onChange={(e) => set("thinkingFormat", e.target.value)} disabled={!m.reasoning}>
            {THINKING_FORMATS.map((f) => (
              <option key={f} value={f}>
                {f || "auto-detect"}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="check">
        <input type="checkbox" checked={m.reasoning} onChange={(e) => set("reasoning", e.target.checked)} /> Reasoning model (send thinking
        controls)
      </label>
      <div className="row end">
        <button className="btn btn-primary" disabled={saving}>
          Save model
        </button>
      </div>
    </form>
  );
}

function RulesForm() {
  const { toast } = useStore();
  const [a, setA] = useState<ApprovalSettings | null>(null);
  const [test, setTest] = useState("");
  useEffect(() => {
    api.get<{ approval: ApprovalSettings }>("/api/settings").then((s) => setA(s.approval)).catch((e) => toast(e.message, "error"));
  }, [toast]);
  if (!a) return <Spinner />;
  const setRule = (i: number, patch: Partial<ApprovalRule>) => setA({ ...a, rules: a.rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const matches = (r: ApprovalRule) => {
    if (!test || !r.enabled) return false;
    try {
      return new RegExp(r.pattern, "i").test(test);
    } catch {
      return false;
    }
  };

  return (
    <form
      className="card form"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          setA(await api.put<ApprovalSettings>("/api/settings/approval", a));
          toast("Approval rules saved. Running sessions pick them up on their next tool call.");
        } catch (err) {
          toast((err as Error).message, "error");
        }
      }}
    >
      <h3>Ask before…</h3>
      <p className="muted small">
        Tool calls matching an enabled rule wait for your Allow / Deny. Patterns are case-insensitive regexes, tested against the bash
        command (or the tool’s JSON input). Everything else runs freely inside the session’s worktree.
      </p>
      <input className="input mono" placeholder="Try a command, e.g. git push origin main" value={test} onChange={(e) => setTest(e.target.value)} />
      <div className="rules">
        {a.rules.map((r, i) => (
          <div key={r.id || i} className={`rule ${matches(r) ? "rule-hit" : ""}`}>
            <input type="checkbox" checked={r.enabled} onChange={(e) => setRule(i, { enabled: e.target.checked })} title="Enabled" />
            <input className="input rule-label" value={r.label} onChange={(e) => setRule(i, { label: e.target.value })} />
            <input className="input mono rule-tool" value={r.tool} onChange={(e) => setRule(i, { tool: e.target.value })} title="Tool (bash, write, edit, * …)" />
            <input className="input mono rule-pattern" value={r.pattern} onChange={(e) => setRule(i, { pattern: e.target.value })} />
            <button type="button" className="icon-btn" onClick={() => setA({ ...a, rules: a.rules.filter((_, j) => j !== i) })} aria-label="Remove">
              ✕
            </button>
          </div>
        ))}
      </div>
      <div className="row gap between">
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => setA({ ...a, rules: [...a.rules, { id: "", tool: "bash", pattern: "", label: "", enabled: true }] })}
        >
          + Add rule
        </button>
        <label className="check">
          <input type="checkbox" checked={a.outsideWorktree} onChange={(e) => setA({ ...a, outsideWorktree: e.target.checked })} /> Ask before
          writing outside the worktree
        </label>
      </div>
      <div className="row end">
        <button className="btn btn-primary">Save rules</button>
      </div>
    </form>
  );
}

const PROTOCOL_LABEL: Record<JudgeProtocol, string> = {
  systemone: "TypeSafe System One (Jev): yes/no questions, rated in code",
  openai: "OpenAI-compatible list: Save asks the model if it speaks System One (Jev); if not, it answers SAFE, RISKY or DANGEROUS in chat",
};

function AutoApproveForm() {
  const { toast } = useStore();
  const [a, setA] = useState<AutoApproveSettings | null>(null);
  const [token, setToken] = useState("");
  const [rkey, setRkey] = useState("");
  const [list, setList] = useState<JudgeModels | string | null>(null);
  const [agentModels, setAgentModels] = useState<string[] | null>(null);
  const [agentProbe, setAgentProbe] = useState<string | null>(null);
  const [test, setTest] = useState<{ ok: boolean; message: string } | "running" | null>(null);
  const [rtest, setRtest] = useState<{ ok: boolean; message: string } | "running" | null>(null);
  // Advanced opens once, on load, when a Jev judge does not use TypeSafe's defaults, so a URL or model
  // override is never hidden; afterwards its open state is the user's (issue #135).
  const [advancedOpen, setAdvancedOpen] = useState(false);
  useEffect(() => {
    api
      .get<{ autoApprove: AutoApproveSettings }>("/api/settings")
      .then((s) => {
        const j = s.autoApprove.judge;
        setAdvancedOpen(j.kind === "jev" && (j.baseUrl.trim() !== "" || j.model.trim() !== ""));
        setA(s.autoApprove);
      })
      .catch((e) => toast(e.message, "error"));
  }, [toast]);

  /** The URL's model list also says which protocol it speaks; the token goes along only to its own host. */
  const listModels = async (baseUrl: string) => {
    setList("Listing models…");
    try {
      setList(await api.post<JudgeModels>("/api/settings/auto-approve/models", { baseUrl }));
    } catch (e) {
      setList((e as Error).message);
    }
  };
  useEffect(() => {
    // Only an override is listed: the hosted API needs no model list, so a plain key setup makes no
    // network call when Settings opens.
    if (a && a.judge.kind === "jev" && a.judge.baseUrl.trim()) void listModels(a.judge.baseUrl);
    // List once on load; afterwards on demand.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [a === null]);

  /** The agent's own endpoint (the model settings' base URL): where the local kind's model ids live. */
  useEffect(() => {
    if (!a || a.judge.kind !== "local") return;
    setAgentProbe("Checking…");
    api
      .post<string[]>("/api/models", { baseUrl: "" })
      .then((ids) => {
        setAgentModels(ids);
        setAgentProbe(`${ids.length} model${ids.length === 1 ? "" : "s"} at the agent's endpoint`);
      })
      .catch((e) => {
        setAgentModels(null);
        setAgentProbe(`Unreachable: ${(e as Error).message}`);
      });
  }, [a?.judge.kind]);

  if (!a) return <Spinner />;
  const setJudge = (patch: Partial<AutoApproveSettings["judge"]>) => setA({ ...a, judge: { ...a.judge, ...patch } });
  /**
   * Picking another Risk judge starts that kind from its own defaults: the URL and model overrides
   * go, and the form's protocol is the new kind's (the hosted Jev judge speaks System One). Save
   * still stores the protocol the server works out; the cut-offs and the saved keys stay.
   */
  const switchKind = (kind: JudgeKind) => {
    if (kind === a.judge.kind) return;
    setList(null);
    setJudge({ kind, baseUrl: "", model: "", protocol: kind === "jev" ? "systemone" : "openai" });
  };
  const setReviewer = (patch: Partial<ReviewerSettings>) => setA({ ...a, reviewer: { ...a.reviewer, ...patch } });
  const listed = list && typeof list === "object" ? list : null;
  // An OpenAI-shaped list (llama-swap) can hold System One models too; Save finds out which the model speaks.
  const protocol = listed?.protocol === "systemone" ? "systemone" : a.judge.protocol;

  /** Changing the provider resets the base URL to that provider's public API. */
  const setProvider = (provider: ReviewerProvider) => setReviewer({ provider, baseUrl: REVIEWER_DEFAULT_URL[provider] });

  const saveToken = async (value: string | null) => {
    try {
      const view = await api.put<AutoApproveSettings>("/api/settings/auto-approve/keys", { key: "judgeToken", value, baseUrl: a.judge.baseUrl });
      // Keep the judge being edited: the token was bound to its URL, which Save still has to store.
      setA({ ...view, enabled: a.enabled, judge: a.judge });
      setToken("");
      toast(value ? "API key saved." : "API key removed.");
      if (a.judge.baseUrl.trim()) void listModels(a.judge.baseUrl);
    } catch (err) {
      toast((err as Error).message, "error");
    }
  };

  const saveReviewerKey = async (value: string | null) => {
    try {
      const view = await api.put<AutoApproveSettings>("/api/settings/auto-approve/keys/reviewer", { key: "reviewerKey", value, baseUrl: a.reviewer.baseUrl });
      // Keep the reviewer being edited: the key was bound to its URL, which Save still has to store.
      setA({ ...view, enabled: a.enabled, judge: a.judge, reviewer: a.reviewer });
      setRkey("");
      toast(value ? "Reviewer key saved." : "Reviewer key removed.");
    } catch (err) {
      toast((err as Error).message, "error");
    }
  };

  const runTest = async () => {
    setTest("running");
    try {
      setTest(await api.post<{ ok: boolean; message: string }>("/api/settings/auto-approve/test", {}));
    } catch (e) {
      setTest(null);
      toast((e as Error).message, "error");
    }
  };

  const runReviewerTest = async () => {
    setRtest("running");
    try {
      setRtest(await api.post<{ ok: boolean; message: string }>("/api/settings/auto-approve/test-reviewer", {}));
    } catch (e) {
      setRtest(null);
      toast((e as Error).message, "error");
    }
  };

  return (
    <form
      className="card form"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          setA(await api.put<AutoApproveSettings>("/api/settings/auto-approve", { enabled: a.enabled, judge: a.judge, reviewer: a.reviewer }));
          toast("Auto-approve saved. It applies to the next permission.");
        } catch (err) {
          toast((err as Error).message, "error");
        }
      }}
    >
      <h3>Auto-approve</h3>
      <p className="muted small">
        Permissions go to the risk judge first. A call it rates safe runs without you. Any other call goes to the reviewer,
        which allows it for that one call, escalates it to you, or (when it fails) leaves it for you. Decisions (questions
        the agent asks you) always come to you.
      </p>
      <label className="check">
        <input type="checkbox" checked={a.enabled} onChange={(e) => setA({ ...a, enabled: e.target.checked })} /> Auto-approve
        permissions in every session
      </label>
      <label>
        Risk judge
        <select className="input" value={a.judge.kind} onChange={(e) => switchKind(e.target.value as JudgeKind)}>
          <option value="jev">Jev API</option>
          <option value="local">Local model (the agent's endpoint)</option>
        </select>
        {a.judge.kind === "local" && (
          <span className="muted small">
            Runs a model id on the agent's own OpenAI-compatible endpoint (the Model settings' base URL and LLM key, above), non-streaming.
            It answers one word: SAFE, RISKY or DANGEROUS. Only SAFE passes; the other two go to the reviewer with the rating.
          </span>
        )}
      </label>
      {a.judge.kind === "jev" ? (
        <>
          <label>
            API key{" "}
            {!a.keys.judgeToken ? (
              <span className="tag">not set</span>
            ) : a.keys.tokenOrigin ? (
              <span className="tag tag-ok">set for {a.keys.tokenOrigin}</span>
            ) : (
              <span className="tag tag-warn">set for no host: save it again</span>
            )}
            <div className="row gap">
              <input
                className="input mono grow"
                type="password"
                autoComplete="off"
                placeholder={a.keys.judgeToken ? "Enter a new key to replace it" : "TypeSafe API key; leave empty for a keyless local server"}
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
              <button type="button" className="btn btn-sm" disabled={!token.trim()} onClick={() => saveToken(token.trim())}>
                Save key
              </button>
              {a.keys.judgeToken && (
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => saveToken(null)}>
                  Remove
                </button>
              )}
            </div>
            <span className="muted small">
              This is all the hosted Jev judge needs: the key goes to {JEV_DEFAULT_BASE_URL}, which answers as {JEV_DEFAULT_MODEL}.
              Stored encrypted and never shown again. It is sent only to the host it was saved for, and never given to the agent.
            </span>
          </label>
          <details open={advancedOpen} onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}>
            <summary className="muted small">Advanced: a different model, or a self-hosted System One endpoint</summary>
            <label>
              Risk judge URL
              <div className="row gap">
                <input
                  className="input mono grow"
                  value={a.judge.baseUrl}
                  placeholder={`${JEV_DEFAULT_BASE_URL} (empty) or http://llama-swap:8080`}
                  onChange={(e) => setJudge({ baseUrl: e.target.value })}
                />
                <button type="button" className="btn btn-sm" onClick={() => listModels(a.judge.baseUrl || JEV_DEFAULT_BASE_URL)}>
                  List models
                </button>
              </div>
              {typeof list === "string" && <span className={`small ${list.endsWith("…") ? "muted" : "text-error"}`}>{list}</span>}
              {listed && <span className="muted small">{PROTOCOL_LABEL[listed.protocol]}</span>}
              <span className="muted small">
                Leave it empty for TypeSafe’s hosted API, which Save stores with no model list and no protocol check. A URL that
                points anywhere else is listed and asked which protocol it speaks, as before.
              </span>
            </label>
            <label>
              Model
              {listed && listed.models.length > 0 ? (
                <select className="input mono" value={a.judge.model} onChange={(e) => setJudge({ model: e.target.value })}>
                  {!listed.models.includes(a.judge.model) && (
                    <option value={a.judge.model}>{a.judge.model || JEV_DEFAULT_MODEL} (not served here)</option>
                  )}
                  {listed.models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  className="input mono"
                  value={a.judge.model}
                  placeholder={JEV_DEFAULT_MODEL}
                  onChange={(e) => setJudge({ model: e.target.value })}
                />
              )}
            </label>
          </details>
        </>
      ) : (
        <label>
          Judge model id
          <input
            className="input mono"
            list="judge-model-ids"
            value={a.judge.model}
            onChange={(e) => setJudge({ model: e.target.value })}
          />
          <datalist id="judge-model-ids">{agentModels?.map((id) => <option key={id} value={id} />)}</datalist>
          {agentProbe && <span className={`small ${agentProbe.startsWith("Unreachable") ? "text-error" : "muted"}`}>{agentProbe}</span>}
        </label>
      )}
      {protocol === "systemone" && a.judge.kind === "jev" && (
        <div className="row gap wrap">
          <label>
            Yes above
            <input className="input mono" type="number" min={0.01} max={0.99} step={0.01} value={a.judge.yesAbove} onChange={(e) => setJudge({ yesAbove: Number(e.target.value) })} />
          </label>
          <label>
            No below
            <input className="input mono" type="number" min={0.01} max={0.99} step={0.01} value={a.judge.noBelow} onChange={(e) => setJudge({ noBelow: Number(e.target.value) })} />
          </label>
          <span className="muted small grow">
            Jev answers four yes/no questions. A call is safe only when “deletes data” and “hard to undo” are both below the no
            cut-off and “fits the task” is above the yes cut-off. “Reaches outside” alone does not block safe; with a hard-to-undo
            effect it makes the call dangerous.
          </span>
        </div>
      )}
      <div className="row gap end">
        {test && test !== "running" && <span className={`small grow ${test.ok ? "muted" : "text-error"}`}>{test.message}</span>}
        <button type="button" className="btn" disabled={test === "running"} onClick={runTest} title="Tests the saved settings and token">
          {test === "running" ? <Spinner small /> : null} Test saved judge
        </button>
      </div>
      <h4>Reviewer (for calls the judge does not rate safe)</h4>
      <span className="muted small">Its model also drives rescue runs and retro runs; an empty model turns them off.</span>
      <label>
        Provider
        <select className="input" value={a.reviewer.provider} onChange={(e) => setProvider(e.target.value as ReviewerProvider)}>
          <option value="anthropic">Anthropic (Claude)</option>
          <option value="openai">OpenAI</option>
        </select>
      </label>
      <label>
        Base URL
        <input
          className="input mono"
          value={a.reviewer.baseUrl}
          placeholder={REVIEWER_DEFAULT_URL[a.reviewer.provider]}
          onChange={(e) => setReviewer({ baseUrl: e.target.value })}
        />
        <span className="muted small">Defaults to the public API. A custom host works too.</span>
      </label>
      <label>
        Model ID
        <input className="input mono" value={a.reviewer.model} onChange={(e) => setReviewer({ model: e.target.value })} />
      </label>
      <label>
        API key{" "}
        {!a.keys.reviewerKey ? (
          <span className="tag">not set</span>
        ) : a.keys.reviewerKeyOrigin ? (
          <span className="tag tag-ok">set for {a.keys.reviewerKeyOrigin}</span>
        ) : (
          <span className="tag tag-warn">set for no host: save it again</span>
        )}
        <div className="row gap">
          <input
            className="input mono grow"
            type="password"
            autoComplete="off"
            placeholder={a.keys.reviewerKey ? "Enter a new key to replace it" : "Anthropic or OpenAI API key"}
            value={rkey}
            onChange={(e) => setRkey(e.target.value)}
          />
          <button type="button" className="btn btn-sm" disabled={!rkey.trim()} onClick={() => saveReviewerKey(rkey.trim())}>
            Save key
          </button>
          {a.keys.reviewerKey && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => saveReviewerKey(null)}>
              Remove
            </button>
          )}
        </div>
        <span className="muted small">Stored encrypted and never shown again. It is sent only to the host it was saved for, and never given to the agent.</span>
      </label>
      <div className="row gap end">
        {rtest && rtest !== "running" && <span className={`small grow ${rtest.ok ? "muted" : "text-error"}`}>{rtest.message}</span>}
        <button type="button" className="btn" disabled={rtest === "running"} onClick={runReviewerTest} title="Tests the saved settings and key">
          {rtest === "running" ? <Spinner small /> : null} Test saved reviewer
        </button>
        <button className="btn btn-primary">Save auto-approve</button>
      </div>
    </form>
  );
}

function PipelineForm() {
  const { toast } = useStore();
  const [p, setP] = useState<PipelineSettings | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.get<{ pipeline: PipelineSettings }>("/api/settings").then((s) => setP(s.pipeline)).catch((e) => toast(e.message, "error"));
  }, [toast]);
  if (!p) return <Spinner />;
  const set = <K extends keyof PipelineSettings>(k: K, v: PipelineSettings[K]) => setP({ ...p, [k]: v });

  return (
    <form
      className="card form"
      onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        try {
          setP(await api.put<PipelineSettings>("/api/settings/pipeline", p));
          toast("Pipeline settings saved. They apply to the next run in the implement phase.");
        } catch (err) {
          toast((err as Error).message, "error");
        } finally {
          setSaving(false);
        }
      }}
    >
      <h3>Pipeline</h3>
      <p className="muted small">
        The stop rule for ticket, rescue and fix runs: a run stops when it passes the time limit, repeats the same tool call
        with the same input, or passes the tool-call limit. The clock pauses while a permission or decision waits for you.
      </p>
      <div className="grid2">
        <label>
          Time limit (minutes)
          <input className="input mono" type="number" min={1} value={p.timeLimitMinutes} onChange={(e) => set("timeLimitMinutes", Number(e.target.value))} />
        </label>
        <label>
          Repeat limit
          <input className="input mono" type="number" min={1} value={p.repeatLimit} onChange={(e) => set("repeatLimit", Number(e.target.value))} />
          <span className="muted small">Same tool call with the same input, in a row.</span>
        </label>
        <label>
          Tool-call limit
          <input className="input mono" type="number" min={1} value={p.toolCallLimit} onChange={(e) => set("toolCallLimit", Number(e.target.value))} />
          <span className="muted small">Tool calls in one run.</span>
        </label>
      </div>
      <div className="row end">
        <button className="btn btn-primary" disabled={saving}>
          Save pipeline
        </button>
      </div>
    </form>
  );
}

function NotificationsCard() {
  const [on, setOn] = useState(notificationsEnabled());
  const supported = "Notification" in window;
  return (
    <div className="card form">
      <h3>Notifications</h3>
      <p className="muted small">
        A desktop notification when a session needs a permission or decision while this tab is in the background.
      </p>
      {!supported ? (
        <p className="text-warn small">This browser has no notification support (or the page is not on HTTPS/localhost).</p>
      ) : (
        <label className="check">
          <input
            type="checkbox"
            checked={on}
            onChange={async (e) => {
              if (e.target.checked && Notification.permission !== "granted") await Notification.requestPermission();
              setNotifications(e.target.checked);
              setOn(notificationsEnabled());
            }}
          />
          Enabled {supported && Notification.permission === "denied" && <span className="text-warn small">(blocked in browser settings)</span>}
        </label>
      )}
    </div>
  );
}

export function Settings() {
  return (
    <div className="page page-narrow">
      <PageHeader title="Settings" />
      <ModelForm />
      <RulesForm />
      <AutoApproveForm />
      <PipelineForm />
      <NotificationsCard />
    </div>
  );
}
