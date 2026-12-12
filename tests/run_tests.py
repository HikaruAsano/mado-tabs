"""End-to-end tests for Mado Tabs in a real, headless Google Chrome.

    python3 tests/run_tests.py [--keep] [--screenshot PATH]

Starts Chrome with a throwaway profile (your own profile is never touched),
loads the extension over the DevTools pipe, and drives real windows, tabs and
tab groups from inside the extension's service worker. Every host name is
resolved to a small local web server, so nothing goes out to the network.
Only the Python standard library is needed.
"""
from __future__ import annotations

import argparse
import base64
import fcntl
import http.server
import json
import os
import queue
import shutil
import signal
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXTENSION = ROOT / "extension"
CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")


# ------------------------------------------------------------------- server

class Handler(http.server.SimpleHTTPRequestHandler):
    """127.0.0.1 serves the repo (for unit.html); any other host gets a tiny page."""

    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".mjs": "text/javascript", ".js": "text/javascript"}

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):  # noqa: N802
        host = (self.headers.get("Host") or "").split(":")[0]
        if host == "127.0.0.1":
            return super().do_GET()
        body = f"<!doctype html><title>{host}{self.path}</title><p>{host}{self.path}</p>".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def start_server() -> int:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server.server_address[1]


# --------------------------------------------------------------------- CDP

class CDPError(Exception):
    pass


class CDP:
    """Chrome DevTools Protocol over --remote-debugging-pipe (fd 3 in, fd 4 out)."""

    def __init__(self, write_fd: int, read_fd: int):
        self.w = os.fdopen(write_fd, "wb", buffering=0)
        self.r = os.fdopen(read_fd, "rb", buffering=0)
        self.lock = threading.Lock()
        self.next_id = 0
        self.pending: dict[int, queue.Queue] = {}
        self.console: list[str] = []
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        buf = b""
        while True:
            chunk = self.r.read(1 << 16)
            if not chunk:
                return
            buf += chunk
            while b"\0" in buf:
                raw, buf = buf.split(b"\0", 1)
                msg = json.loads(raw)
                if "id" in msg:
                    with self.lock:
                        waiter = self.pending.pop(msg["id"], None)
                    if waiter:
                        waiter.put(msg)
                elif msg.get("method") == "Runtime.consoleAPICalled":
                    args = msg["params"].get("args", [])
                    self.console.append(" ".join(str(a.get("value", a.get("description", ""))) for a in args))
                elif msg.get("method") == "Runtime.exceptionThrown":
                    d = msg["params"]["exceptionDetails"]
                    self.console.append("EXCEPTION " + str(d.get("exception", {}).get("description", d.get("text"))))

    def send(self, method: str, params: dict | None = None, session: str | None = None, timeout: float = 30):
        with self.lock:
            self.next_id += 1
            mid = self.next_id
            waiter: queue.Queue = queue.Queue()
            self.pending[mid] = waiter
        msg = {"id": mid, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        self.w.write(json.dumps(msg).encode() + b"\0")
        try:
            res = waiter.get(timeout=timeout)
        except queue.Empty:
            raise CDPError(f"{method}: no answer in {timeout}s") from None
        if "error" in res:
            raise CDPError(f"{method}: {res['error'].get('message')}")
        return res.get("result", {})

    def evaluate(self, session: str, expression: str, timeout: float = 30):
        res = self.send("Runtime.evaluate", {"expression": expression, "awaitPromise": True,
                                              "returnByValue": True}, session, timeout)
        if "exceptionDetails" in res:
            d = res["exceptionDetails"]
            raise CDPError(d.get("exception", {}).get("description") or d.get("text"))
        return res["result"].get("value")


def high_fd(fd: int) -> int:
    return fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 10)


def launch_chrome(profile: Path, log: Path) -> tuple[int, CDP]:
    to_chrome_r, to_chrome_w = os.pipe()
    from_chrome_r, from_chrome_w = os.pipe()
    child_in, child_out = high_fd(to_chrome_r), high_fd(from_chrome_w)  # never 3 or 4 themselves
    args = [
        CHROME, "--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
        f"--user-data-dir={profile}", "--no-first-run", "--no-default-browser-check",
        "--use-mock-keychain", "--disable-sync", "--disable-background-networking",
        "--disable-component-update", "--host-resolver-rules=MAP * 127.0.0.1",
        "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,MediaRouter",
        "--window-size=1200,800", "about:blank",
    ]
    actions = [
        (os.POSIX_SPAWN_OPEN, 0, "/dev/null", os.O_RDONLY, 0),
        (os.POSIX_SPAWN_OPEN, 1, str(log), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644),
        (os.POSIX_SPAWN_DUP2, 1, 2),
        (os.POSIX_SPAWN_DUP2, child_in, 3),
        (os.POSIX_SPAWN_DUP2, child_out, 4),
    ]
    pid = os.posix_spawn(CHROME, args, os.environ, file_actions=actions)
    for fd in (to_chrome_r, from_chrome_w, child_in, child_out):
        os.close(fd)
    return pid, CDP(to_chrome_w, from_chrome_r)


# --------------------------------------------------------------- test kit

