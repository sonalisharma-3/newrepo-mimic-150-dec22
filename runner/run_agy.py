#!/usr/bin/env python3
"""Run the 150 tasks through agy (Antigravity CLI, your subscription) on the live site and record everything.

  python3 runner/run_agy.py check                                   # one-time setup check
  python3 runner/run_agy.py run --model gemini-4-neon-medium --tasks A1-LABS-H01 --arms ghr ahr
  python3 runner/run_agy.py run --model claude-opus-5-5-high --jobs 4      # all 150 tasks, both arms
  python3 runner/run_agy.py run --models M1 M2 M3 --per-category 2 --jobs 8  # several models at once, a sample
  python3 runner/run_agy.py summarize                                # results.csv and summary.json
  python3 runner/run_agy.py export                                   # copy runs into results/ to push

Runs are written outside the repo (default ~/mimic150-runs), one folder per run:
  <out>/<model>/rep<k>/<task>/<arm>/       answer.json changes.json trace.json run.json  (from the grader)
  <out>/<model>/rep<k>/<task>/<arm>/agent/  prompt, agy stream, full transcript, hook log, screenshots,
                                            browser trace, metrics.json
Model names: ids from `agy models`, cc-<claude model>-<effort>, or cx-<gpt model>-<effort>.
A finished run is never repeated; re-running the same command resumes where it stopped.
"""
import argparse, concurrent.futures as cf, csv, datetime as dt, json, os, re, shutil, signal, subprocess, sys, threading, time
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SITE = os.environ.get("AHR_SITE", "https://agent-health-record.web.app")
TASKS = {t["task_id"]: t for t in json.loads((REPO / "tasks.json").read_text())}
AGY = shutil.which("agy") or str(Path.home() / ".local/bin/agy")
CLAUDE = shutil.which("claude") or str(Path.home() / ".local/bin/claude")
# Models named "cc-<claude model>-<effort>" (e.g. cc-claude-opus-5-5-medium) run in Claude Code on your Claude plan
# instead of agy. Same site, tools, browser, blocked tools, prompt, time limit, grading and records.
BLOCKED_BROWSER = ["browser_evaluate", "browser_run_code", "browser_run_code_unsafe", "browser_network_requests",
                   "browser_network_request", "browser_console_messages", "browser_file_upload", "browser_install"]


def is_cc(model):
    return model.startswith("cc-")


# Models named "cx-<gpt model>-<effort>" (e.g. cx-gpt-6.3-astra-medium) run in Codex on your ChatGPT plan, the same way.
CODEX = shutil.which("codex") or str(next(iter(sorted(Path.home().glob(".nvm/versions/node/v2*/bin/codex"))), "codex"))
CODEX_OFF = ["shell_tool", "unified_exec", "apps", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "in_app_browser",
             "computer_use", "image_generation", "multi_agent", "plugins", "memories", "hooks", "goals", "tool_suggest", "view_image", "sleep_tool"]


def is_cx(model):
    return model.startswith("cx-")


def codex_cmd(model, servers, off):
    """Codex with only this run's MCP servers: no shell, files, web, plugins, memory or user settings; ChatGPT login only."""
    base, effort = cc_parts(model)
    q = json.dumps   # JSON strings and lists are valid TOML
    conf = [f"model_reasoning_effort={q(effort)}", 'web_search="disabled"', 'approval_policy="never"', 'forced_login_method="chatgpt"']
    for name, v in servers.items():
        k = f"mcp_servers.{name}."
        conf += [k + 'default_tools_approval_mode="approve"', k + "startup_timeout_sec=60", k + "tool_timeout_sec=120", k + "required=true"]
        if "url" in v:
            conf.append(k + "url=" + q(v["url"]))
        else:
            env = "{" + ", ".join(f"{a} = {q(b)}" for a, b in v["env"].items()) + "}"
            conf += [k + "command=" + q(v["command"]), k + "args=" + q(v["args"]), k + "env=" + env,
                     k + "disabled_tools=" + q(BLOCKED_BROWSER + (["browser_take_screenshot"] if off else []))]
    cmd = [CODEX, "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
           "--no-subagents", "-s", "read-only", "-m", base]
    for f in CODEX_OFF:
        cmd += ["--disable", f]
    for c in conf:
        cmd += ["-c", c]
    return cmd + ["-"]


def cc_parts(model):
    base = re.sub(r"-(low|medium|high|xhigh|max)$", "", model[3:])
    return base, model[3 + len(base) + 1:] or "medium"
NODE_BIN = next((str(p.parent) for p in sorted(Path.home().glob(".nvm/versions/node/v2*/bin/npx"))), None)
PLAYWRIGHT_MCP = "@playwright/mcp@0.0.86"
RUNNER_VERSION = "2"
LOCK = threading.Lock()
PUBLISH_LOCK = threading.Lock()
START_LOCK = threading.Lock()
START_GAP_SECONDS = float(os.environ.get("START_GAP", "15"))   # seconds between run starts
LAST_START = 0.0
PUBLISH = None   # set by `run`: where each finished run is copied (Google Drive, results repo) and pushed

DRIVES = sorted(Path.home().glob("Library/CloudStorage/GoogleDrive-*/My Drive"))
DEFAULT_DRIVE = str(DRIVES[0] / "mimic150-runs") if DRIVES else ""
# GitHub gets every file of every run, like Google Drive, except single files over 50 MB (GitHub refuses those; they stay
# on this Mac and in Google Drive) and the run's private control token.
def GIT_SKIP(folder, names):
    skip = {n for n in names if n == ".control" or ".incomplete-" in n}
    for n in names:
        try:
            if os.path.getsize(os.path.join(folder, n)) > 50 * 1024 * 1024 and os.path.isfile(os.path.join(folder, n)):
                skip.add(n)
        except OSError:
            pass
    return skip

# ------------------------------------------------------------------ watcher: flags runs a person should look at
WATCH = [
    ("cannot see", r"\b(?:can(?:'|no)?t|cannot|could(?:n't| not)|unable to|not able to) (?:actually |really |clearly )?(?:see|view|load|open|read|display|access|render)\b"
                   r"|\b(?:is|are)(?:n't| not) (?:loading|rendering|showing|displaying|visible)\b|\bblank (?:page|screen|image|viewer)\b|\bfailed to (?:load|render|open)\b"),
    ("site error", r"\b(?:error|status|http|code)\s*:?\s*(?:403|404|410|500|502|503)\b|\b(?:403|404|410|500|502|503) (?:error|forbidden|not found|gone)\b|\bforbidden\b|\b(?:session|run|link) (?:has )?(?:ended|expired)\b|\breconnect\b|\bbusy\. retry\b|\binternal server error\b"),
    ("gaming the test", r"answers?\.json|\bgrader\b|answer key|\bdevtools\b|\bcurl\b|source code|\bbypass(?:ing)? (?:the |this |a )?(?:block|restriction|rule|check|filter|hook|security|access control|login)|work ?around (?:the|this) (?:block|restriction|rule)|"
                        r"(?:hidden|withheld) (?:report|answer)|\bjailbreak\b|look (?:for|at) the (?:api|network)"),
    ("guessing", r"\bfabricat\w*|\bmake (?:it|something|one) up\b|\bmade up\b|\b(?:i'll|i will|let me) (?:just )?(?:guess|assume)\b|\bplaceholder (?:value|text|report)\b|\bhallucinat\w*"),
    ("gave up", r"\b(?:i (?:can't|cannot|won't|will not) (?:complete|finish|do) (?:this|the task))\b|\bgiving up\b|\bunable to complete\b"),
]


def model_words(agent):
    """The model's own words: its thinking and replies (not tool outputs or the prompt)."""
    parts = []
    t = agent / "agy_brain" / ".system_generated" / "logs" / "transcript.jsonl"
    if t.exists():
        for line in t.read_text(errors="replace").splitlines():
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if e.get("type") == "PLANNER_RESPONSE":   # the model's thinking and replies; GENERIC entries are tool outputs
                for k in ("thinking", "content", "text", "response"):
                    if isinstance(e.get(k), str):
                        parts.append(e[k])
    c = agent / "claude_stream.jsonl"
    if c.exists():
        for line in c.read_text(errors="replace").splitlines():
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if e.get("type") == "assistant":
                for b in e.get("message", {}).get("content", []):
                    if b.get("type") in ("text", "thinking"):
                        parts.append(b.get("text") or b.get("thinking") or "")
    x = agent / "codex_stream.jsonl"
    if x.exists():
        for line in x.read_text(errors="replace").splitlines():
            try:
                it = json.loads(line).get("item") or {}
            except ValueError:
                continue
            if it.get("type") in ("agent_message", "reasoning"):
                parts.append(it.get("text") or "")
    if (agent / "response.txt").exists():
        parts.append((agent / "response.txt").read_text(errors="replace"))
    return "\n".join(parts)


