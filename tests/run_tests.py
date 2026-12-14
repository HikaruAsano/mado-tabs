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
from contextlib import contextmanager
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
  async view(windowId) { return T.handle({windowId,type:'describe'}); },
  async native(windowId) {
    return (await chrome.tabs.query({windowId})).map(t=>[t.id,t.groupId,t.index]);
  },
  async group(tabId) {
    const {groupId} = await chrome.tabs.get(tabId);
    return groupId === -1 ? null : chrome.tabGroups.get(groupId);
  },
  async waitGroup(tabId, title) {
    return T.until(async () => {
      const group = await T.group(tabId);
      return title === null ? group === null : group?.title === title && group;
    }, 'Chrome tab ' + tabId + ' in ' + title);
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

    def setup():
        w["A"] = s.js("return await T.win([T.u('alpha.test','a1'),T.u('alpha.test','a2'),T.u('beta.test','a')]);")
        w["B"] = s.js("return await T.win([T.u('alpha.test','b1'),T.u('alpha.test','b2'),T.u('other.test','b')]);")
        s.js(f"T.a={w['A']}; T.b={w['B']};")
        s.until("![...(await chrome.tabs.query({windowId:T.a})), ...(await chrome.tabs.query({windowId:T.b}))].some(t=>t.pendingUrl)", "pages loaded")
        eq(s.js("return chrome.runtime.getManifest().permissions;"), ["tabs", "tabGroups", "storage"])
        eq(s.js("""
          await chrome.storage.local.set({prefs:{domainModeDefault:true,domainMinTabs:1,domainGranularity:'host'}});
          await T.sleep(300);
          const result = [];
          for (const windowId of [T.a,T.b]) {
            const v = await T.handle({type:'organize',windowId});
            result.push([v.groups.length,v.ungrouped.length,(await chrome.tabGroups.query({windowId})).length]);
          }
          return result;
        """), [[0,3,0],[0,3,0]])
    s.check("even with legacy site settings, repeated sites stay ungrouped without rules", setup)

    def shared_rules():
        result = s.js("""
          await T.handle({type:'setRules',windowId:T.a,rules:[
            {name:'Work',patterns:'site:alpha.test',color:'purple'},
            {name:'Only A',patterns:'site:beta.test',color:'red'}]});
          const format = v => [v.groups.map(g=>[g.name,g.tabs.length]),v.rules.map(r=>r.count)];
          const c = await T.win([T.u('alpha.test','c')]);
          try {
            return [format(await T.view(T.a)),format(await T.view(T.b)),format(await T.view(c))];
          } finally { await chrome.windows.remove(c); }
        """)
        eq(result, [[[["Work", 2], ["Only A", 1]], [2,1]], [[["Work", 2]], [2,0]], [[["Work", 1]], [1,0]]])
    s.check("global rules apply to current and future windows with counts and empty groups isolated", shared_rules)

    def native_navigation():
        result = s.js("""
          const windowId = await T.win([T.u('alpha.test','start')]);
          try {
            const [first] = await chrome.tabs.query({windowId});
            const work = await T.waitGroup(first.id, 'Work');
            const tab = await chrome.tabs.create({windowId, url:T.u('alpha.test','new'), active:false});
            const joined = await T.waitGroup(tab.id, 'Work');
            await chrome.tabs.update(tab.id, {url:T.u('beta.test','docs')});
            const other = await T.waitGroup(tab.id, 'Only A');
            await chrome.tabs.update(tab.id, {url:T.u('news.test','outside')});
            await T.waitGroup(tab.id, null);
            const remaining = await chrome.tabGroups.query({windowId});
            await chrome.tabs.update(tab.id, {url:T.u('alpha.test','back')});
            const back = await T.waitGroup(tab.id, 'Work');
            await chrome.tabs.update(tab.id, {pinned:true});
            await T.waitGroup(tab.id, null);
            await chrome.tabs.update(tab.id, {pinned:false});
            const unpinned = await T.waitGroup(tab.id, 'Work');
            return [work.color, joined.id === work.id, other.color, other.id !== work.id,
                    remaining.map(g=>g.title), back.id === work.id, unpinned.id === work.id];
          } finally { await chrome.windows.remove(windowId); }
        """)
        eq(result, ["purple", True, "red", True, ["Work"], True, True])
    s.check("without opening a popup, new and navigating tabs join, switch and leave Chrome groups", native_navigation)

    def toolbar_popups():
        for key, expected in [("B", ["alpha.test/b1", "alpha.test/b2"]),
                              ("A", ["alpha.test/a1", "alpha.test/a2", "beta.test/a"])]:
            s.js(f"""
                await chrome.windows.update({w[key]}, {{focused:true}});
                await T.until(async () => (await chrome.windows.get({w[key]})).focused, 'focused window');
                await chrome.action.openPopup({{windowId:{w[key]}}});
            """)
            target = next(t for t in s.cdp.send("Target.getTargets")["targetInfos"]
                          if t["url"].endswith("/popup/popup.html"))
            popup = s.cdp.send("Target.attachToTarget", {"targetId": target["targetId"], "flatten": True})["sessionId"]
            try:
                titles = s.cdp.evaluate(popup, """(async () => {
                    for (let i = 0; i < 60 && !document.querySelector('#groups .tab-title'); i++)
                        await new Promise(resolve => setTimeout(resolve, 50));
                    return [...document.querySelectorAll('#groups .tab-title')].map(e=>e.textContent);
                })()""")
                eq(titles, expected, f"toolbar popup in {key}")
            finally:
                s.cdp.evaluate(popup, "setTimeout(() => window.close(), 10); true")
                s.until("(await chrome.runtime.getContexts({contextTypes:['POPUP']})).length === 0", "popup closed")
    s.check("actual toolbar popups show the tabs of their own window only", toolbar_popups)

    def collapse_and_reset():
        result = s.js("""
          const a = await T.handle({type:'collapse',windowId:T.a});
          const b = await T.view(T.b);
          await T.handle({type:'toggleGroup',windowId:T.b,key:b.groups[0].key});
          const reset = await T.handle({type:'reset',windowId:T.a});
          return [a.groups[0].collapsed,b.groups[0].collapsed,reset.groups[0].collapsed,
                  (await T.view(T.b)).groups[0].collapsed,reset.rules.length];
        """)
        eq(result,[True,False,False,True,2])
    s.check("collapse and reset never modify the other window or common rules", collapse_and_reset)

    def local_exclusion():
        result = s.js("""
          const t = await T.tabByUrl(T.a,'alpha.test','a1');
          const detach = () => T.handle({type:'detach',windowId:T.a,tabId:t.id,detached:true});
          await T.waitGroup(t.id, 'Work');
          const d = await detach();
          await T.waitGroup(t.id, null);
          const b = await T.view(T.b);
          const back = await T.handle({type:'organize',windowId:T.a});
          await T.waitGroup(t.id, 'Work');
          await detach();
          await T.waitGroup(t.id, null);
          await chrome.tabs.update(t.id,{url:T.u('alpha.test','new')});
          await T.waitGroup(t.id, 'Work');
          await T.until(async()=> (await T.view(T.a)).rules[0].count === 2, 'rejoin');
          return [d.ungrouped.some(x=>x.id===t.id && x.detached), d.rules[0].count,b.rules[0].count,back.rules[0].count];
        """)
        eq(result,[True,1,2,2])
    s.check("detach, re-organize and navigation are local", local_exclusion)

    def move_and_activate():
        result = s.js("""
          const t = await T.tabByUrl(T.a,'alpha.test','a2');
          const b1 = await T.tabByUrl(T.b,'alpha.test','b1');
          const dest = await T.waitGroup(b1.id, 'Work');
          await chrome.tabs.move(t.id,{windowId:T.b,index:-1});
          let failures = 0;
          for (const type of ['activate','detach']) {
            try { await T.handle({windowId:T.a,type,tabId:t.id,detached:true}); }
            catch { failures++; }
          }
          await T.handle({windowId:T.b,type:'activate',tabId:t.id});
          const a = await T.view(T.a), b = await T.view(T.b);
          const group = await T.waitGroup(t.id, 'Work');
          return [failures,(await chrome.tabs.get(t.id)).windowId === T.b,(await chrome.tabs.get(t.id)).active,
                  a.rules[0].count,b.rules[0].count,group.windowId === T.b && group.id === dest.id];
        """)
        eq(result, [2,True,True,1,3,True])
    s.check("a moved tab joins B's existing group and clicks from a stale A view are rejected", move_and_activate)

    def move_multiple():
        result = s.js("""
          const a = await T.win(['a1','a2','a3'].map(p=>T.u('alpha.test',p)));
          const b = await T.win([T.u('alpha.test','b1'),'about:blank']);
          try {
            const [[first], [second], [third]] = await T.native(a);
            const [[existing]] = await T.native(b);
            const src = await T.waitGroup(first, 'Work');
            const dest = await T.waitGroup(existing, 'Work');
            await chrome.tabs.move([second,third],{windowId:b,index:-1});
            await T.until(async () => (await chrome.tabs.query({windowId:b,groupId:dest.id})).length===3,
                          'both selected tabs in the original destination group');
            return [(await T.group(first)).id===src.id, (await T.group(second)).id===dest.id,
                    (await T.group(third)).id===dest.id, (await chrome.tabGroups.query({windowId:b})).length];
          } finally { await chrome.windows.remove(a); await chrome.windows.remove(b); }
        """)
        eq(result, [True, True, True, 1])
    s.check("multiple moved tabs join the existing rule group and leave the source intact", move_multiple)

    def move_to_relocated_group():
        result = s.js("""
          const urls = ['one','two'].map(p=>T.u('alpha.test',p));
          const a = await T.win(urls), b = await T.win(['about:blank']), c = await T.win(urls);
          try {
            const [[first], [second]] = await T.native(a);
            const [[existing]] = await T.native(c);
            await T.waitGroup(first, 'Work');
            const dest = await T.waitGroup(existing, 'Work');
            // Moving the only group closes C. B must still recognize that group
            // when a single tab arrives from A.
            await chrome.tabGroups.move(dest.id,{windowId:b,index:-1});
            await T.until(async () => !(await chrome.windows.getAll()).some(w=>w.id===c), 'C closed');
            await chrome.tabs.move(second,{windowId:b,index:-1});
            await T.until(async () => (await T.group(second))?.id===dest.id, 'tab in relocated rule group');
            await T.waitGroup(first, 'Work');
            return [(await chrome.tabs.query({windowId:b,groupId:dest.id})).length,
                    (await chrome.tabGroups.query({windowId:b})).length];
          } finally {
            await chrome.windows.remove(a);
            await chrome.windows.remove(b);
            await chrome.windows.remove(c).catch(()=>{});
          }
        """)
        eq(result, [3, 1])
    s.check("a single tab joins a relocated rule group after its original window closed", move_to_relocated_group)

    def move_with_group():
        result = s.js("""
          const a = await T.win([T.u('alpha.test','a1'),T.u('alpha.test','a2'),'about:blank']);
          const b = await T.win([T.u('alpha.test','b1'),'about:blank']);
          try {
            const [[first], [second]] = await T.native(a);
            const [[existing]] = await T.native(b);
            const src = await T.waitGroup(first, 'Work');
            const dest = await T.waitGroup(existing, 'Work');
            await chrome.tabGroups.move(src.id,{windowId:b,index:0});
            await T.until(async () => (await chrome.tabs.query({windowId:b,groupId:dest.id})).length===3,
                          'tabs that kept their group ID to join the existing group');
            return [(await T.group(first)).id===dest.id, (await T.group(second)).id===dest.id,
                    (await chrome.tabGroups.query({windowId:b})).length];
          } finally { await chrome.windows.remove(a); await chrome.windows.remove(b); }
        """)
        eq(result, [True, True, 1])
    s.check("tabs arriving with a managed group ID merge into the destination rule group", move_with_group)

    def recover_paperpile():
        result = s.js("""
          const previous = (await T.view(T.a)).rules;
          const rule = {name:'paperpile', patterns:'site:paperpile.test', color:'yellow'};
          const set = rules => T.handle({type:'setRules',windowId:T.a,rules});
          await set([...previous,rule]);
          const a = await T.win([T.u('paperpile.test','1'),'about:blank']);
          const b = await T.win(['2','3','4'].map(p=>T.u('paperpile.test',p)));
          try {
            const [[incoming]] = await T.native(a);
            const [[existing]] = await T.native(b);
            await T.waitGroup(incoming, rule.name);
            const dest = await T.waitGroup(existing, rule.name);
            // Reloading the extension drops the native ID but leaves the group open.
            await chrome.storage.session.remove('native:'+dest.id);
            await chrome.tabs.move(incoming, {windowId:b,index:0});
            await T.until(async () => (await T.group(incoming))?.id===dest.id, 'move into restored paperpile');
            const tabs = await T.native(b);
            return [tabs.length,tabs.every(t=>t[1]===dest.id),(await chrome.tabGroups.query({windowId:b})).length];
          } finally { await chrome.windows.remove(a); await chrome.windows.remove(b); await set(previous); }
        """)
        eq(result, [4, True, 1])
    s.check("a single tab joins a yellow paperpile group after its session record is lost", recover_paperpile)

    def merge_existing_duplicates():
        result = s.js("""
          const windowId = await T.win(['1','2','3','4'].map(p=>T.u('alpha.test',p)));
          try {
            const [[one],[two]] = await T.native(windowId);
            const original = await T.waitGroup(two,'Work');
            await chrome.storage.session.remove('native:'+original.id);
            const other = await chrome.tabs.group({tabIds:[one],createProperties:{windowId}});
            await chrome.tabGroups.update(other,{title:original.title,color:original.color});
            await T.until(async () => (await T.group(one))?.id===original.id, 'repair 1 + 3 rule groups');
            return [(await chrome.tabs.query({windowId,groupId:original.id})).length,
                    (await chrome.tabGroups.query({windowId})).length];
          } finally { await chrome.windows.remove(windowId); }
        """)
        eq(result, [4, 1])
    s.check("two untracked rule groups merge automatically, retaining the larger group", merge_existing_duplicates)

    def preserve_native_group():
        result = s.js("""
          const ids = (await chrome.tabs.query({windowId:T.b})).slice(0,2).map(t=>t.id);
          const gid = await chrome.tabs.group({tabIds:ids,createProperties:{windowId:T.b}});
          await chrome.tabGroups.update(gid, {title:'All',color:'pink'});
          // Chrome can shift indices as it brings tabs on either side together.
          const manual = async () => (await T.native(T.b)).filter(t=>t[1]===gid).map(t=>t[0]);
          const before = await manual();
          await T.handle({type:'setPrefs',windowId:T.b,prefs:{autoLayout:true}});
          for (const type of ['organize','collapse','reset']) await T.handle({windowId:T.b,type});
          await T.handle({type:'setRules',windowId:T.a,rules:[{name:'All',patterns:'*'}]});
          const v = await T.view(T.b);
          const managed = await T.until(async () => (await chrome.tabGroups.query({windowId:T.b}))
            .find(g=>g.title==='All' && g.id!==gid), 'separate automatic group');
          const original = await chrome.tabGroups.get(gid);
          const count = (await chrome.tabs.query({windowId:T.b,groupId:managed.id})).length;
          return [v.groups.length,v.groups[0].tabs.length,count,original.title,original.color,
                  JSON.stringify(before) === JSON.stringify(await manual())];
        """)
        eq(result,[1,4,2,"All","pink",True])
    s.check("a same-name manual Chrome group retains its color, member order and tabs", preserve_native_group)

    def concurrent_changes():
        result = s.js("""
          const previous=(await T.view(T.a)).rules;
          const saves=await Promise.allSettled([T.a,T.b].map(windowId=>
            T.handle({type:'setRules',windowId,previous,rules:[{name:String(windowId),patterns:'alpha.test'}]})));
          await Promise.all([{autoLayout:false},{showCount:false}].map(prefs=>T.handle({type:'setPrefs',windowId:T.a,prefs})));
          const view = await T.view(T.b);
          await T.handle({type:'setPrefs',windowId:T.b,prefs:{showCount:true,autoLayout:false}});
          return [saves.map(r=>r.status),view.prefs.autoLayout,view.prefs.showCount,view.rules[0].name===String(T.a)];
        """)
        eq(result,[["fulfilled","rejected"],False,False,True])
    s.check("concurrent prefs merge and stale rule edits cannot overwrite the winner", concurrent_changes)

    def site_rules():
        result = s.js("""
          await T.handle({type:'setRules',windowId:T.a,rules:[]});
          await Promise.all([[T.a,'beta.test'], [T.b,'other.test']].map(([windowId,siteKey])=>
            T.handle({type:'addSiteRule',windowId,siteKey})));
          const v = await T.view(T.a);
          return [v.rules.map(r=>r.patterns), v.groups.map(g=>g.name), (await T.view(T.b)).rules.map(r=>r.count)];
        """)
        eq(result,[["site:beta.test","site:other.test"],["beta"],[0,1]])
    s.check("adding a site in each window contributes to one shared list", site_rules)

    def storage():
        result = s.js("""
          const local = await chrome.storage.local.get(null);
          const st = (await chrome.storage.session.get('w:'+T.b))['w:'+T.b];
          return [Object.keys(local).sort(), Object.keys(local.rules[0]).sort(),Object.keys(st).sort(),
                  await chrome.storage.sync.get(null)];
        """)
        eq(result,[["prefs","rules"],["color","id","name","patterns"],["collapsed","detached"],{}])
    s.check("persistent storage contains rules and settings only, session holds window state, no sync", storage)

    def closing():
        s.js("""
          const groups = await chrome.tabGroups.query({windowId:T.b});
          T.bKeys = ['w:'+T.b, ...groups.map(g=>'native:'+g.id)];
          await chrome.windows.remove(T.b);
        """)
        s.until("Object.keys(await chrome.storage.session.get(T.bKeys)).length === 0","B state removed")
        eq(s.js("return (await T.view(T.a)).rules.length;"),2)
    s.check("closing a window drops its state but preserves the shared rules", closing)

    def native_rule_edits():
        result = s.js("""
          const windowId = await T.win([T.u('edit.test', 'page'), T.u('docs.test', 'page')]);
          const [a, b] = await chrome.tabs.query({windowId});
          const set = rules => T.handle({type:'setRules',windowId:T.a,rules});
          try {
            const one = {id:'one',name:'A',patterns:'site:edit.test',color:'blue'};
            const two = {id:'two',name:'B',patterns:'site:docs.test',color:'yellow'};
            await set([one, two]);
            const first = await T.waitGroup(a.id, 'A');
            await T.waitGroup(b.id, 'B');
            await set([{...one,name:'Renamed',color:'green'}, two]);
            const renamed = await T.waitGroup(a.id, 'Renamed');
            await set([{...one,patterns:two.patterns}, {...two,patterns:one.patterns}]);
            await T.waitGroup(a.id, 'B');
            await T.waitGroup(b.id, 'A');
            const count = (await chrome.tabGroups.query({windowId})).length;
            await set([]);
            await T.waitGroup(a.id, null);
            await T.waitGroup(b.id, null);
            return [renamed.id === first.id, renamed.color, count,
                    (await chrome.tabGroups.query({windowId})).length];
          } finally { await chrome.windows.remove(windowId); }
        """)
        eq(result, [True, "green", 2, 0])
    s.check("shared rule edits rename, recolor, swap and remove Chrome groups in another window", native_rule_edits)

    def live_navigation():
        window_id, tab_id = s.js("""
          const windowId = await T.win([T.u('nav.test','work/start')]);
          const [tab] = await chrome.tabs.query({windowId});
          await T.handle({type:'setRules',windowId,rules:[
            {name:'Inbox',patterns:'#inbox'}, {name:'Work',patterns:'/work/'}]});
          await chrome.tabs.create({windowId,url:chrome.runtime.getURL('popup/popup.html')});
          await T.until(async () => (await chrome.tabs.query({windowId})).every(t => t.status === 'complete'),
                        'page and popup loaded');
          return [windowId, tab.id];
        """)
        try:
            def attach(part):
                target = next(t for t in s.cdp.send("Target.getTargets")["targetInfos"]
                              if t["type"] == "page" and part in t["url"])
                return s.cdp.send("Target.attachToTarget", {"targetId": target["targetId"], "flatten": True})["sessionId"]

            page, popup = attach("nav.test:"), attach("/popup/popup.html")

            def expect_group(name, counts, *, changing=False):
                # Read only the open popup. Asking the worker for a new view would mask stale UI.
                for i in range(60):
                    if changing:
                        s.cdp.evaluate(page, f"history.replaceState(null, '', '/work/{i}')")
                    time.sleep(0.03)
                    actual = s.cdp.evaluate(popup, f"""(() => {{
                      const row = document.querySelector('[data-tab-id="{tab_id}"]');
                      const group = row?.closest('.group')?.querySelector('.group-name')?.textContent;
                      return [row?.closest('#loose') ? '未分類' : group,
                              [...document.querySelectorAll('#rules .count')].map(c => c.textContent)];
                    }})()""")
                    native = s.js(f"return (await T.group({tab_id}))?.title ?? '未分類';")
                    if actual == [name, counts] and native == name:
                        return
                eq(actual, [name, counts], "live popup membership and counts")
                eq(native, name, "live Chrome tab group")

            expect_group("Work", ["0タブ", "1タブ"])
            s.cdp.evaluate(page, "location.assign('/outside')")
            expect_group("未分類", ["0タブ", "0タブ"])
            expect_group("Work", ["0タブ", "1タブ"], changing=True)
            s.cdp.evaluate(page, "history.pushState(null, '', '#inbox')")
            expect_group("Inbox", ["1タブ", "0タブ"])
            s.cdp.evaluate(page, "history.back()")
            expect_group("Work", ["0タブ", "1タブ"])
            s.cdp.evaluate(page, "history.forward()")
            expect_group("Inbox", ["1タブ", "0タブ"])
        finally:
            s.js(f"await chrome.windows.remove({window_id});")
    s.check("open popup follows links, continuous URL changes and history navigation", live_navigation)

    def popup_ui():
        s.js("await T.handle({type:'setRules',windowId:T.a,rules:[]});")
        wp = s.js("return await T.win([T.u('ui.test','1'), T.u('ui.test','2'), T.u('zeta.test','1')]);")
        s.js(f"await chrome.tabs.create({{windowId:{wp}, url: chrome.runtime.getURL('popup/popup.html')}}); await T.sleep(800);")
        page = next(t for t in s.cdp.send("Target.getTargets")["targetInfos"]
                    if t["type"] == "page" and t["url"].endswith("/popup/popup.html"))
        ps = s.cdp.send("Target.attachToTarget", {"targetId": page["targetId"], "flatten": True})["sessionId"]
        ui = lambda js: s.cdp.evaluate(ps, f"(async () => {{ const $ = (q) => document.querySelector(q); const wait = (ms) => new Promise((r) => setTimeout(r, ms)); {js} }})()")
        rules = lambda: s.js(f"return (await T.view({wp})).rules.map((r) => [r.name, r.patterns, r.color]);")

        counts = ui("""
            $('#showRules').click(); $('#addRule').click();
            const row = $('#rules .rule:last-child');
            for (const [cls, v] of [['.name', 'UI'], ['.patterns', 'ui.test']]) {
              const i = row.querySelector(cls); i.value = v; i.dispatchEvent(new Event('input'));
            }
            await wait(1000);
            return [...document.querySelectorAll('#rules .count')].map((c) => c.textContent);""")
        eq(rules(), [["UI", "ui.test", "blue"]], "typed rule saved")
        eq(counts, ["2タブ"], "count shown")
        eq([g["name"] for g in s.js(f"return (await T.view({wp})).groups;")], ["UI"], "group made")

        err = ui("""
            $('#bulkToggle').click();
            const before = $('#bulkText').value;
            $('#bulkText').value = 'oops';
            $('#bulkApply').click();
            return [before, $('#bulkErrors').textContent];""")
        eq(err, ["UI, ui.test, blue", "1行目: 「名前, パターン」の形で書いてください"], "bulk shows text and errors")
        eq(ui("return [$('#sites .chip').disabled, $('#showGroups').disabled];"), [True, True], "bulk locks rule changes")
        group_before = s.js(f"return ((await T.view({wp})).groups)[0].key;")
        ui(r"""
            $('#bulkText').value = 'UI, ui.test, 赤\nZeta, zeta.test';
            $('#bulkApply').click();
            await wait(800);""")
        eq(rules(), [["UI", "ui.test", "red"], ["Zeta", "zeta.test", "blue"]], "bulk applied")
        got = s.until(f"((await T.view({wp})).groups).length === 2 && ((await T.view({wp})).groups)", "two rule groups")
        eq([(g["name"], g["color"]) for g in got], [("UI", "red"), ("Zeta", "blue")])
        eq(next(g["key"] for g in got if g["name"] == "UI"), group_before, "UI kept its group through bulk edit")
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
        eq(ui("return document.querySelectorAll('#domainMode,#prefDomainDefault,#prefHost,#prefMinTabs').length"), 0)
        eq(ui("return $('#groups').children.length"), 0, "no fallback group for two ui.test tabs")
        s.until(f"(await T.native({wp})).every(t=>t[1]===-1)", "editing a rule leaves unmatched tabs loose")
        ui("$('#sites .chip').click(); await wait(500); $('#showGroups').click(); await wait(200);")
        eq(ui("return $('#groups .group-name').textContent"), "ui", "explicitly added site rule")
        before_reset = rules()
        eq(before_reset[1][1], "site:ui.test")
        ui("$('#groups .group-header').click(); await wait(350);")
        eq(ui("return $('#groups .group-header').getAttribute('aria-expanded')"), "false", "collapse")
        ui("$('#reset').click(); await wait(350);")
        eq(rules(), before_reset, "reset leaves rules intact")
        eq(ui("return $('#groups .group-header').getAttribute('aria-expanded')"), "true", "reset expands")
        s.js("await T.handle({type:'setRules',windowId:T.a,rules:[{name:'Live',patterns:'ui.test'}]});")
        eq(ui("await wait(500); return $('#groups .group-name').textContent;"), "Live", "other popup refresh")
        ui("""
            $('#showRules').click(); $('#bulkToggle').click();
            $('#bulkText').value = 'Draft, ui.test';""")
        s.js("await T.handle({type:'setRules',windowId:T.a,rules:[{name:'New',patterns:'ui.test'}]});")
        conflict = ui("""
            await wait(350); $('#bulkApply').click(); await wait(400);
            return [$('#bulkText').value, $('#status').textContent.includes('別の画面')];""")
        eq(conflict, ["Draft, ui.test", True], "stale bulk edits keep the draft and report the conflict")
        eq(rules()[0][0], "New", "stale bulk edit cannot overwrite a newer rule")
        ui("$('#bulkCancel').click(); await wait(350); $('#showGroups').click(); await wait(150);")
        eq(ui("return $('#groups .group-name').textContent;"), "New", "cancel picks up the external edit")
        ui("$('#groups .tab-link').click(); await wait(400);")
        eq(s.js(f"return (await T.tabByUrl({wp},'ui.test','1')).active;"), True, "select tab")
        s.until(f"(await chrome.tabGroups.query({{windowId:{wp}}})).some(g=>g.title==='New')", "edited Chrome group")
        ui("$('#prefNative').click();")
        s.until(f"(await T.native({wp})).every(t=>t[1]===-1)", "popup-only setting ungroups managed tabs")
        eq(ui("return $('#groups .group-name').textContent;"), "New", "popup grouping remains enabled")
        ui("$('#prefNative').click();")
        s.until(f"(await chrome.tabGroups.query({{windowId:{wp}}})).some(g=>g.title==='New')", "Chrome groups restored")
        s.js(f"await chrome.windows.remove({wp});")
    s.check("popup: add, bulk edit (with errors), reorder, delete, add a suggested rule, reset", popup_ui)
    return w


def screenshot_popup(cdp: CDP, s: Suite, window_id: int, out: Path):
    s.js(f"""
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


@contextmanager
def running_chrome(profile: Path, log: Path):
    pid, cdp = launch_chrome(profile, log)
    try:
        yield cdp
    finally:
        try:
            cdp.send("Browser.close", timeout=5)
        except Exception:  # noqa: BLE001
            os.kill(pid, signal.SIGTERM)
        os.waitpid(pid, 0)


def attach_worker(cdp: CDP, port: int) -> str:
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
    return session


# --------------------------------------------------------------------- main

def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true", help="keep the temporary Chrome profile")
    ap.add_argument("--screenshot", type=Path, help="save a screenshot of the popup here")
    opts = ap.parse_args()

    port = start_server()
    tmp = Path(tempfile.mkdtemp(prefix="mado-tabs-test-"))
    try:
        with running_chrome(tmp / "profile", tmp / "chrome.log") as cdp:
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
            session = attach_worker(cdp, port)
            print("e2e:")
            suite = Suite(cdp, session)
            windows = run_scenarios(suite)

            if opts.screenshot:
                status = screenshot_popup(cdp, suite, windows["A"], opts.screenshot)
                print(f"popup screenshot: {opts.screenshot} (status line: {status!r})")

            suite.js("""
                await T.handle({type:'setRules',windowId:T.a,rules:[
                  {name:'Persist',patterns:'site:restart.test',color:'green'}]});
                await chrome.storage.session.set({restartMarker:true});
            """)
            profile_data = suite.js("return chrome.storage.local.get(null);")
            logs = cdp.console

        def restart():
            with running_chrome(tmp / "profile", tmp / "restart.log") as reopened:
                after = Suite(reopened, attach_worker(reopened, port))
                eq(after.js("return chrome.storage.local.get(null);"), profile_data, "saved rules and prefs")
                eq(after.js("return chrome.storage.session.get('restartMarker');"), {}, "new session")
                result = after.js("""
                    const w = await T.win([T.u('restart.test', 'new')]);
                    const [tab] = await chrome.tabs.query({windowId:w});
                    const group = await T.waitGroup(tab.id, 'Persist');
                    const v = await T.view(w);
                    return [v.groups.map(g=>[g.name,g.color,g.collapsed,g.tabs.length]),
                            group.color];
                """)
                eq(result, [[["Persist", "green", False, 1]], "green"])
                logs.extend(reopened.console)
        suite.check("a full browser restart retains shared rules and discards window state", restart)
        print(f"e2e: {suite.passed} passed, {len(suite.failed)} failed")
        problems = [c for c in logs if "[Mado Tabs]" in c or c.startswith("EXCEPTION")]
        if problems:
            print("service worker warnings:")
            for c in problems:
                print("  ", c)
        ok = unit["failed"] == 0 and not suite.failed
    finally:
        if opts.keep:
            print(f"profile kept at {tmp}")
        else:
            shutil.rmtree(tmp, ignore_errors=True)
    print("ALL PASSED" if ok else "FAILURES")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