KIT = r"""
globalThis.T = {
  port: %PORT%,
  u(host, path = '') { return `http://${host}:${T.port}/${path}`; },
  sleep(ms) { return new Promise((r) => setTimeout(r, ms)); },
  async until(fn, label, timeout = 6000) {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < timeout) {
      try { last = await fn(); if (last) return last; } catch (e) { last = String(e); }
      await T.sleep(100);
    }
    throw new Error(`timed out waiting for: ${label} (last: ${JSON.stringify(last)})`);
  },
  async win(urls) { return (await chrome.windows.create({ url: urls })).id; },
  short(url) { return String(url || '').replace(/^https?:\/\//, '').replace(/:\d+/, ''); },
  async groups(windowId) {
    const tabs = await chrome.tabs.query({ windowId });
    const groups = await chrome.tabGroups.query({ windowId });
    return groups.map((g) => ({
      id: g.id, title: g.title, color: g.color, collapsed: g.collapsed,
      urls: tabs.filter((t) => t.groupId === g.id).map((t) => T.short(t.pendingUrl || t.url)).sort(),
    })).sort((a, b) => a.title.localeCompare(b.title));
  },
  async tabByUrl(windowId, host, path) {
    const tabs = await chrome.tabs.query({ windowId });
    return tabs.find((t) => T.short(t.pendingUrl || t.url) === `${host}/${path}`);
  },
  async handle(msg) { return MadoTabs.handle(msg); },
};
'ok'
"""


class Suite:
    def __init__(self, cdp: CDP, sw: str):
        self.cdp, self.sw = cdp, sw
        self.passed, self.failed = 0, []

    def js(self, body: str, timeout: float = 30):
        return self.cdp.evaluate(self.sw, f"(async () => {{ {body} }})()", timeout)

    def until(self, expr: str, label: str, timeout_ms: int = 6000):
        return self.js(f"return await T.until(async () => ({expr}), {json.dumps(label)}, {timeout_ms});")

    def check(self, name: str, fn):
        try:
            fn()
            self.passed += 1
            print(f"  ok   {name}")
        except Exception as e:  # noqa: BLE001
            self.failed.append(name)
            print(f"  FAIL {name}\n       {e}")


def eq(actual, expected, what=""):
    if actual != expected:
        raise AssertionError(f"{what} expected {expected!r}, got {actual!r}")


# ---------------------------------------------------------------- scenarios

