#!/usr/bin/env python3
"""agy PreToolUse hook: the study protocol. Every tool call passes through here and is logged.

Allowed: the run's own MCP servers (ehrbrowser, and ahr in the AHR arm), reading those servers' tool
schemas and agy's offloaded tool outputs, screenshots of this run, finish and wait. Everything else
(terminal, files, web search, URL fetching, agy's built-in browser, subagents, page scripts, network
inspection) is denied with a reason the model sees.
"""
import json, os, sys, time

BLOCKED_BROWSER = {
    "browser_evaluate", "browser_run_code", "browser_run_code_unsafe", "browser_network_requests",
    "browser_network_request", "browser_console_messages", "browser_file_upload", "browser_install",
}
FREE = {"finish", "wait", "wait_5_seconds"}
IMAGE = (".png", ".jpg", ".jpeg", ".webp")


def decide(payload, policy):
    call = payload.get("toolCall") or {}
    name, args = call.get("name", ""), call.get("args") or {}
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            args = {}
    if name in FREE:
        return "allow", None
    if name == "call_mcp_tool":
        server, tool = args.get("ServerName", ""), args.get("ToolName", "")
        if server not in policy["servers"]:
            return "deny", f"Only these MCP servers are available: {', '.join(policy['servers'])}."
        if server == "ehrbrowser" and policy.get("no_screenshots") and tool == "browser_take_screenshot":
            return "deny", "Screenshots are off for this run. Use browser_snapshot to read the page as text."
        if server == "ehrbrowser" and tool in BLOCKED_BROWSER:
            return "deny", f"{tool} is not allowed. Use the browser like a person: navigate, snapshot, click, type, screenshot."
        return "allow", None
    if name in ("read_file", "view_file"):
        path = str(args.get("Path") or args.get("AbsolutePath") or args.get("path") or "")
        if ".." not in path:
            if any(f"/.gemini/antigravity-cli/mcp/{s}/" in path for s in policy["servers"]):
                return "allow", None
            conv = payload.get("conversationId", "")
            if conv and f"/.gemini/antigravity-cli/brain/{conv}/.system_generated/steps/" in path:
                return "allow", None
            if path.startswith(policy["screenshots"]) and path.lower().endswith(IMAGE):
                return "allow", None
        # The browser tool links its page snapshots as files (page-*.yml) with a path that does not open here: point the
        # model to the tool that returns the same page text.
        if os.path.basename(path).startswith("page-") and path.lower().endswith((".yml", ".yaml")):
            return "deny", "Snapshot files cannot be opened here. Call browser_snapshot to get the current page as text."
        return "deny", "Files are not available in this study. Use the browser" + (" and the ahr tools." if "ahr" in policy["servers"] else ".")
    if name == "ask_question" or name.startswith("ask_"):
        return "deny", "No one is available to answer questions. Decide yourself and finish the task."
    return "deny", f"{name} is not available in this study. Use the browser" + (" and the ahr tools." if "ahr" in policy["servers"] else ".")


def main():
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw)
    except ValueError:
        payload = {}
    cwd = payload.get("cwd") or os.getcwd()
    with open(os.path.join(cwd, ".agents", "policy.json")) as f:
        policy = json.load(f)
    decision, reason = decide(payload, policy)
    call = payload.get("toolCall") or {}
    with open(os.path.join(cwd, "hook_log.jsonl"), "a") as f:
        f.write(json.dumps({"at": time.time(), "step": payload.get("stepIdx"), "tool": call.get("name"),
                            "args": call.get("args"), "decision": decision, "reason": reason}) + "\n")
    out = {"decision": decision}
    if reason:
        out["reason"] = reason
    print(json.dumps(out))


if __name__ == "__main__":
    main()
