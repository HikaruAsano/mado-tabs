<p align="center">
  <img src="extension/icons/icon128.png" width="72" height="72" alt="">
</p>

<h1 align="center">Mado Tabs</h1>

<p align="center">
  Automatically group tabs by their current URL in each Chrome window.
</p>

<p align="center">
  <a href="#installation">Install</a> ·
  <a href="#shared-rules">Rules</a> ·
  <a href="#controls-and-settings">Controls</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#upgrading">Upgrade</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/groups-dark.png">
    <img src="docs/images/groups-light.png" width="340" align="top" alt="Five tabs in one window. Two belong to Development, one to Design, one to Documents, and one is ungrouped.">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/rules-dark.png">
    <img src="docs/images/rules-light.png" width="340" align="top" alt="Shared rules for grouping GitHub under Development, Figma under Design, and Google Docs under Documents.">
  </picture>
</p>

With the rules above, opening a Figma link in a GitHub tab moves that tab from **Development** to **Design**. Go back and it rejoins **Development**. Chrome’s tab bar updates **even when the popup is closed**, including when a site changes the URL without reloading the page.

## Installation

Requires Google Chrome 116 or later. If you’re upgrading from version 1, [copy your rules before reloading the extension](#upgrading).

1. [Download the repository as a ZIP](https://github.com/HikaruAsano/mado-tabs/archive/refs/heads/main.zip) and extract it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the [`extension` folder](extension/) inside the extracted repository.
4. Open Chrome’s Extensions menu and pin Mado Tabs to the toolbar.

**Try it out.** Open two GitHub pages in the same window. With the default settings, a group named `github` appears in the tab bar.

The popup is in Japanese. This guide includes the Japanese labels alongside their English translations.

## Shared rules

Click the Mado Tabs icon, open **Shared rules** (共通ルール), and click **Add rule** (＋ ルールを追加). Enter a group name and a URL pattern. Changes save automatically. You can also click **＋** next to a suggested site to create a rule from an open tab.

**Rules are shared across your Chrome profile. Each window has its own groups.** If you open three GitHub tabs in your work window and one in your research window, the Development group in your research window contains just that one tab.

When you move one or more tabs between windows, they join the destination window’s existing Mado Tabs group for the same rule or site. This also works when you move a whole group. A matching name alone won’t merge groups.

### URL patterns

| Match by | Pattern | Matches |
| --- | --- | --- |
| Site | `site:github.com` | GitHub and its subdomains, including `gist.github.com` |
| Host | `host:docs.google.com` | Pages on `docs.google.com` |
| Part of a URL | `docs.google.com/spreadsheets` | Google Sheets |
| Wildcard | `github.com/*/issues` | Issues pages across GitHub repositories |
| Multiple alternatives | `site:github.com site:stackoverflow.com` | Either site |

**The first matching rule wins.** To give GitHub Issues its own group, use the ↑ and ↓ buttons to place `github.com/*/issues` above `site:github.com`.

- Both `site:` and `host:` ignore a leading `www.`.
- URL matching is case-insensitive. Include `?` or `#` in a pattern to match against the full URL, including the query string and fragment.
- Separate alternatives with spaces. Use `*` to match any sequence of characters.

### Bulk editing

To recreate the groups in the screenshots, open **Shared rules → Bulk edit** (共通ルール → まとめて編集) and paste these lines.

```csv
Development, site:github.com, blue
Design, site:figma.com, pink
Documents, host:docs.google.com, green
```

Write one rule per line in the form `Name, Patterns, Color`. Color is optional. Enclose fields containing commas in double quotes, as in `"Development, Work"`. Write `""` for a literal double quote inside a quoted field.

> [!WARNING]
> **Apply (反映) replaces the entire rule list across all windows.** Include any existing rules you want to keep.

## Controls and settings

In **This window** (このウィンドウ), click a tab title to switch to that tab. Click a group name to collapse or expand it in the popup.

| Action | Control |
| --- | --- |
| Temporarily exclude a tab from grouping | Click **Exclude** (外す) next to the tab. Click **Restore** (戻す) to include it again. |
| Clear all exclusions in this window | **Organize now** (今すぐ整理) or <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>G</kbd> |
| Collapse or expand all groups in the popup | **Collapse all** (すべて折りたたむ), **Expand all** (すべて展開), or <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>C</kbd> |
| Clear exclusions, expand groups, and restore the default site grouping setting for this window | **Reset view** (表示をリセット). Your shared rules stay intact. |

An exclusion also ends when the tab’s URL changes or you move it to another window. Customize shortcuts at `chrome://extensions/shortcuts`.

### Automatic site grouping

A shared rule can form a group with **a single matching tab**. Mado Tabs groups the remaining tabs by site. By default, a site group appears when **two or more tabs** from that site are open in the same window.

- In **This window**, turn site grouping on or off for the current window.
- In **Settings** (設定), choose the minimum number of tabs (1–10), whether to treat subdomains as separate sites, and whether new windows start with site grouping enabled.

## FAQ

<details>
<summary><strong>Why does a group appear in the popup but not in Chrome’s tab bar?</strong></summary>

Open **Settings** (設定) and make sure **Create groups in Chrome’s tab bar** (Chrome のタブバーにもグループを作る) is on. If it is, check which tabs are eligible.

- Mado Tabs protects manually created groups, shared Chrome groups, and groups that remain after an extension reload or browser restart. To include a tab in automatic grouping, remove it from its existing group in Chrome.
- Tabs in protected groups count toward popup totals. Only eligible tabs count toward the minimum for a site group in the tab bar.
- Tabs in a split view stay together. Mado Tabs groups them only when both belong in the same group.
- Pinned tabs, Chrome’s New Tab page, and blank pages stay ungrouped.

</details>

<details>
<summary><strong>Can I group tabs in the popup without changing their order in Chrome?</strong></summary>

Yes. In **Settings**, turn off **Create groups in Chrome’s tab bar**. This **ungroups all tabs managed by Mado Tabs across all windows** and leaves the tabs open. While the setting is on, Chrome may reorder tabs to keep group members together.

</details>

<details>
<summary><strong>Why do groups still appear on the bookmarks bar?</strong></summary>

Chrome can save tab groups. In Chrome’s **Settings → Appearance**, you can hide tab groups from the bookmarks bar and turn off automatic pinning for new groups. These settings apply across Chrome. See [Chrome Help](https://support.google.com/chrome/answer/2391819?co=GENIE.Platform%3DDesktop&hl=en).

</details>

## Upgrading

**From version 2.0.0**, update the files in the folder you originally loaded, then reload Mado Tabs at `chrome://extensions`. Your shared rules carry over.

Version **2.1.0** adds the `tabGroups` permission and enables grouping in Chrome’s tab bar by default.

<details>
<summary><strong>From version 1? Copy your rules before reloading the extension.</strong></summary>

Version 1 stores rules temporarily in each window. Closing a window or reloading the extension clears those rules.

1. In each window, copy the contents of **Bulk edit** (まとめて編集) to a text file. If you see **Before updating Mado Tabs** (Mado Tabs の更新前に), copy the rules from that screen.
2. Reload Mado Tabs at `chrome://extensions` and confirm the version is **2.1.0**. If you moved the extension, load the new `extension` folder and disable the old copy.
3. Combine the rules from all windows, remove duplicates, and include any shared rules you want to keep. Paste the complete list into **Shared rules → Bulk edit** and click **Apply** (反映).

</details>

## Storage and permissions

| Storage | What Mado Tabs saves | How long it lasts |
| --- | --- | --- |
| `chrome.storage.local` | Rule names, patterns, colors, order, and shared settings | Persists across Chrome restarts in the same profile |
| `chrome.storage.session` | Collapsed groups, exclusions, site grouping preferences, and the mapping between managed group IDs and rules or sites in each window | Until you close the window or reload the extension |

Mado Tabs calculates counts and site suggestions from open tabs. It does not keep a permanent copy of your tab list or browsing history. URLs and domains you add to rules stay on this device in the current Chrome profile.

The [extension manifest](extension/manifest.json) requests three permissions.

- `tabs` lets Mado Tabs read tab titles and URLs.
- `tabGroups` lets it inspect groups and set their names and colors.
- `storage` lets it save rules and preferences.

## Tests

With Python 3.10 or later and Google Chrome installed, run the following command from the repository root.

```bash
python3 tests/run_tests.py
```

The [test runner](tests/run_tests.py) uses a temporary Chrome profile and a local server. It checks URL changes, grouping across windows, protection of manual groups, popup controls, and persistence across browser restarts.

Set the `CHROME` environment variable to specify the path to the Chrome executable. Add `--screenshot popup.png` to save an image of the popup.