def run_scenarios(s: Suite):
    w = {}

    # tabs.group and tabGroups.update are separate Chrome calls. A group can
    # exist briefly before its title is set. Wait for both, then verify its tabs.
    def setup():
        w["A"] = s.js("return await T.win([T.u('alpha.test','1'), T.u('alpha.test','2'), T.u('beta.test','1')]);")
        w["B"] = s.js("return await T.win([T.u('alpha.test','1'), T.u('alpha.test','2'), T.u('beta.test','1')]);")
        for name in "AB":
            got = s.until(f"(await T.groups({w[name]}))[0]?.title === 'alpha' && (await T.groups({w[name]}))",
                          f"site group in window {name}")
            eq([(g["title"], g["urls"]) for g in got], [("alpha", ["alpha.test/1", "alpha.test/2"])], name)
    s.check("new windows group by site (2+ tabs) on their own", setup)

    def per_window_domain_mode():
        s.js(f"await T.handle({{type:'setDomainMode', windowId:{w['A']}, on:false}});")
        s.until(f"(await T.groups({w['A']})).length === 0", "A ungrouped")
        eq(len(s.js(f"return await T.groups({w['B']});")), 1, "B keeps its site group")
    s.check("turning site grouping off affects only that window", per_window_domain_mode)

    def rules_stay_in_their_window():
        s.js(f"await T.handle({{type:'setRules', windowId:{w['A']}, rules:[{{name:'Alpha', patterns:'alpha.test', color:'green'}}]}});")
        got = s.until(f"(await T.groups({w['A']})).length === 1 && (await T.groups({w['A']}))", "rule group in A")
        eq([(g["title"], g["color"], g["urls"]) for g in got], [("Alpha", "green", ["alpha.test/1", "alpha.test/2"])])
        b = s.js(f"return await T.groups({w['B']});")
        eq([g["title"] for g in b], ["alpha"], "B is untouched by A's rule")
        eq(s.js(f"return (await MadoTabs.loadWin({w['B']})).rules.length;"), 0, "B has no rules")
    s.check("a rule made in window A is not used in window B", rules_stay_in_their_window)

    def new_tabs_join_their_own_window():
        s.js(f"await chrome.tabs.create({{windowId:{w['B']}, url:T.u('alpha.test','3')}});")
        s.until(f"(await T.groups({w['B']}))[0]?.urls.length === 3", "B alpha group has 3 tabs")
        eq(s.js(f"return (await T.groups({w['A']}))[0].urls.length;"), 2, "A's group did not grab B's tab")
        s.js(f"await chrome.tabs.create({{windowId:{w['A']}, url:T.u('alpha.test','3')}});")
        s.until(f"(await T.groups({w['A']}))[0]?.urls.length === 3", "A Alpha group has 3 tabs")
        eq(s.js(f"return (await T.groups({w['B']}))[0].urls.length;"), 3, "B unchanged")
    s.check("new tabs join the group of their own window only", new_tabs_join_their_own_window)

    def kicked_out_when_no_longer_matching():
        s.js(f"const t = await T.tabByUrl({w['A']}, 'alpha.test', '1'); await chrome.tabs.update(t.id, {{url: T.u('beta.test','2')}});")
        s.until(f"(await T.groups({w['A']}))[0]?.urls.join() === 'alpha.test/2,alpha.test/3'", "beta tab left Alpha")
    s.check("a tab that navigates away leaves the rule group", kicked_out_when_no_longer_matching)

    def respects_manual_pull_out():
        s.js(f"const t = await T.tabByUrl({w['A']}, 'alpha.test', '2'); await chrome.tabs.ungroup(t.id);")
        s.js("await T.sleep(900);")
        eq(s.js(f"return (await T.tabByUrl({w['A']}, 'alpha.test', '2')).groupId;"), -1, "stays out")
        s.js(f"const t = await T.tabByUrl({w['A']}, 'alpha.test', '2'); await chrome.tabs.update(t.id, {{url: T.u('alpha.test','4')}});")
        s.until(f"(await T.groups({w['A']}))[0]?.urls.join() === 'alpha.test/3,alpha.test/4'", "rejoins after navigating")
    s.check("a tab pulled out by hand stays out until it navigates", respects_manual_pull_out)

    def quick_pull_out_right_after_grouping():
        tid = s.js(f"return (await chrome.tabs.create({{windowId:{w['A']}, url:T.u('alpha.test','9')}})).id;")
        s.until(f"(await chrome.tabs.get({tid})).groupId !== -1", "new tab grouped")
        s.js(f"await chrome.tabs.ungroup({tid});")
        s.js("await T.sleep(900);")
        eq(s.js(f"return (await chrome.tabs.get({tid})).groupId;"), -1, "stays out")
        s.js(f"await chrome.tabs.remove({tid});")
    s.check("a tab pulled out right after it was grouped also stays out", quick_pull_out_right_after_grouping)

    def organize_regroups_pulled_out_tabs():
        s.js(f"const t = await T.tabByUrl({w['A']}, 'alpha.test', '4'); await chrome.tabs.ungroup(t.id);")
        s.js("await T.sleep(700);")
        eq(s.js(f"return (await T.tabByUrl({w['A']}, 'alpha.test', '4')).groupId;"), -1)
        s.js(f"await T.handle({{type:'organize', windowId:{w['A']}}});")
        s.until(f"(await T.tabByUrl({w['A']}, 'alpha.test', '4')).groupId !== -1", "organize puts it back")
    s.check("'今すぐ整理' regroups tabs that were pulled out", organize_regroups_pulled_out_tabs)

    def rename_in_chrome_updates_rule():
        gid = s.js(f"return (await T.groups({w['A']}))[0].id;")
        s.js(f"await chrome.tabGroups.update({gid}, {{title:'Code', color:'purple'}});")
        s.until(f"(await MadoTabs.loadWin({w['A']})).rules[0].name === 'Code'", "rule renamed")
        eq(s.js(f"return (await MadoTabs.loadWin({w['A']})).rules[0].color;"), "purple")
        s.js("await T.sleep(500);")
        eq(s.js(f"return (await T.groups({w['A']}))[0].title;"), "Code", "title kept")
    s.check("renaming/recoloring a group in Chrome edits the rule", rename_in_chrome_updates_rule)

    def collapse_shows_count():
        s.js(f"const t = await T.tabByUrl({w['A']}, 'beta.test', '1'); await chrome.tabs.update(t.id, {{active:true}});")
        s.js(f"await T.handle({{type:'collapse', windowId:{w['A']}, collapsed:true}});")
        s.until(f"(await T.groups({w['A']}))[0]?.title === 'Code (2)'", "collapsed title with count")
        eq(s.js(f"return (await T.groups({w['A']}))[0].collapsed;"), True)
        s.js(f"await T.handle({{type:'collapse', windowId:{w['A']}, collapsed:false}});")
        s.until(f"(await T.groups({w['A']}))[0]?.title === 'Code'", "expanded title")
        eq(s.js(f"return (await MadoTabs.loadWin({w['A']})).rules[0].name;"), "Code", "count not absorbed into name")
    s.check("collapsing shows the tab count, expanding removes it", collapse_shows_count)

    def manual_groups_are_left_alone_and_can_become_rules():
        s.js(f"await chrome.tabs.create({{windowId:{w['A']}, url:T.u('gamma.test','1')}});"
             f"await chrome.tabs.create({{windowId:{w['A']}, url:T.u('gamma.test','2')}});")
        s.js("await T.sleep(600);")
        gid = s.js(f"""
            const tabs = await chrome.tabs.query({{windowId:{w['A']}}});
            const ids = tabs.filter((t) => T.short(t.pendingUrl || t.url).startsWith('gamma.test')).map((t) => t.id);
            const gid = await chrome.tabs.group({{tabIds: ids, createProperties: {{windowId:{w['A']}}}}});
            await chrome.tabGroups.update(gid, {{title:'Gamma stuff', color:'orange'}});
            return gid;""")
        s.js("await T.sleep(800);")
        d = s.js(f"return await T.handle({{type:'describe', windowId:{w['A']}}});")
        eq([g["title"] for g in d["manualGroups"]], ["Gamma stuff"], "listed as a manual group")
        eq(s.js(f"return (await chrome.tabGroups.get({gid})).title;"), "Gamma stuff", "not renamed")
        d = s.js(f"return await T.handle({{type:'adoptGroup', windowId:{w['A']}, groupId:{gid}}});")
        eq([(r["name"], r["patterns"], r["color"]) for r in d["rules"]][-1], ("Gamma stuff", "host:gamma.test", "orange"))
        s.js(f"await chrome.tabs.create({{windowId:{w['A']}, url:T.u('gamma.test','3')}});")
        s.until(f"(await chrome.tabs.query({{groupId:{gid}}})).length === 3", "new gamma tab joins the adopted group")
    s.check("hand-made groups are left alone, and 'ルール化' turns one into a rule",
            manual_groups_are_left_alone_and_can_become_rules)

    def moving_a_tab_to_another_window_uses_that_windows_rules():
        s.js(f"const t = await T.tabByUrl({w['A']}, 'alpha.test', '3'); await chrome.tabs.move(t.id, {{windowId:{w['B']}, index:-1}});")
        s.until(f"(await T.groups({w['B']}))[0]?.urls.length === 4", "moved tab joins B's site group")
        eq(s.js(f"return (await T.groups({w['B']}))[0].title;"), "alpha")
        eq(s.js(f"return (await T.groups({w['A']})).find((g) => g.title === 'Code').urls;"), ["alpha.test/4"])
    s.check("a tab moved to another window follows that window's grouping",
            moving_a_tab_to_another_window_uses_that_windows_rules)

    def site_chip_reuses_the_group():
        before = s.js(f"return (await T.groups({w['B']}))[0].id;")
        d = s.js(f"return await T.handle({{type:'addSiteRule', windowId:{w['B']}, siteKey:'alpha.test'}});")
        eq([r["name"] for r in d["rules"]], ["alpha"])
        s.js("await T.sleep(500);")
        after = s.js(f"return await T.groups({w['B']});")
        eq([(g["id"], g["title"], len(g["urls"])) for g in after], [(before, "alpha", 4)], "same group, now a rule")
    s.check("'＋' on a site makes a rule that keeps the existing group", site_chip_reuses_the_group)

    def closing_a_window_forgets_it():
        b = w["B"]
        eq(s.js(f"return Object.keys(await chrome.storage.session.get('w:{b}')).length;"), 1)
        s.js(f"await chrome.windows.remove({b});")
        s.until(f"Object.keys(await chrome.storage.session.get('w:{b}')).length === 0", "B's state removed")
    s.check("closing a window deletes everything about it", closing_a_window_forgets_it)

    def nothing_persistent_or_synced():
        eq(s.js("return await chrome.storage.sync.get(null);"), {}, "sync storage")
        local = s.js("return await chrome.storage.local.get(null);")
        if set(local) - {"prefs"}:
            raise AssertionError(f"unexpected local keys {sorted(local)}")
    s.check("nothing is written to sync storage; local holds settings only", nothing_persistent_or_synced)

    def reset_clears_the_window():
        d = s.js(f"return await T.handle({{type:'reset', windowId:{w['A']}}});")
        eq((d["rules"], d["domainMode"]), ([], False))
        s.until(f"(await T.groups({w['A']})).length === 0", "A has no groups")
    s.check("'リセット' clears the window's rules and groups", reset_clears_the_window)

    def prefs_min_tabs_and_new_window_default():
        s.js("await T.handle({type:'setPrefs', windowId:%d, prefs:{domainMinTabs:3}});" % w["A"])
        wc = s.js("return await T.win([T.u('delta.test','1'), T.u('delta.test','2'), T.u('eps.test','1'), T.u('eps.test','2'), T.u('eps.test','3')]);")
        got = s.until(f"(await T.groups({wc}))[0]?.title === 'eps' && (await T.groups({wc}))", "only eps grouped")
        eq([g["title"] for g in got], ["eps"])
        s.js("await T.handle({type:'setPrefs', windowId:%d, prefs:{domainMinTabs:2, domainModeDefault:false}});" % w["A"])
        wd = s.js("return await T.win([T.u('delta.test','1'), T.u('delta.test','2')]);")
        s.js("await T.sleep(900);")
        eq(s.js(f"return (await T.groups({wd})).length;"), 0, "new window without site grouping")
        s.js(f"await chrome.windows.remove({wc}); await chrome.windows.remove({wd});")
        s.js("await T.handle({type:'setPrefs', windowId:%d, prefs:{domainModeDefault:true}});" % w["A"])
    s.check("settings: tab threshold and the default for new windows", prefs_min_tabs_and_new_window_default)

    def auto_layout_orders_rule_groups():
        we = s.js("return await T.win([T.u('one.test','1'), T.u('free.test','1'), T.u('two.test','1'), T.u('one.test','2'), T.u('two.test','2')]);")
        s.js(f"await T.handle({{type:'setDomainMode', windowId:{we}, on:false}});")
        s.js("await T.handle({type:'setPrefs', windowId:%d, prefs:{autoLayout:true}});" % we)
        s.js(f"await T.handle({{type:'setRules', windowId:{we}, rules:[{{name:'Two', patterns:'two.test'}}, {{name:'One', patterns:'one.test'}}]}});")
        order = s.until(f"""(async () => {{
            const tabs = await chrome.tabs.query({{windowId:{we}}});
            const groups = await chrome.tabGroups.query({{windowId:{we}}});
            const title = (id) => groups.find((g) => g.id === id)?.title ?? '-';
            const seq = tabs.sort((a, b) => a.index - b.index).map((t) => title(t.groupId));
            return seq.join() === 'Two,Two,One,One,-' && seq;
        }})()""", "rule groups at the left in rule order")
        eq(order, ["Two", "Two", "One", "One", "-"])
        s.js("await T.handle({type:'setPrefs', windowId:%d, prefs:{autoLayout:false}});" % we)
        s.js(f"await chrome.windows.remove({we});")
    s.check("setting: rule groups kept at the left in rule order", auto_layout_orders_rule_groups)


    def concurrent_window_move():
        result = s.js("""
            const batch = Array.from({length:10}, (_,i) => T.u('moving.test',String(i)));
            const windowId = await T.win([T.u('first.test'), T.u('second.test'), ...batch]);
            const other = await T.win([T.u('stay.test')]);
            await T.handle({windowId,type:'setDomainMode',on:false});
            await T.sleep(450);
            const t = await T.tabByUrl(windowId, 'moving.test', '0');
            let moved;
            const onGroup = g => {
              if (g.windowId === windowId && !moved) {
                moved = chrome.tabs.move(t.id, {windowId:other, index:-1});
              }
            };
            chrome.tabGroups.onCreated.addListener(onGroup);
            try {
              await T.handle({windowId, type:'setRules', rules:[
                {name:'First', patterns:'first.test'}, {name:'Second', patterns:'second.test'},
                {name:'Moving', patterns:'moving.test'}]});
              await moved;
              await T.sleep(400);
              return [!!moved, (await chrome.tabs.get(t.id)).windowId === other,
                      (await T.groups(windowId)).map(g=>[g.title,g.urls.length]), await T.groups(other)];
            } finally {
              chrome.tabGroups.onCreated.removeListener(onGroup);
              await chrome.windows.remove(windowId);
              await chrome.windows.remove(other);
            }
        """)
        eq(result, [True, True, [["First", 1], ["Moving", 9], ["Second", 1]], []])
    s.check("a real window transfer during grouping invalidates pending batches", concurrent_window_move)

    def drag_retry():
        result = s.js("""
            const windowId = await T.win([T.u('drag.test','1'), T.u('stay.test')]);
            const other = await T.win([T.u('misc.test')]);
            await T.sleep(400);
            await T.handle({windowId,type:'addSiteRule',siteKey:'drag.test'});
            const t = await chrome.tabs.create({windowId,url:T.u('drag.test','2')});
            const original = chrome.tabs.group;
            let attempts = 0;
            chrome.tabs.group = async function(args) {
              if (args.tabIds.includes(t.id) && ++attempts === 1) {
                await chrome.tabs.move(t.id,{windowId:other,index:-1});
                throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
              }
              return original.call(chrome.tabs, args);
            };
            try {
              await T.handle({windowId, type:'organize'});
              await T.sleep(400);
              return [attempts, (await chrome.tabs.get(t.id)).windowId === other,
                      (await T.groups(windowId))[0].urls, await T.groups(other)];
            } finally {
              chrome.tabs.group = original;
              await chrome.windows.remove(windowId);
              await chrome.windows.remove(other);
            }
        """)
        eq(result, [1, True, ["drag.test/1"], []])
    s.check("a drag retry never replays a tab ID into an existing group in the old window", drag_retry)

    def manual_name_match():
        result = s.js("""
            const windowId = await T.win([T.u('other.test'), T.u('alpha.test')]);
            await T.sleep(400);
            const t = await T.tabByUrl(windowId, 'alpha.test', '');
            const gid = await chrome.tabs.group({tabIds:[t.id],createProperties:{windowId}});
            await chrome.tabGroups.update(gid,{title:'alpha',color:'grey'});
            await T.sleep(400);
            const view = await T.handle({windowId,type:'collapse',collapsed:true});
            await T.handle({windowId,type:'reset'});
            const g = await chrome.tabGroups.get(gid);
            await chrome.windows.remove(windowId);
            return [view.manualGroups.length,g.title,g.color,g.collapsed];
        """)
        eq(result, [1, "alpha", "grey", False])
    s.check("same-name manual group survives automatic grouping, collapse and reset", manual_name_match)

    def swap_and_clear():
        result = s.js("""
            const windowId = await T.win([T.u('one.test'),T.u('two.test')]);
            const a={name:'First',id:'a',patterns:'one.test'}, b={name:'Second',id:'b',patterns:'two.test'};
            await T.handle({windowId,type:'setRules',rules:[a,b]});
            await T.handle({windowId,type:'setRules',rules:[{...a,patterns:b.patterns},{...b,patterns:a.patterns}]});
            const swapped = (await T.groups(windowId)).map(g=>[g.title,g.urls]);
            await T.handle({windowId,type:'setRules',rules:[]});
            const after = await T.groups(windowId), st = await MadoTabs.loadWin(windowId);
            await chrome.windows.remove(windowId);
            return [swapped,after,st.detached,st.bindings];
        """)
        eq(result, [[["First", ["two.test/"]], ["Second", ["one.test/"]]], [], {}, {}])
    s.check("swap two rule targets and delete both without orphaned groups", swap_and_clear)


    def reset_during_transfer():
        result = s.js("""
            const windowId = await T.win([T.u('move.test','1'),T.u('move.test','2')]);
            const other = await T.win([T.u('other.test')]);
            await T.sleep(450);
            const t = await T.tabByUrl(windowId,'move.test','1');
            const original = chrome.tabs.ungroup;
            let manual, attempts = 0;
            chrome.tabs.ungroup = async function(ids) {
              if (++attempts === 1) {
                await chrome.tabs.move(t.id,{windowId:other,index:-1});
                manual = await chrome.tabs.group({tabIds:[t.id], createProperties:{windowId:other}});
                await chrome.tabGroups.update(manual,{title:'Mine',color:'grey'});
                throw new Error('Tabs cannot be edited right now');
              }
              return original.call(chrome.tabs,ids);
            };
            try {
              await T.handle({windowId,type:'reset'});
              const after = await chrome.tabs.get(t.id);
              return [attempts,after.windowId === other,after.groupId === manual,await T.groups(windowId)];
            } finally {
              chrome.tabs.ungroup = original;
              await chrome.windows.remove(windowId);
              await chrome.windows.remove(other);
            }
        """)
        eq(result, [2, True, True, []])
    s.check("reset retries leave a tab and its new manual group in the other window intact", reset_during_transfer)

    def site_boundaries():
        result = s.js("""
            const windowId = await T.win([T.u('alpha.test'),T.u('notalpha.test'),T.u('other.test','alpha.test')]);
            await T.handle({windowId,type:'addSiteRule',siteKey:'alpha.test'});
            const groups = await T.groups(windowId);
            await chrome.windows.remove(windowId);
            return groups.map(g=>g.urls);
        """)
        eq(result, [["alpha.test/"]])
    s.check("a generated site rule ignores domain lookalikes and URL paths", site_boundaries)

    def pin_and_organize():
        result = s.js("""
            const windowId = await T.win([T.u('pin.test','1'),T.u('pin.test','2')]);
            await T.sleep(500);
            const t = await T.tabByUrl(windowId,'pin.test','1');
            await chrome.tabs.ungroup(t.id);
            await T.handle({windowId,type:'organize'});
            const immediate = (await chrome.tabs.get(t.id)).groupId;
            await chrome.tabs.update(t.id,{pinned:true});
            await T.sleep(400);
            await chrome.tabs.update(t.id,{pinned:false});
            await T.sleep(400);
            const after = await chrome.tabs.get(t.id);
            await chrome.tabs.update(t.id,{pinned:true});
            await chrome.tabs.update(t.id,{pinned:false});
            await T.sleep(400);
            const quick = await chrome.tabs.get(t.id);
            await chrome.windows.remove(windowId);
            return [t.groupId !== -1, immediate === t.groupId, after.groupId === t.groupId, quick.groupId === t.groupId];
        """)
        eq(result, [True, True, True, True])
    s.check("immediate organize works before debounce and unpin rejoins the group", pin_and_organize)

    def concurrent_prefs():
        result = s.js("""
            const windowId = (await chrome.windows.getLastFocused()).id;
            const before = await MadoTabs.getPrefs();
            try {
              await Promise.all([{domainMinTabs:4},{showCount:false}].map(
                prefs => T.handle({windowId,type:'setPrefs',prefs})));
              const {domainMinTabs,showCount} = await MadoTabs.getPrefs();
              return [domainMinTabs,showCount];
            } finally {
              await T.handle({windowId,type:'setPrefs',prefs:before});
            }
        """)
        eq(result, [4, False])
    s.check("concurrent preferences are merged", concurrent_prefs)

    def split_views():
        result = s.js("""
            const windowId = await T.win([T.u('left.test'),T.u('right.test'),T.u('free.test')]);
            await T.sleep(450);
            const ids = (await chrome.tabs.query({windowId})).slice(0,2).map(t=>t.id);
            const split = await chrome.tabs.createSplit(ids);
            const conflicting = [{name:'L',patterns:'left.test'},{name:'R',patterns:'right.test'}];
            const set = rules => T.handle({windowId,type:'setRules',rules});
            await set(conflicting);
            const before = await T.groups(windowId);
            await set([{name:'Both',patterns:'left.test right.test'}]);
            const together = await T.groups(windowId);
            await set(conflicting);
            const after = await T.groups(windowId);
            const tabs = await chrome.tabs.query({windowId});
            await chrome.windows.remove(windowId);
            return [before,together.map(g=>g.urls),after,tabs.filter(t=>t.splitViewId === split).length];
        """)
        eq(result, [[], [["left.test/", "right.test/"]], [], 2])
    if s.js("return typeof chrome.tabs.createSplit === 'function';"):
        s.check("split views stay intact and require a common destination", split_views)


    def target_group_transfer():
        result = s.js("""
            const windowId = await T.win([T.u('stay.test'),T.u('team.test','1')]);
            const other = await T.win([T.u('other.test')]);
            await T.sleep(400);
            await T.handle({windowId,type:'addSiteRule',siteKey:'team.test'});
            const gid = (await T.groups(windowId))[0].id;
            const t = await chrome.tabs.create({windowId,url:T.u('team.test','2')});
            const original = chrome.tabs.group;
            let moved = false;
            chrome.tabs.group = async function(args) {
              if (args.groupId === gid && !moved) {
                await chrome.tabGroups.move(gid,{windowId:other,index:-1});
                moved = true;
                throw new Error('Tabs cannot be edited right now');
              }
              return original.call(chrome.tabs,args);
            };
            try {
              await T.handle({windowId,type:'organize'});
              await T.sleep(400);
              const view = await T.handle({windowId:other,type:'describe'});
              return [moved, (await chrome.tabs.get(t.id)).windowId === windowId,
                      (await T.groups(windowId)).map(g=>g.urls),
                      (await T.groups(other)).map(g=>g.urls),view.manualGroups.length,view.rules.length];
            } finally {
              chrome.tabs.group = original;
              await chrome.windows.remove(windowId);
              await chrome.windows.remove(other);
            }
        """)
        eq(result, [True, True, [["team.test/2"]], [["team.test/1"]], 1, 0])
    s.check("moving the destination group during retry never imports a tab or rule", target_group_transfer)

    def shared_groups():
        result = s.js("""
            const windowId = await T.win([T.u('stay.test'),T.u('share.test','1'),T.u('share.test','2')]);
            await T.sleep(550);
            const gid = (await T.groups(windowId))[0].id;
            const original = chrome.tabGroups.query;
            // A disposable offline profile cannot join a real shared group.
            chrome.tabGroups.query = async function(args) {
              return (await original.call(chrome.tabGroups,args)).map(g => g.id === gid ? {...g,shared:true} : g);
            };
            try {
              const desc = await T.handle({windowId,type:'collapse',collapsed:true});
              let refused = false;
              try { await T.handle({windowId,type:'adoptGroup',groupId:gid}); } catch { refused = true; }
              await T.handle({windowId,type:'reset'});
              const group = await chrome.tabGroups.get(gid);
              return [desc.manualGroups.length,desc.groupCount,refused,group.collapsed,
                      (await chrome.tabs.query({groupId:gid})).length];
            } finally {
              chrome.tabGroups.query = original;
              await chrome.windows.remove(windowId);
            }
        """)
        eq(result, [0, 0, True, False, 2])
    s.check("simulated shared status revokes ownership and prevents manual adoption", shared_groups)

    def stale_bulk():
        result = s.js("""
            const windowId = await T.win([T.u('book.test')]);
            const before = await T.handle({type:'describe',windowId});
            await T.handle({type:'addSiteRule',windowId,siteKey:'book.test'});
            let rejected = false;
            try {
              await T.handle({type:'setRules',windowId,previous:before.rules,rules:[]});
            } catch { rejected = true; }
            const rules = (await MadoTabs.loadWin(windowId)).rules;
            await chrome.windows.remove(windowId);
            return [rejected,rules.map(r=>r.name)];
        """)
        eq(result, [True, ["book"]])
    s.check("an old popup draft cannot overwrite newer rules", stale_bulk)

    def popup_ui():
        wp = s.js("return await T.win([T.u('ui.test','1'), T.u('ui.test','2'), T.u('zeta.test','1')]);")
        s.js(f"await T.handle({{type:'setDomainMode', windowId:{wp}, on:false}});")
        s.js(f"await chrome.tabs.create({{windowId:{wp}, url: chrome.runtime.getURL('popup/popup.html')}}); await T.sleep(800);")
        page = next(t for t in s.cdp.send("Target.getTargets")["targetInfos"]
                    if t["type"] == "page" and t["url"].endswith("/popup/popup.html"))
        ps = s.cdp.send("Target.attachToTarget", {"targetId": page["targetId"], "flatten": True})["sessionId"]
        ui = lambda js: s.cdp.evaluate(ps, f"(async () => {{ const $ = (q) => document.querySelector(q); const wait = (ms) => new Promise((r) => setTimeout(r, ms)); {js} }})()")
        rules = lambda: s.js(f"return (await MadoTabs.loadWin({wp})).rules.map((r) => [r.name, r.patterns, r.color]);")

        counts = ui("""
            $('#addRule').click();
            const row = $('#rules .rule:last-child');
            for (const [cls, v] of [['.name', 'UI'], ['.patterns', 'ui.test']]) {
              const i = row.querySelector(cls); i.value = v; i.dispatchEvent(new Event('input'));
            }
            await wait(1000);
            return [...document.querySelectorAll('#rules .count')].map((c) => c.textContent);""")
        eq(rules(), [["UI", "ui.test", "blue"]], "typed rule saved")
        eq(counts, ["2タブ"], "count shown")
        eq([g["title"] for g in s.js(f"return await T.groups({wp});")], ["UI"], "group made")

        err = ui("""
            $('#bulkToggle').click();
            const before = $('#bulkText').value;
            $('#bulkText').value = 'oops';
            $('#bulkApply').click();
            return [before, $('#bulkErrors').textContent];""")
        eq(err, ["UI, ui.test, blue", "1行目: 「名前, パターン」の形で書いてください"], "bulk shows text and errors")
        eq(ui("return [$('#sites .chip').disabled, $('#reset').disabled];"), [True, True], "bulk locks rule changes")
        group_before = s.js(f"return (await T.groups({wp}))[0].id;")
        ui(r"""
            $('#bulkText').value = 'UI, ui.test, 赤\nZeta, zeta.test';
            $('#bulkApply').click();
            await wait(800);""")
        eq(rules(), [["UI", "ui.test", "red"], ["Zeta", "zeta.test", "blue"]], "bulk applied")
        got = s.until(f"(await T.groups({wp})).length === 2 && (await T.groups({wp}))", "two rule groups")
        eq([(g["title"], g["color"]) for g in got], [("UI", "red"), ("Zeta", "blue")])
        eq(next(g["id"] for g in got if g["title"] == "UI"), group_before, "UI kept its group through bulk edit")
        ui("document.querySelector('#rules .rule .down').click(); await wait(800);")
        eq([r[0] for r in rules()], ["Zeta", "UI"], "moved down")
        ui("document.querySelector('#rules .rule .del').click(); await wait(800);")
        eq([r[0] for r in rules()], ["UI"], "deleted")
        ui("""
            const row = $('#rules .rule');
            for (const [cls, value] of [['.name','開発, 仕事'], ['.patterns','ui.test/a,b']]) {
              const input = row.querySelector(cls); input.value = value; input.dispatchEvent(new Event('input'));
            }
            $('#bulkToggle').click();
            $('#bulkApply').click();
            await wait(800);""")
        eq(rules(), [["開発, 仕事", "ui.test/a,b", "red"]], "commas survive a popup round trip")
        ui("$('#domainMode').click(); await wait(800);")
        eq(s.js(f"return (await MadoTabs.loadWin({wp})).domainMode;"), True, "domain toggle")
        ui("$('#reset').click(); $('#reset').click(); await wait(900);")
        eq(rules(), [], "reset from the popup")
        s.js(f"await chrome.windows.remove({wp});")
    s.check("popup: add, bulk edit (with errors), reorder, delete, toggle, reset", popup_ui)
    return w