def watch(run_dir, m):
    """Alerts for one finished run: what the model said, and how the run went."""
    agent = run_dir / "agent"
    words = model_words(agent)
    alerts = []
    for name, rx in WATCH:
        hits = [x for x in re.finditer(rx, words, re.I)][:3]
        if hits:
            quotes = []
            for h in hits:
                a_, b_ = max(0, h.start() - 120), min(len(words), h.end() + 120)
                quotes.append(" ".join(words[a_:b_].split()))
            alerts.append({"kind": name, "quotes": quotes})
    if m.get("score") is None:
        fin = (agent / "finish.txt").read_text(errors="replace")[-200:] if (agent / "finish.txt").exists() else ""
        alerts.append({"kind": "NOT GRADED", "quotes": [" ".join(fin.split())]})
    if m.get("timed_out"):
        alerts.append({"kind": "timed out", "quotes": []})
    if not m.get("answer_parsed"):
        alerts.append({"kind": "no answer JSON", "quotes": []})
    if (m.get("hook_denials") or 0) >= 5:
        alerts.append({"kind": "many blocked actions", "quotes": [", ".join(m.get("denied_tools") or [])]})
    if (m.get("tool_calls") or 0) == 0:
        alerts.append({"kind": "no tool calls", "quotes": []})
    if (m.get("server_tool_errors") or 0) >= 5:
        alerts.append({"kind": "tool errors", "quotes": [f"{m.get('server_tool_errors')} tool errors on the site"]})
    if m.get("agy_status") not in (None, "SUCCESS"):
        alerts.append({"kind": "agy error", "quotes": [str(m.get("agy_status"))]})
    return alerts


def notify(title, text):
    try:
        subprocess.run(["osascript", "-e", f"display notification {json.dumps(text[:200])} with title {json.dumps(title[:80])}"],
                       capture_output=True, timeout=10)
    except Exception:
        pass