def screenshot_popup(cdp: CDP, s: Suite, window_id: int, out: Path):
    s.js(f"""
        await T.handle({{type:'setDomainMode', windowId:{window_id}, on:true}});
        await T.handle({{type:'setRules', windowId:{window_id}, rules:[
          {{name:'開発', patterns:'github.test stackoverflow.test', color:'blue'}},
          {{name:'資料', patterns:'docs.example.test/spreadsheets', color:'yellow'}}]}});
        for (const u of ['github.test/a', 'github.test/b', 'stackoverflow.test/q', 'news.test/1', 'news.test/2', 'shop.test/1'])
          await chrome.tabs.create({{windowId:{window_id}, url: T.u(...u.split('/'))}});
        await T.sleep(1200);
        await chrome.tabs.create({{windowId:{window_id}, url: chrome.runtime.getURL('popup/popup.html')}});
        await T.sleep(800);""")
    targets = cdp.send("Target.getTargets")["targetInfos"]
    page = next(t for t in targets if t["type"] == "page" and t["url"].endswith("/popup/popup.html"))
    session = cdp.send("Target.attachToTarget", {"targetId": page["targetId"], "flatten": True})["sessionId"]
    cdp.send("Emulation.setDeviceMetricsOverride", {"width": 380, "height": 900, "deviceScaleFactor": 2,
                                                    "mobile": False}, session)
    cdp.send("Runtime.evaluate", {"expression": "document.querySelector('#settings').open = true"}, session)
    time.sleep(0.5)
    height = cdp.evaluate(session, "document.documentElement.scrollHeight")
    cdp.send("Emulation.setDeviceMetricsOverride", {"width": 380, "height": int(height), "deviceScaleFactor": 2,
                                                    "mobile": False}, session)
    time.sleep(0.3)
    data = cdp.send("Page.captureScreenshot", {"format": "png"}, session)["data"]
    out.write_bytes(base64.b64decode(data))
    errors = cdp.evaluate(session, "document.querySelector('#status').textContent")
    return errors


# --------------------------------------------------------------------- main

def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true", help="keep the temporary Chrome profile")
    ap.add_argument("--screenshot", type=Path, help="save a screenshot of the popup here")
    opts = ap.parse_args()

    port = start_server()
    tmp = Path(tempfile.mkdtemp(prefix="mado-tabs-test-"))
    pid, cdp = launch_chrome(tmp / "profile", tmp / "chrome.log")
    ok = False
    try:
        version = cdp.send("Browser.getVersion")["product"]
        print(f"{version}, test server on port {port}")

        # 1. unit tests, in a normal page (needs the real URL API)
        target = cdp.send("Target.createTarget", {"url": f"http://127.0.0.1:{port}/tests/unit.html"})["targetId"]
        page = cdp.send("Target.attachToTarget", {"targetId": target, "flatten": True})["sessionId"]
        deadline = time.time() + 15
        unit = None
        while time.time() < deadline and not unit:
            time.sleep(0.2)
            unit = cdp.evaluate(page, "window.__unitResult || null")
        unit = unit or {"passed": 0, "failed": 1, "failures": ["unit tests did not finish"]}
        print(f"unit: {unit['passed']} passed, {unit['failed']} failed")
        for f in unit["failures"]:
            print(f"  FAIL {f}")
        cdp.send("Target.closeTarget", {"targetId": target})

        # 2. the extension, end to end
        ext_id = cdp.send("Extensions.loadUnpacked", {"path": str(EXTENSION)})["id"]
        sw = None
        deadline = time.time() + 15
        while time.time() < deadline and not sw:
            sw = next((t for t in cdp.send("Target.getTargets")["targetInfos"]
                       if t["type"] == "service_worker" and t["url"].startswith(f"chrome-extension://{ext_id}/")), None)
            time.sleep(0.2)
        if not sw:
            raise CDPError("extension service worker did not start")
        session = cdp.send("Target.attachToTarget", {"targetId": sw["targetId"], "flatten": True})["sessionId"]
        cdp.send("Runtime.enable", {}, session)
        cdp.evaluate(session, KIT.replace("%PORT%", str(port)))
        print("e2e:")
        suite = Suite(cdp, session)
        windows = run_scenarios(suite)
        print(f"e2e: {suite.passed} passed, {len(suite.failed)} failed")

        if opts.screenshot:
            status = screenshot_popup(cdp, suite, windows["A"], opts.screenshot)
            print(f"popup screenshot: {opts.screenshot} (status line: {status!r})")

        problems = [c for c in cdp.console if "[Mado Tabs]" in c or c.startswith("EXCEPTION")]
        if problems:
            print("service worker warnings:")
            for c in problems:
                print("  ", c)
        ok = unit["failed"] == 0 and not suite.failed
    finally:
        try:
            cdp.send("Browser.close", timeout=5)
        except Exception:  # noqa: BLE001
            os.kill(pid, signal.SIGTERM)
        os.waitpid(pid, 0)
        if opts.keep:
            print(f"profile kept at {tmp}")
        else:
            shutil.rmtree(tmp, ignore_errors=True)
    print("ALL PASSED" if ok else "FAILURES")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