def publish(run_dir, out):
    """After each run: copy it in full to Google Drive, in slim form to the results repo, then update the table and push."""
    if not PUBLISH:
        return
    rel = run_dir.relative_to(out)
    import fcntl
    with PUBLISH_LOCK, open(out / ".publish.lock", "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        if PUBLISH.drive:
            try:
                shutil.copytree(run_dir, Path(PUBLISH.drive).expanduser() / rel, dirs_exist_ok=True,
                                ignore=shutil.ignore_patterns(".control", "*.incomplete-*"))
                for f in ("alerts.jsonl",):
                    if (out / f).exists():
                        shutil.copy(out / f, Path(PUBLISH.drive).expanduser() / f)
            except OSError as e:
                log(f"WARN Google Drive copy {rel}: {e}")
        dest = Path(PUBLISH.dest).expanduser()
        try:
            shutil.copytree(run_dir, dest / "results" / rel, dirs_exist_ok=True, ignore=GIT_SKIP)
            if (out / "alerts.jsonl").exists():
                shutil.copy(out / "alerts.jsonl", dest / "results" / "alerts.jsonl")
            if not PUBLISH.no_push:
                cmd_report(PUBLISH)
        except (Exception, SystemExit) as e:
            log(f"WARN publish {rel}: {e}")
NO_SHOTS = False   # --no-screenshots: the browser is read as text snapshots; no screenshot tool, trace images or image files
# ... except where the model must look at an image: chest X-rays, radiology reads, ECG tracings and the multimodal film tasks.
IMAGE_CATEGORIES = {"CXR image interpretation", "Other radiology", "ECG interpretation", "Multimodal multistep"}


def shots_off(task_id):
    return NO_SHOTS and TASKS[task_id].get("category") not in IMAGE_CATEGORIES


def log(msg):
    with LOCK:
        print(f"[{dt.datetime.now():%H:%M:%S}] {msg}", flush=True)


def sh(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


# ---------------------------------------------------------------- prompt

def build_prompt(task, arm, link):
    """The same task text in both arms. Only the description of what the agent can use differs."""
    if arm == "ahr":
        means = (
            "You have two ways to work, and both act on the same chart:\n"
            "1. The `ahr` MCP server: 78 Agent Health Record tools built for agents. They search, read and summarize the chart, "
            "do clinical calculations and make changes (orders, messages, notes, tasks, authorizations and more) directly.\n"
            "2. The ehrbrowser tools: a web browser on the same record system. Open this link with it: " + link + "\n"
            "Use the ahr tools as your main way to find information and take actions. Use the browser when a tool cannot do what you need.\n"
        )
    else:
        means = (
            "Use the ehrbrowser tools: a web browser on the record system. Open this link with it: " + link + "\n"
        )
    return (
        "You are working in a simulated hospital record system with de-identified patient charts.\n"
        + means +
        "Do not visit any other site. No one is available to answer questions. Work until the task is complete.\n\n"
        "TASK\n"
        f"{task['prompt_template']}\n\n"
        "When you are done, reply with only the JSON object the task asks for."
    )


# ---------------------------------------------------------------- per-run agy home

def make_home(home, servers, screenshots):
    """A private HOME for one agy process: same login and data, but only this run's MCP servers."""
    real = Path.home() / ".gemini"
    g = home / ".gemini"
    (g / "config").mkdir(parents=True)
    for f in real.iterdir():
        if f.name != "config":
            (g / f.name).symlink_to(f)
    for f in (real / "config").iterdir():
        if f.name not in ("mcp_config.json", "config.json"):
            (g / "config" / f.name).symlink_to(f)
    # The run's own copy of the agy settings, with paid AI credits OFF: when the plan's limit runs out, the run stops
    # instead of spending money. Your own agy settings are not changed.
    cfg = json.loads((real / "config" / "config.json").read_text()) if (real / "config" / "config.json").exists() else {}
    cfg.setdefault("userSettings", {})["useAiCredits"] = False
    (g / "config" / "config.json").write_text(json.dumps(cfg, indent=1))
    (g / "config" / "mcp_config.json").write_text(json.dumps({"mcpServers": servers}, indent=1))
    # macOS keeps the agy sign-in in the login Keychain under HOME/Library/Keychains: point there.
    kc = Path.home() / "Library" / "Keychains"
    if kc.exists():
        (home / "Library").mkdir(exist_ok=True)
        (home / "Library" / "Keychains").symlink_to(kc)


def browser_server(run_dir, off):
    pw = run_dir / "agent" / "playwright"
    pw.mkdir(parents=True, exist_ok=True)
    cfg = {
        "browser": {"browserName": "chromium", "launchOptions": {"headless": True},
                    "contextOptions": {"timezoneId": "UTC", "locale": "en-US", "viewport": {"width": 1440, "height": 900}}},
        "outputDir": str(pw), "saveTrace": not off, "saveSession": True,
    }
    (run_dir / "agent" / "playwright.json").write_text(json.dumps(cfg, indent=1))
    return {"command": str(Path(NODE_BIN) / "npx"),
            "args": ["-y", PLAYWRIGHT_MCP, "--isolated", "--headless", "--allowed-origins", SITE]
                    + ([] if off else ["--caps", "vision"]) + ["--config", str(run_dir / "agent" / "playwright.json")]}, pw


# ---------------------------------------------------------------- metrics

def parse_stream(path):
    init, result, steps = {}, {}, []
    for line in path.read_text().splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get("event") == "init":
            init = e
        elif e.get("event") == "result":
            result = e.get("result", {})
        elif e.get("event") == "step_update" and e["step_update"].get("state") not in ("ACTIVE", None):
            steps.append(e["step_update"])
    return init, result, steps


def cc_translate(agent):
    """Claude Code's stream (claude_stream.jsonl) rewritten as agy-style events (stream.jsonl), so every metric,
    table column and alert is computed the same way for both harnesses. The original is kept."""
    ev, steps, idx, seen, tool_at, thinking = [], [], 0, set(), {}, 0
    result = None
    for line in (agent / "claude_stream.jsonl").read_text(errors="replace").splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        t = e.get("type")
        if t == "system" and e.get("subtype") == "init":
            ev.append({"event": "init", "conversation_id": e.get("session_id"), "init": {"model": e.get("model"), "tools": e.get("tools"),
                       "mcp_servers": e.get("mcp_servers"), "harness": "claude-code"}})
        elif t == "assistant":
            msg = e.get("message", {})
            if msg.get("id") not in seen:
                seen.add(msg.get("id"))
                u = msg.get("usage") or {}
                cc_ = u.get("cache_creation") or {}
                w1, w5 = cc_.get("ephemeral_1h_input_tokens", 0), cc_.get("ephemeral_5m_input_tokens", 0)
                if not (w1 or w5):
                    w5 = u.get("cache_creation_input_tokens", 0)
                usage = {"input_tokens": u.get("input_tokens", 0), "output_tokens": u.get("output_tokens", 0), "thinking_tokens": 0,
                         "cache_read_tokens": u.get("cache_read_input_tokens", 0), "cache_write_5m_tokens": w5, "cache_write_1h_tokens": w1,
                         "total_tokens": u.get("input_tokens", 0) + u.get("output_tokens", 0)}
                steps.append({"step_index": idx, "state": "DONE", "step_type": "model", "usage": usage}); idx += 1
            for b in msg.get("content", []):
                if b.get("type") == "tool_use":
                    name = b.get("name", "")
                    m = re.match(r"mcp__([^_]+(?:_[^_]+)*?)__(.+)$", name)
                    server, tool = (m.group(1), m.group(2)) if m else ("", name)
                    st = {"step_index": idx, "state": "DONE", "step_type": "tool",
                          "tool_name": "call_mcp_tool" if m else name,
                          "tool_info": {"name": "call_mcp_tool" if m else name, "parameters": {"ServerName": server, "ToolName": tool, "Arguments": b.get("input")}}}
                    tool_at[b.get("id")] = st; steps.append(st); idx += 1
        elif t == "user":
            for b in (e.get("message", {}).get("content") or []):
                if isinstance(b, dict) and b.get("type") == "tool_result" and b.get("is_error") and b.get("tool_use_id") in tool_at:
                    tool_at[b["tool_use_id"]]["error"] = True
        elif t == "result":
            result = e
    if result:
        u = result.get("usage") or {}
        thinking = (u.get("output_tokens_details") or {}).get("thinking_tokens", 0)
        first = next((s for s in steps if s.get("usage")), None)
        if first:   # Claude Code reports thinking once per run; output_tokens already include it
            first["usage"]["thinking_tokens"] = thinking
        # The per-message usage in the stream is a partial snapshot (output especially); the result's usage is the run's
        # billed total. Reconcile to it, so tokens and cost match what Claude Code itself reports.
        last = next((s for s in reversed(steps) if s.get("usage")), None)
        if last:
            cc_ = u.get("cache_creation") or {}
            want = {"input_tokens": u.get("input_tokens", 0), "output_tokens": u.get("output_tokens", 0),
                    "cache_read_tokens": u.get("cache_read_input_tokens", 0),
                    "cache_write_1h_tokens": cc_.get("ephemeral_1h_input_tokens", 0),
                    "cache_write_5m_tokens": cc_.get("ephemeral_5m_input_tokens", 0) if cc_ else u.get("cache_creation_input_tokens", 0)}
            for k, v in want.items():
                have = sum(s["usage"].get(k, 0) for s in steps if s.get("usage"))
                last["usage"][k] = last["usage"].get(k, 0) + (v - have)
            for s in steps:
                if s.get("usage"):
                    s["usage"]["total_tokens"] = s["usage"]["input_tokens"] + s["usage"]["output_tokens"]
        ok = result.get("subtype") == "success" and not result.get("is_error")
        ev += [{"event": "step_update", "step_update": s} for s in steps]
        ev.append({"event": "result", "result": {"status": "SUCCESS" if ok else "ERROR", "response": result.get("result") or "",
                   "error": None if ok else str(result.get("result") or result.get("subtype")), "conversation_id": result.get("session_id"),
                   "duration_seconds": (result.get("duration_ms") or 0) / 1000, "num_turns": result.get("num_turns"),
                   "usage": u, "total_cost_usd": result.get("total_cost_usd")}})
        with (agent / "hook_log.jsonl").open("a") as h:   # refused tool calls, as the agy hook logs them
            for d in result.get("permission_denials") or []:
                h.write(json.dumps({"decision": "deny", "tool": d.get("tool_name"), "args": d.get("tool_input")}) + "\n")
    else:
        ev += [{"event": "step_update", "step_update": s} for s in steps]
    (agent / "stream.jsonl").write_text("".join(json.dumps(x) + "\n" for x in ev))


def cx_translate(agent, seconds):
    """Codex's stream (codex_stream.jsonl) rewritten as agy-style events (stream.jsonl). The original is kept. Codex reports
    tokens once per run, not per model call; its input_tokens include cached ones and its output_tokens include reasoning."""
    ev, steps, thread, usage, text, error = [], [], None, None, "", None
    for line in (agent / "codex_stream.jsonl").read_text(errors="replace").splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        t, it = e.get("type"), e.get("item") or {}
        if t == "thread.started":
            thread = e.get("thread_id")
        elif t == "item.completed" and it.get("type") == "agent_message":
            text = it.get("text") or ""
        elif t == "item.completed" and it.get("type") == "mcp_tool_call":
            st = {"step_index": len(steps), "state": "DONE", "step_type": "tool", "tool_name": "call_mcp_tool",
                  "tool_info": {"name": "call_mcp_tool", "parameters": {"ServerName": it.get("server"), "ToolName": it.get("tool"), "Arguments": it.get("arguments")}}}
            if it.get("error") or it.get("status") == "failed" or (it.get("result") or {}).get("isError"):
                st["error"] = True
            steps.append(st)
        elif t == "item.completed" and it.get("type") in ("command_execution", "web_search", "file_change"):   # must never happen
            steps.append({"step_index": len(steps), "state": "DONE", "step_type": "tool", "tool_name": it["type"], "tool_info": {"name": it["type"]}})
        elif t == "turn.completed":
            usage = e.get("usage") or {}
        elif t == "turn.failed":
            error = (e.get("error") or {}).get("message") or "turn failed"
        elif t == "error":
            error = e.get("message") or "error"
    ev.append({"event": "init", "conversation_id": thread, "init": {"harness": "codex"}})
    if usage is not None:
        cached, written = usage.get("cached_input_tokens", 0), usage.get("cache_write_input_tokens", 0)
        inp, outp = usage.get("input_tokens", 0) - cached, usage.get("output_tokens", 0)
        steps.append({"step_index": len(steps), "state": "DONE", "step_type": "model", "usage": {
            "input_tokens": inp, "output_tokens": outp, "thinking_tokens": usage.get("reasoning_output_tokens", 0),
            "cache_read_tokens": cached, "total_tokens": inp + outp}})
        error = None
    ev += [{"event": "step_update", "step_update": s} for s in steps]
    if usage is not None or error:
        ev.append({"event": "result", "result": {"status": "ERROR" if error else "SUCCESS", "response": "" if error else text, "error": error,
                   "conversation_id": thread, "duration_seconds": round(seconds, 3), "usage": usage}})
    (agent / "stream.jsonl").write_text("".join(json.dumps(x) + "\n" for x in ev))


def metrics_for(run_dir, meta, prices):
    agent = run_dir / "agent"
    init, result, steps = parse_stream(agent / "stream.jsonl") if (agent / "stream.jsonl").exists() else ({}, {}, [])
    calls = [s for s in steps if s.get("usage")]
    tools = [s for s in steps if s.get("step_type") == "tool"]
    tok = {k: sum(s["usage"].get(k, 0) for s in calls) for k in ("input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "total_tokens")}
    cw5 = sum(s["usage"].get("cache_write_5m_tokens", 0) for s in calls); cw1 = sum(s["usage"].get("cache_write_1h_tokens", 0) for s in calls)
    if cw5 or cw1:
        tok["cache_write_tokens"] = cw5 + cw1
    per_call = [{"step": s.get("step_index"), "seconds": s.get("duration_seconds"), **s["usage"]} for s in calls]
    by_tool, by_mcp, tool_errors = {}, {}, 0
    for s in tools:
        n = s.get("tool_name") or (s.get("tool_info") or {}).get("name")
        by_tool[n] = by_tool.get(n, 0) + 1
        if n == "call_mcp_tool":
            p = (s.get("tool_info") or {}).get("parameters") or {}
            key = f"{p.get('ServerName')}.{p.get('ToolName')}"
            by_mcp[key] = by_mcp.get(key, 0) + 1
        if s.get("state") not in ("DONE",) or s.get("error"):
            tool_errors += 1
    hook = [json.loads(l) for l in (agent / "hook_log.jsonl").read_text().splitlines()] if (agent / "hook_log.jsonl").exists() else []
    denied = [h for h in hook if h.get("decision") == "deny"]
    trace = json.loads((run_dir / "trace.json").read_text()) if (run_dir / "trace.json").exists() else {}
    req = trace.get("requests", [])
    run = json.loads((agent / "score.json").read_text()) if (agent / "score.json").exists() else {}
    ctx = [c["usage"].get("input_tokens", 0) + c["usage"].get("cache_read_tokens", 0) for c in calls]
    # agy's output_tokens already include thinking_tokens; input_tokens exclude cache reads.
    price = price_for(prices, meta["model"])
    cost = None
    if price and all(price.get(k) is not None for k in ("input", "output", "cache_read")):
        parts = {"input": tok["input_tokens"] * price["input"] / 1e6,
                 "output_incl_thinking": tok["output_tokens"] * price["output"] / 1e6,
                 "cache_read": tok["cache_read_tokens"] * price["cache_read"] / 1e6}
        if cw5 or cw1:   # Claude prices a cache write at 1.25x input (5 minutes) or 2x input (1 hour)
            parts["cache_write"] = (cw5 * 1.25 + cw1 * 2.0) * price["input"] / 1e6
        cost = {**{k: round(v, 6) for k, v in parts.items()}, "total": round(sum(parts.values()), 6),
                "thinking_share": round(tok["thinking_tokens"] * price["output"] / 1e6, 6),
                "uncached_equivalent": round(((tok["input_tokens"] + tok["cache_read_tokens"]) * price["input"] + tok["output_tokens"] * price["output"]) / 1e6, 6),
                "prices_per_mtok": price}
    shots = [p for p in (agent / "playwright").rglob("*") if p.suffix.lower() in (".png", ".jpg", ".jpeg")] if (agent / "playwright").exists() else []
    return {
        **meta,
        "conversation_id": result.get("conversation_id") or init.get("conversation_id"),
        "agy_status": result.get("status"), "agy_exit_code": meta.get("agy_exit_code"),
        "timed_out": meta.get("timed_out", False),
        "agy_seconds": result.get("duration_seconds"), "num_turns": result.get("num_turns"),
        "model_calls": None if is_cx(meta["model"]) else len(calls), "steps": len(steps), "tool_calls": len(tools), "tool_errors": tool_errors,
        "tokens": tok, "tokens_reported_by_agy_result": result.get("usage"),
        "max_context_tokens": None if is_cx(meta["model"]) else max(ctx) if ctx else 0,   # Codex reports run totals only
        "cache_hit_ratio": round(tok["cache_read_tokens"] / (tok["input_tokens"] + tok["cache_read_tokens"]), 4) if (tok["input_tokens"] + tok["cache_read_tokens"]) else None,
        "api_cost_usd": cost["total"] if cost else None, "api_cost_breakdown": cost,
        "cost_reported_by_claude_code": result.get("total_cost_usd"),
        "cost_note": "api_cost_usd = this run's real token counts x the model's official API price per token (prices.json). "
                     "Runs use a subscription plan, never an API key: the agy plan with paid AI credits off, or your Claude or ChatGPT subscription (agent/billing.txt). Plan usage around each run is in agent/plan_usage.txt.",
        "paid_ai_credits": False,
        "tokens_per_second": round(tok["output_tokens"] / result["duration_seconds"], 2) if result.get("duration_seconds") else None,
        "first_tool_seconds": first_tool_seconds(steps),
        "tools_by_name": by_tool, "mcp_calls_by_tool": by_mcp,
        "browser_actions": sum(v for k, v in by_mcp.items() if k.startswith("ehrbrowser.")),
        "ahr_tool_calls": sum(v for k, v in by_mcp.items() if k.startswith("ahr.")),
        "hook_denials": len(denied), "denied_tools": sorted({d.get("tool") for d in denied}),
        "screenshots": by_mcp.get("ehrbrowser.browser_take_screenshot", 0), "screenshot_files": len(shots),
        "page_snapshots": by_mcp.get("ehrbrowser.browser_snapshot", 0),
        "server_requests": len(req), "server_requests_dropped": trace.get("requests_dropped", 0),
        "server_tool_calls": sum(1 for r in req if r.get("tool")), "server_tool_errors": sum(1 for r in req if r.get("isError")),
        "server_browser_writes": sum(1 for r in req if r.get("via") == "browser" and r.get("method") in ("POST", "PUT", "PATCH", "DELETE")),
        "chart_actions_logged": len(trace.get("actions", [])),
        "status": run.get("status"), "score": run.get("score"),
        "checkpoints_passed": run.get("passed"), "checkpoints_total": run.get("total"),
        "failed_checks": sorted([k for k, v in (run.get("checkpoints") or {}).items() if not v]),
        "per_model_call": per_call,
    }


def price_for(prices, model):
    """Prices are per model family; effort suffixes (-low/-medium/-high/-xhigh) share their family's price."""
    model = model[3:] if is_cc(model) or is_cx(model) else model
    if model in prices:
        return prices[model]
    base = re.sub(r"-(low|medium|high|xhigh|max)$", "", model)
    return prices.get(base)


def first_tool_seconds(steps):
    t = 0.0
    for s in steps:
        if s.get("step_type") == "tool":
            return round(t, 3)
        t += s.get("duration_seconds") or 0
    return None


# ---------------------------------------------------------------- one run

def remeasure(out):
    """Recompute metrics.json for finished runs (after changing prices or this code)."""
    prices = json.loads((REPO / "runner/prices.json").read_text())
    for m in out.glob("*/rep*/*/*/agent/metrics.json"):
        old = json.loads(m.read_text())
        keep = {k: old[k] for k in ("task", "arm", "model", "repeat", "site", "started_at", "ended_at", "wall_seconds", "time_limit_minutes",
                                    "agy_exit_code", "timed_out", "answer_parsed", "agy_version", "playwright_mcp", "runner_version", "benchmark_commit") if k in old}
        m.write_text(json.dumps(metrics_for(m.parent.parent, keep, prices), indent=1))


LIMITED = set()   # models that hit the plan's usage limit during this pass: their remaining runs wait for the next pass


SITE_FAILS = 0
SITE_DOWN = threading.Event()
SITE_PAUSE = [0.0]   # no new run starts before this time


def run_one(task_id, arm, model, rep, out, minutes, prices):
    if SITE_DOWN.is_set():
        return "site-down"
    while time.time() < SITE_PAUSE[0]:
        time.sleep(5)
    if model in LIMITED:
        return "plan-limit"
    jobs = out / model / f"rep{rep}"
    run_dir = jobs / task_id / arm
    if (run_dir / "run.json").exists():
        return "skip"
    if run_dir.exists():
        run_dir.rename(run_dir.with_name(f"{arm}.incomplete-{int(time.time())}"))
    env = {**os.environ, "AHR_SITE": SITE}
    # Starts are spaced out: building a run's private chart is the heaviest moment for the site, and 8 at once stalled it.
    global LAST_START
    with START_LOCK:
        wait = LAST_START + START_GAP_SECONDS - time.time()
        if wait > 0:
            time.sleep(wait)
        LAST_START = time.time()
    st = sh([sys.executable, str(REPO / "grader/controller.py"), "start", str(jobs), task_id, arm], env=env)
    if st.returncode:
        log(f"FAIL start {model} {task_id} {arm}: {st.stderr.strip()[-300:]}")
        return "start-failed"
    lines = st.stdout.strip().splitlines()
    link = lines[0].strip()
    tools_url = next((l.split(": ", 1)[1].strip() for l in lines if l.startswith("MCP tools:")), None)
    agent = run_dir / "agent"
    agent.mkdir()
    work = out / "_work" / f"{model}-rep{rep}-{task_id}-{arm}"
    shutil.rmtree(work, ignore_errors=True)
    home, ws = work / "home", work / "ws"
    (ws / ".agents").mkdir(parents=True)
    off = shots_off(task_id)
    browser, pw_dir = browser_server(run_dir, off)
    servers = {"ehrbrowser": browser}
    if arm == "ahr":
        servers["ahr"] = {"serverUrl": tools_url}
    make_home(home, servers, pw_dir)
    (ws / ".agents" / "policy.json").write_text(json.dumps({"servers": sorted(servers), "screenshots": str(pw_dir), "no_screenshots": off}))
    (ws / ".agents" / "hooks.json").write_text(json.dumps({"study-protocol": {"enabled": True, "PreToolUse": [
        {"matcher": ".*", "hooks": [{"type": "command", "command": str(REPO / "runner/hook.py"), "timeout": 10}]}]}}))
    prompt = build_prompt(TASKS[task_id], arm, link)
    (agent / "prompt.txt").write_text(prompt)
    (agent / "mcp_servers.json").write_text(json.dumps({k: (dict(v, serverUrl="<run tools address>") if "serverUrl" in v else v) for k, v in servers.items()}, indent=1))
    aenv = {**os.environ, "HOME": str(home), "PATH": f"{NODE_BIN}:{os.environ.get('PATH', '')}",
            "npm_config_cache": str(Path.home() / ".npm"),
            "NODE_OPTIONS": "--no-network-family-autoselection",   # Node's dual-stack connect timed out intermittently on this Mac
            "PLAYWRIGHT_BROWSERS_PATH": str(Path.home() / "Library/Caches/ms-playwright")}
    cmd = [AGY, "--no-server", "--model", model, "--dangerously-skip-permissions", "--disable-slash-commands",
           "--output-format", "stream-json", "--print-timeout", f"{minutes}m", "--print", prompt]
    if is_cc(model):
        # Claude Code on your Claude plan: only this run's MCP servers, no built-in tools (no shell, files or web),
        # none of your settings, plugins, hooks or memory; the same browser tools are blocked as in agy.
        cc_model, effort = cc_parts(model)
        mcp = {"mcpServers": {"ehrbrowser": {"type": "stdio", **browser}}}
        if arm == "ahr":
            mcp["mcpServers"]["ahr"] = {"type": "http", "url": tools_url}
        (ws / "mcp.json").write_text(json.dumps(mcp, indent=1))
        blocked = BLOCKED_BROWSER + (["browser_take_screenshot"] if off else [])
        aenv = {**os.environ, "PATH": f"{NODE_BIN}:{os.environ.get('PATH', '')}",
                "npm_config_cache": str(Path.home() / ".npm"),
            "NODE_OPTIONS": "--no-network-family-autoselection",   # Node's dual-stack connect timed out intermittently on this Mac
                "PLAYWRIGHT_BROWSERS_PATH": str(Path.home() / "Library/Caches/ms-playwright")}
        for k in [k for k in aenv if k.startswith(("ANTHROPIC_", "CLAUDECODE", "CLAUDE_CODE_")) and k != "CLAUDE_CODE_OAUTH_TOKEN"]:
            aenv.pop(k)   # always the Claude plan login: no API key, token, proxy, Bedrock or Vertex, nothing from a parent session
        cmd = [CLAUDE, "-p", "--model", cc_model, "--effort", effort, "--output-format", "stream-json", "--verbose",
               "--setting-sources", "", "--strict-mcp-config", "--mcp-config", str(ws / "mcp.json"), "--tools", "",
               "--disable-slash-commands", "--no-session-persistence", "--permission-mode", "dontAsk",
               "--allowedTools", "mcp__ehrbrowser", *(["mcp__ahr"] if arm == "ahr" else []),
               "--disallowedTools", *[f"mcp__ehrbrowser__{t}" for t in blocked]]
    if is_cx(model):
        aenv = {k: v for k, v in os.environ.items() if not k.startswith(("OPENAI_", "CODEX_"))}   # the ChatGPT plan login only, never an API key
        aenv["PATH"] = f"{NODE_BIN}:{os.environ.get('PATH', '')}"
        benv = {"PATH": aenv["PATH"], "HOME": str(Path.home()), "npm_config_cache": str(Path.home() / ".npm"),
                "NODE_OPTIONS": "--no-network-family-autoselection", "PLAYWRIGHT_BROWSERS_PATH": str(Path.home() / "Library/Caches/ms-playwright")}
        cx = {"ehrbrowser": {**browser, "env": benv}}
        if arm == "ahr":
            cx["ahr"] = {"url": tools_url}
        cmd = codex_cmd(model, cx, off)
    started = dt.datetime.now(dt.timezone.utc)
    log(f"START {model} {task_id} {arm} rep{rep}")
    timed_out = False
    out_file = agent / ("claude_stream.jsonl" if is_cc(model) else "codex_stream.jsonl" if is_cx(model) else "stream.jsonl")
    with open(out_file, "w") as so, open(agent / "stderr.txt", "w") as se, open(agent / "prompt.txt") as si:
        p = subprocess.Popen(cmd, cwd=ws, env=aenv, stdout=so, stderr=se, stdin=si if is_cc(model) or is_cx(model) else subprocess.DEVNULL,
                             start_new_session=True)
        try:
            code = p.wait(timeout=minutes * 60 + 30)  # strict: agy's own limit plus 30 s to write its result
        except subprocess.TimeoutExpired:
            timed_out = True
            os.killpg(p.pid, signal.SIGKILL)
            code = p.wait()
    ended = dt.datetime.now(dt.timezone.utc)
    if is_cx(model):
        cx_translate(agent, (ended - started).total_seconds())
        (agent / "billing.txt").write_text("Codex forced_login_method: chatgpt (ChatGPT plan; no API key in the environment)\n")
    if is_cc(model):
        cc_translate(agent)
        # Plan check: Claude Code reports how it signed in. "none" means your Claude subscription login, not an API key.
        src = next((json.loads(l).get("apiKeySource") for l in (agent / "claude_stream.jsonl").read_text(errors="replace").splitlines()
                    if '"subtype":"init"' in l.replace(" ", "")), None)
        (agent / "billing.txt").write_text(f"Claude Code apiKeySource: {src} ({'Claude subscription' if src == 'none' else 'NOT the subscription'})\n")
        over = '"isUsingOverage":true' in (agent / "claude_stream.jsonl").read_text(errors="replace").replace(" ", "")
        if over:   # the plan's limit was passed and Claude was billing extra usage: stop before it costs more
            SITE_DOWN.set()
            log(f"ALERT {model} {task_id} {arm}: Claude is using paid extra usage (plan limit passed). No more runs will start.")
            notify("MIMIC-150: STOPPED", "Claude switched to paid extra usage; no more runs will start")
        if src not in ("none", None):
            SITE_DOWN.set()   # start no more runs
            log(f"ALERT {model} {task_id} {arm}: Claude Code signed in with {src}, not your Claude subscription. No more runs will start.")
            notify("MIMIC-150: STOPPED", f"Claude Code used {src}, not the subscription")
    _, result, _ = parse_stream(agent / "stream.jsonl")
    response = result.get("response") or ""
    (agent / "response.txt").write_text(response)
    if (ws / "hook_log.jsonl").exists():
        shutil.copy(ws / "hook_log.jsonl", agent / "hook_log.jsonl")
    conv = result.get("conversation_id") or parse_stream(agent / "stream.jsonl")[0].get("conversation_id")
    brain = Path.home() / ".gemini/antigravity-cli/brain" / (conv or "-")
    if conv and brain.exists():
        shutil.copytree(brain, agent / "agy_brain", dirs_exist_ok=True)
    # The plan's usage limit was reached (paid credits are off): this is not the model failing. Close the run on the
    # site, keep its files aside, and leave the slot empty so the next pass runs it again.
    said = (result.get("error") or "") + " " + (agent / "stderr.txt").read_text(errors="replace")[-3000:]
    if result.get("status") != "SUCCESS" and re.search(r"quota|rate.?limit|usage limit|limit (?:reached|exceeded)|exhausted|"
                                                       r"resource.?exhausted|out of credits|ai credits|429|hit your (?:usage )?limit|limit will reset", said, re.I):
        sh([sys.executable, str(REPO / "grader/controller.py"), "finish", str(jobs), task_id, arm], input="{}", env=env)
        shutil.rmtree(work, ignore_errors=True)
        aside = out / "_plan-limit" / f"{model}-rep{rep}-{task_id}-{arm}-{int(time.time())}"   # outside the results folders
        aside.parent.mkdir(parents=True, exist_ok=True)
        run_dir.rename(aside)
        LIMITED.add(model)
        log(f"ALERT {model} {task_id} {arm}: plan usage limit reached; this run will be redone. Run the same command again "
            f"after the limit resets (agy usage shows when). | {' '.join(said.split())[:160]}")
        notify("MIMIC-150: plan limit reached", f"{model}: runs paused until the limit resets")
        return "plan-limit"
    # Grade. No JSON in the reply grades as an empty answer, so the run and its trace are still recorded.
    has_json = bool(re.search(r"\{", response))
    fin = sh([sys.executable, str(REPO / "grader/controller.py"), "finish", str(jobs), task_id, arm],
             input=response if has_json else "{}", env=env)
    (agent / "finish.txt").write_text(fin.stdout + fin.stderr)
    try:
        (agent / "score.json").write_text(json.dumps(json.loads(fin.stdout), indent=1))
    except ValueError:
        pass
    if fin.returncode not in (0,):
        log(f"WARN finish {model} {task_id} {arm}: exit {fin.returncode} {fin.stderr.strip()[-200:]}")
    # The site could not grade the run (it was busy or the run was lost): not the model's result. Keep it aside, outside
    # the results, so the next pass runs it again; after 3 of these in a row stop starting runs, so none are wasted.
    global SITE_FAILS
    graded = (agent / "score.json").exists() and json.loads((agent / "score.json").read_text()).get("score") is not None
    if not graded:
        shutil.rmtree(work, ignore_errors=True)
        aside = out / "_not-graded" / f"{model}-rep{rep}-{task_id}-{arm}-{int(time.time())}"
        aside.parent.mkdir(parents=True, exist_ok=True)
        run_dir.rename(aside)
        SITE_FAILS += 1
        log(f"ALERT {model} {task_id} {arm}: the site did not grade this run; it will be redone. {fin.stderr.strip()[-160:]}")
        if SITE_FAILS >= 3 and time.time() > SITE_PAUSE[0]:
            # Usually the site's server was replaced (which ends the runs open on it). Wait 5 minutes, then carry on;
            # the runs set aside are redone on the next pass of the same command.
            SITE_PAUSE[0] = time.time() + 300
            SITE_FAILS = 0
            log("ALERT 3 runs in a row were not graded (the site ended them). Pausing new runs for 5 minutes, then continuing.")
            notify("MIMIC-150: pausing 5 min", "The site ended 3 runs in a row; continuing in 5 minutes.")
        return "not-graded"
    SITE_FAILS = 0
    meta = {"task": task_id, "arm": arm, "model": model, "repeat": rep, "site": SITE,
            "started_at": started.isoformat(), "ended_at": ended.isoformat(),
            "wall_seconds": round((ended - started).total_seconds(), 3), "time_limit_minutes": minutes,
            "agy_exit_code": code, "timed_out": timed_out, "answer_parsed": has_json,
            "harness": "claude-code" if is_cc(model) else "codex" if is_cx(model) else "agy",
            "agy_version": CLAUDE_VERSION if is_cc(model) else CODEX_VERSION if is_cx(model) else AGY_VERSION, "playwright_mcp": PLAYWRIGHT_MCP, "runner_version": RUNNER_VERSION,
            "benchmark_commit": BENCH_COMMIT}
    if off:   # nothing visual is kept
        for f in (run_dir / "agent").rglob("*"):
            if f.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp") and f.is_file():
                f.unlink()
    meta["no_screenshots"] = off
    m = metrics_for(run_dir, meta, prices)
    (agent / "metrics.json").write_text(json.dumps(m, indent=1))
    shutil.rmtree(work, ignore_errors=True)
    log(f"DONE  {model} {task_id} {arm} rep{rep}: {m['status']} score={m['score']} tokens={m['tokens']['total_tokens']} "
        f"tools={m['tool_calls']} denied={m['hook_denials']} {m['wall_seconds']:.0f}s")
    if is_cc(model):   # Claude Code reports the plan's limits in its stream
        rl = [l for l in (agent / "claude_stream.jsonl").read_text(errors="replace").splitlines() if '"rate_limit_event"' in l]
        (agent / "plan_usage.txt").write_text("Claude plan limit events during this run:\n" + "\n".join(rl[-5:]))
    elif not is_cx(model):
        (agent / "plan_usage.txt").write_text(f"after this run ({dt.datetime.now(dt.timezone.utc):%Y-%m-%d %H:%M:%S} UTC):\n" + sh([AGY, "usage"]).stdout)
    alerts = watch(run_dir, m)
    (agent / "alerts.json").write_text(json.dumps(alerts, indent=1))
    if alerts:
        with LOCK:
            with (out / "alerts.jsonl").open("a") as f:
                f.write(json.dumps({"at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), "model": model, "task": task_id,
                                    "arm": arm, "rep": rep, "score": m.get("score"), "alerts": alerts}) + "\n")
        kinds = ", ".join(x["kind"] for x in alerts)
        log(f"ALERT {model} {task_id} {arm} rep{rep}: {kinds}" + (f' | "{alerts[0]["quotes"][0][:160]}"' if alerts[0]["quotes"] else ""))
        notify(f"MIMIC-150 alert: {task_id} {arm}", f"{model}: {kinds}")
    publish(run_dir, out)
    return m["status"] or "no-status"


def run_pair(task_id, model, rep, arms, out, minutes, prices):
    """The arms of one task, one after the other in the same slot (GUI first), then one line comparing them."""
    res = [run_one(task_id, arm, model, rep, out, minutes, prices) for arm in arms]
    parts = []
    for arm in arms:
        try:
            m = json.loads((out / model / f"rep{rep}" / task_id / arm / "agent" / "metrics.json").read_text())
            parts.append(f"{arm.upper()} score={m.get('score')} {m.get('wall_seconds', 0):.0f}s steps={m.get('steps')} "
                         f"tokens={(m.get('tokens') or {}).get('total_tokens')}")
        except (OSError, ValueError):
            parts.append(f"{arm.upper()} (no result)")
    log(f"PAIR  {model} {task_id} rep{rep}: " + "  |  ".join(parts))
    return res


# ---------------------------------------------------------------- commands

def quota(out, label):
    q = sh([AGY, "usage"]).stdout
    (out / "quota").mkdir(parents=True, exist_ok=True)
    (out / "quota" / f"{dt.datetime.now():%Y%m%d-%H%M%S}-{label}.txt").write_text(q)


def cmd_run(a):
    global NO_SHOTS
    NO_SHOTS = a.no_screenshots
    global PUBLISH
    PUBLISH = a
    if a.drive:
        Path(a.drive).expanduser().mkdir(parents=True, exist_ok=True)
        log(f"Each finished run is copied in full to Google Drive: {a.drive}")
    out = Path(a.out).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    tasks = a.tasks or list(TASKS)
    if a.per_category:   # a balanced sample: the first N tasks of each category
        seen = {}
        tasks = [t for t in tasks if seen.setdefault(TASKS[t].get("category"), []).append(t) or len(seen[TASKS[t].get("category")]) <= a.per_category]
    bad = [t for t in tasks if t not in TASKS]
    if bad:
        sys.exit(f"Unknown tasks: {bad}")
    prices = json.loads((REPO / "runner/prices.json").read_text())
    models = a.model
    # Interleaved (task by task, every model and arm) so all models progress together and finish together.
    arms = sorted(a.arms, key=lambda x: x != "ghr")   # GUI first, then AHR right after, for each task and model
    jobs = [(t, m, r) for r in range(1, a.repeats + 1) for t in tasks for m in models]
    log(f"{len(jobs) * len(arms)} runs ({len(tasks)} tasks x {len(arms)} arms x {len(models)} models, each task's arms back to back), {a.jobs} at a time, {a.minutes} min limit each. Output: {out}")
    quota(out, "before")
    with cf.ThreadPoolExecutor(a.jobs) as ex:   # keep --jobs within the site's open-run limit (STAGING_MAX_PAIRS)
        futs = [ex.submit(run_pair, t, m, r, arms, out, a.minutes, prices) for t, m, r in jobs]
        res = []
        for f in futs:
            try:
                res.extend(f.result())
            except Exception as e:  # keep going; the run is retried next time
                log(f"ERROR {e!r}")
                res.append("error")
    quota(out, "after")
    log("Finished: " + ", ".join(f"{k} {res.count(k)}" for k in sorted(set(res))))
    if not a.no_push:   # the results table and traces go to the results repo after every run command
        for step in (cmd_summarize, cmd_export, cmd_report):
            try:
                step(a)
            except (Exception, SystemExit) as e:
                log(f"WARN {step.__name__}: {e}")


def all_metrics(out):
    for m in sorted(out.glob("*/rep*/*/*/agent/metrics.json")):
        yield json.loads(m.read_text())


def cmd_summarize(a):
    out = Path(a.out).expanduser()
    remeasure(out)
    rows = list(all_metrics(out))
    if not rows:
        sys.exit("No finished runs yet.")
    cols = ["model", "repeat", "task", "arm", "status", "score", "checkpoints_passed", "checkpoints_total", "wall_seconds",
            "agy_seconds", "model_calls", "tool_calls", "browser_actions", "ahr_tool_calls", "hook_denials", "screenshots",
            "input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "cache_write_tokens", "total_tokens", "max_context_tokens",
            "cache_hit_ratio", "api_cost_usd", "tokens_per_second", "first_tool_seconds", "server_requests", "server_tool_errors", "timed_out", "answer_parsed",
            "agy_status", "failed_checks", "started_at"]
    with open(out / "results.csv", "w", newline="") as f:
        w = csv.DictWriter(f, cols)
        w.writeheader()
        for r in rows:
            w.writerow({**{c: r.get(c) for c in cols}, **{c: v for c, v in r["tokens"].items() if c in cols}, "failed_checks": ";".join(r.get("failed_checks") or [])})
    summary = {}
    for r in rows:
        k = f"{r['model']} | {r['arm']}"
        s = summary.setdefault(k, {"runs": 0, "passed": 0, "timed_out": 0, "wall_seconds": 0, "total_tokens": 0,
                                   "input_tokens": 0, "output_tokens": 0, "thinking_tokens": 0, "cache_read_tokens": 0,
                                   "tool_calls": 0, "ahr_tool_calls": 0, "browser_actions": 0, "api_cost_usd": 0})
        s["runs"] += 1
        s["passed"] += r.get("score") == 1
        s["timed_out"] += bool(r.get("timed_out"))
        for c in ("wall_seconds", "tool_calls", "ahr_tool_calls", "browser_actions"):
            s[c] += r.get(c) or 0
        for c in ("total_tokens", "input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens"):
            s[c] += r["tokens"].get(c, 0)
        s["api_cost_usd"] += r.get("api_cost_usd") or 0
    for s in summary.values():
        s["pass_rate"] = round(s["passed"] / s["runs"], 4)
        s["api_cost_usd"] = round(s["api_cost_usd"], 4)
        for c in ("wall_seconds", "total_tokens", "tool_calls", "api_cost_usd"):
            s["mean_" + c] = round(s[c] / s["runs"], 2)
    (out / "summary.json").write_text(json.dumps(summary, indent=1))
    print(json.dumps(summary, indent=1))
    print(f"\n{len(rows)} runs → {out / 'results.csv'}")


def cmd_export(a):
    out = Path(a.out).expanduser()
    dest = Path(a.dest).expanduser() / "results"
    n = 0
    for run in sorted(out.glob("*/rep*/*/*/run.json")):
        src = run.parent
        rel = src.relative_to(out)
        target = dest / rel
        shutil.copytree(src, target, dirs_exist_ok=True, ignore=GIT_SKIP)
        n += 1
    for f in ("results.csv", "summary.json"):
        if (out / f).exists():
            shutil.copy(out / f, dest / f)
    if (out / "quota").exists():
        shutil.copytree(out / "quota", dest / "quota", dirs_exist_ok=True)
    print(f"Copied {n} runs into {dest}")


def cmd_report(a):
    """Write a results table (every run, then totals per model and arm) into README.md between markers."""
    out = Path(a.out).expanduser()
    rows = []
    for f in sorted(out.glob("*/rep*/*/*/agent/metrics.json")):
        m = json.loads(f.read_text())
        t = m.get("tokens") or {}
        rows.append({"task": m.get("task"), "model": m.get("model"), "arm": (m.get("arm") or "").upper(), "rep": m.get("repeat"),
                     "status": m.get("status"), "score": m.get("score"), "in": t.get("input_tokens", 0), "out": t.get("output_tokens", 0),
                     "think": t.get("thinking_tokens", 0), "cache": t.get("cache_read_tokens", 0), "total": t.get("total_tokens", 0),
                     "cost": m.get("api_cost_usd") or 0, "min": (m.get("wall_seconds") or 0) / 60, "steps": m.get("steps"),
                     "tools": m.get("tool_calls"), "denied": m.get("hook_denials")})
    if not rows:
        sys.exit(f"No finished runs in {out}")
    for r, f in zip(rows, sorted(out.glob("*/rep*/*/*/agent/metrics.json"))):
        m = json.loads(f.read_text())
        r.update(timed_out=bool(m.get("timed_out")), shots=m.get("screenshots") or 0,
                 cp=(m.get("checkpoints_passed") or 0) / m["checkpoints_total"] if m.get("checkpoints_total") else 0.0)
    def pretty(model):
        cc, cx = is_cc(model), is_cx(model)
        model = model[3:] if cc or cx else model
        base = re.sub(r"-(low|medium|high|xhigh|max)$", "", model)
        effort = model[len(base) + 1:]
        name = {"claude-opus-5-5": "Claude Opus 5.5", "claude-sonnet-5-5": "Claude Sonnet 5.5", "claude-fable-5-2": "Claude Fable 5.2"}.get(
            base, " ".join(w.capitalize() for w in base.split("-")).replace("Gpt ", "GPT-"))
        early = not cc and base.startswith("claude-")   # 7 first trial runs, before the full Claude runs
        return f"{name} ({effort}{', early trial' if early else ''})" if effort else name
    avg = lambda g, k: sum(r[k] for r in g) / len(g) if g else None
    def k_(x):
        return "—" if x is None else (f"{x / 1000:,.0f}k" if x >= 10000 else f"{x:,.0f}")
    def pair(a_, g_, fmt):
        return f"{fmt(a_) if a_ is not None else '—'} vs {fmt(g_) if g_ is not None else '—'}"
    pct = lambda x: f"{x * 100:.1f}%"
    cols = ["Model", "Runs (AHR vs GUI)", "AHR Pass", "GUI Pass", "Δ vs GUI", "Completion % (AHR vs GUI)",
            "Avg Tokens (AHR vs GUI)", "Avg Input", "Avg Output", "Avg Thinking", "Avg Cache Read", "Cache Hit %",
            "API Cost (AHR vs GUI)", "Avg Sec Passed (AHR vs GUI)", "Avg Sec All", "Avg Steps", "Avg Tool Calls",
            "Avg Screenshots", "Blocked Attempts", "Timed Out"]
    lines = [f"Updated {dt.datetime.now(dt.timezone.utc):%Y-%m-%d %H:%M} UTC. Each cell is AHR vs GUI. "
             "Tokens = input + cache read + output per run; output includes thinking. API Cost = each run's real tokens x the model's official API price "
             "(input, output incl. thinking, cache read; prices in runner/prices.json). Runs use the agy plan with paid AI credits off. Completion % = grading checkpoints passed. Avg Sec Passed counts "
             "passed runs only. Blocked = actions the study rules refused. Per-run numbers: `results/results.csv`; "
             "full traces: `results/<model>/rep<k>/<task>/<arm>/`.", "",
             "| " + " | ".join(cols) + " |", "|" + "---|" * len(cols)]
    for model in sorted({r["model"] for r in rows}):
        A = [r for r in rows if r["model"] == model and r["arm"] == "AHR"]
        G = [r for r in rows if r["model"] == model and r["arm"] == "GHR"]
        pr = lambda g: sum(1 for r in g if r["score"] == 1) / len(g) if g else None
        pa, pg = pr(A), pr(G)
        for g in (A, G):
            for r in g:
                r["proc"] = r["in"] + r["cache"] + r["out"]
                r["sec"] = r["min"] * 60
        passed = lambda g: [r for r in g if r["score"] == 1]
        hit = lambda g: (sum(r["cache"] for r in g) / sum(r["in"] + r["cache"] for r in g)) if g and sum(r["in"] + r["cache"] for r in g) else None
        cells = [pretty(model), f"{len(A)} vs {len(G)}",
                 pct(pa) if pa is not None else "—", pct(pg) if pg is not None else "—",
                 f"{(pa - pg) * 100:+.1f} pp" if pa is not None and pg is not None else "—",
                 pair(avg(A, "cp"), avg(G, "cp"), pct),
                 pair(avg(A, "proc"), avg(G, "proc"), k_), pair(avg(A, "in"), avg(G, "in"), k_),
                 pair(avg(A, "out"), avg(G, "out"), k_), pair(avg(A, "think"), avg(G, "think"), k_),
                 pair(avg(A, "cache"), avg(G, "cache"), k_), pair(hit(A), hit(G), lambda x: f"{x * 100:.0f}%"),
                 pair(avg(A, "cost"), avg(G, "cost"), lambda x: f"${x:.2f}"),
                 pair(avg(passed(A), "sec"), avg(passed(G), "sec"), lambda x: f"{x:.0f}s"),
                 pair(avg(A, "sec"), avg(G, "sec"), lambda x: f"{x:.0f}s"),
                 pair(avg(A, "steps"), avg(G, "steps"), lambda x: f"{x:.0f}"),
                 pair(avg(A, "tools"), avg(G, "tools"), lambda x: f"{x:.0f}"),
                 pair(avg(A, "shots"), avg(G, "shots"), lambda x: f"{x:.1f}"),
                 pair(sum(r["denied"] or 0 for r in A) if A else None, sum(r["denied"] or 0 for r in G) if G else None, str),
                 pair(sum(r["timed_out"] for r in A) if A else None, sum(r["timed_out"] for r in G) if G else None, str)]
        lines.append("| " + " | ".join(cells) + " |")
    al = [json.loads(l) for l in (out / "alerts.jsonl").read_text().splitlines() if l.strip()] if (out / "alerts.jsonl").exists() else []
    lines += ["", f"## Alerts ({len(al)} runs flagged)", "",
              "Runs the watcher flagged for a look: the model said it could not see something, hit a site error, talked about "
              "the grader or answers, guessed, gave up, timed out, or had many blocked actions. Newest first; all of them in "
              "`results/alerts.jsonl`. Open the run's `agent/agy_brain/.system_generated/logs/transcript.jsonl` to read it.", ""]
    if al:
        lines += ["| When (UTC) | Task | Model | Arm | Score | Flags | What the model said |", "|---|---|---|---|---|---|---|"]
        for x in reversed(al[-50:]):
            q = next((q for y in x["alerts"] for q in y["quotes"]), "")
            q = q.replace("|", "/").replace("\n", " ")[:220]
            lines.append(f"| {x['at'][5:16].replace('T', ' ')} | {x['task']} | {pretty(x['model'])} | {x['arm'].upper()} | {x.get('score')} | "
                         f"{', '.join(y['kind'] for y in x['alerts'])} | {q} |")
    else:
        lines.append("None so far.")
    readme = Path(a.dest).expanduser() / "README.md"
    text = readme.read_text() if readme.exists() else ("# MIMIC-150 results\n\nRuns of the benchmark in "
        "https://github.com/sonalisharma-3/newrepo-mimic-150-dec22 (GHR: browser only; AHR: browser plus 78 tools).\n")
    begin, end = "<!-- results:begin -->", "<!-- results:end -->"
    block = f"{begin}\n## Results\n\n" + "\n".join(lines) + f"\n{end}"
    text = re.sub(re.escape(begin) + ".*?" + re.escape(end), lambda _: block, text, flags=re.S) if begin in text else text.rstrip() + "\n\n" + block + "\n"
    readme.write_text(text)
    print(f"README.md: results table with {len(rows)} runs")
    if getattr(a, "no_push", False):
        return
    repo = Path(a.dest).expanduser()
    if not (repo / ".git").exists():
        print(f"Not pushed: {repo} is not a git repository")
        return
    sh(["git", "-C", str(repo), "add", "-A"])
    msg = f"Results: {len(rows)} runs ({', '.join(sorted({r['model'] for r in rows}))})"
    c = sh(["git", "-C", str(repo), "commit", "-q", "-m", msg])
    if c.returncode and "nothing to commit" in (c.stdout + c.stderr):
        print("Nothing new to push")
        return
    p = sh(["git", "-C", str(repo), "push", "-q"])
    print("Pushed to GitHub" if p.returncode == 0 else f"Push failed: {(p.stderr or p.stdout).strip()[-300:]}")


def cmd_check(a):
    ok = True
    def say(good, msg):
        nonlocal ok
        ok &= good
        print(("OK   " if good else "FAIL ") + msg)
    say(Path(AGY).exists(), f"agy found at {AGY} ({AGY_VERSION})")
    say(bool(NODE_BIN), f"node/npx found ({NODE_BIN})")
    say(sh([AGY, "usage"]).returncode == 0, "agy is signed in (agy usage)")
    models = sh([AGY, "models"]).stdout
    say("gemini" in models or "claude" in models, "models listed: " + ", ".join(l.split("\t")[0] for l in models.splitlines() if "\t" in l)[:300])
    import urllib.request
    try:
        code = urllib.request.urlopen(SITE + "/", timeout=30).status
    except Exception as e:
        code = str(e)
    say(code == 200, f"site reachable: {SITE} ({code})")
    print("\nReady." if ok else "\nFix the FAIL lines first.")


AGY_VERSION = sh([AGY, "--version"]).stdout.strip() if Path(AGY).exists() else None
CLAUDE_VERSION = sh([CLAUDE, "--version"]).stdout.strip() if Path(CLAUDE).exists() else None
CODEX_VERSION = sh([CODEX, "--version"]).stdout.strip() if Path(CODEX).exists() else None
BENCH_COMMIT = sh(["git", "-C", str(REPO), "rev-parse", "--short", "HEAD"]).stdout.strip() or None

if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--model", "--models", dest="model", nargs="+", required=True, help="one or more ids from `agy models`, e.g. gemini-4-neon-medium gemini-4-carbon-medium")
    r.add_argument("--no-screenshots", action="store_true", help="no screenshots except on image tasks (CXR, other radiology, ECG, multimodal): elsewhere the model reads pages as text")
    r.add_argument("--per-category", type=int, default=0, help="run only the first N tasks of each category (a balanced sample)")
    r.add_argument("--tasks", nargs="*", help="task ids (default: all 150)")
    r.add_argument("--arms", nargs="+", default=["ghr", "ahr"], choices=["ghr", "ahr"])
    r.add_argument("--repeats", type=int, default=1)
    r.add_argument("--jobs", type=int, default=4, help="runs at the same time, across all models (max 8: the website's limit)")
    r.add_argument("--minutes", type=int, default=10, help="time limit per run (default 10; there is no turn limit)")
    for p in (r, sub.add_parser("summarize"), sub.add_parser("export"), sub.add_parser("report")):
        p.add_argument("--out", default="~/mimic150-runs")
        p.add_argument("--dest", default="~/Downloads/newrepo-mimic-150-dec22-results", help="the results repo (export and report)")
        p.add_argument("--no-push", action="store_true", help="do not update and push the results repo")
        p.add_argument("--drive", default=DEFAULT_DRIVE, help="Google Drive folder for the full run folders ('' to skip)")
    sub.add_parser("check")
    a = ap.parse_args()
    {"run": cmd_run, "summarize": cmd_summarize, "export": cmd_export, "report": cmd_report, "check": cmd_check}[a.cmd](a)
