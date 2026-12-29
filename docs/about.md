# about osmium

osmium is one quiet window for your terminals, files, local pages and coding agents. each is a tab. the tabs live in a sidebar that stays out of sight until you hold `opt` (`alt` on windows and linux).

a small server runs on your computer and does the work. the window only shows it. so you can close the window, reload it, or open the same osmium on your phone, and your agents and terminals keep going.

agents run on [opencode](https://opencode.ai) 2, with your own accounts. they can start each other, talk to each other, and keep going until they say they are done.

this page lists everything osmium does today. `opt` means `alt` wherever you are not on a mac.

## contents

- [install](#install)
  - [mac](#mac)
  - [windows](#windows)
  - [linux](#linux)
  - [phone and other devices](#phone-and-other-devices)
  - [from source](#from-source)
- [first steps](#first-steps)
- [every shortcut](#every-shortcut)
- [tabs and the sidebar](#tabs-and-the-sidebar)
- [the terminal](#the-terminal)
- [the editor](#the-editor)
- [files](#files)
- [web tabs](#web-tabs)
- [3d models](#3d-models)
- [agents](#agents)
  - [accounts](#accounts)
  - [models and thinking](#models-and-thinking)
  - [the chat](#the-chat)
  - [permissions and questions](#permissions-and-questions)
  - [loops](#loops)
  - [past chats](#past-chats)
- [agents working together](#agents-working-together)
  - [the agent tool](#the-agent-tool)
  - [the local http api](#the-local-http-api)
- [usage limits](#usage-limits)
- [the osm command](#the-osm-command)
- [settings](#settings)
- [the server, closing and quitting](#the-server-closing-and-quitting)
- [the window on each system](#the-window-on-each-system)
- [remote access](#remote-access)
  - [tunnels](#tunnels)
  - [names](#names)
  - [on a phone](#on-a-phone)
  - [from another computer](#from-another-computer)
- [security](#security)
- [where files are kept](#where-files-are-kept)
- [what leaves your computer](#what-leaves-your-computer)
- [the demo on the homepage](#the-demo-on-the-homepage)
- [troubleshooting](#troubleshooting)
- [known limits](#known-limits)

## install

| | install command | from source |
|---|---|---|
| mac, apple silicon, macos 26 or newer | yes | yes |
| mac, intel | no | the code allows for it, nobody has tried it |
| windows, 64-bit | a script that sets up the source | yes |
| linux, x64 or arm64 | yes | yes |
| phone or tablet | nothing to install, it opens your computer's osmium | |

agents need opencode 2. if you don't have it, osmium downloads its own copy the first time an agent starts, about 220 mb on a mac. see [accounts](#accounts) for signing in.

### mac

**you need** a mac with apple silicon and macos 26 or newer. nothing else.

**install**, in terminal:

```bash
curl -fsSL osm.boratto.ca/install | bash
```

it downloads about 70 mb from github, checks the download against its checksum, and puts the app in `~/Applications/Osmium.app`. it links the `osm` command to `~/.local/bin/osm`, and adds that folder to your PATH in `~/.zshrc` or `~/.bash_profile` if it isn't there. it never asks for sudo.

it looks at everything first. if something is wrong, such as an older macos or another program called `osm`, it says so and changes nothing. if your `osm` runs from a source folder, it leaves that alone and tells you how to switch.

the app is not signed by apple. the install command isn't bothered by that, but macos may refuse to open a copy you downloaded with a browser.

then open osmium from `~/Applications`, or run `osm term` in a new terminal.

the app remembers the PATH of the terminal you installed it from. apps started from the finder get a bare one, and without this osmium would not find your tools. if your PATH changes a lot, run the install command again.

**update:** run the same command again. then quit osmium with `opt q` and open it again. osmium does not check for updates by itself.

**uninstall:**

```bash
osm server always off
osm quit
rm -rf ~/Applications/Osmium.app ~/.local/bin/osm
rm -rf ~/.osm # your chats, settings and tabs too
```

the line the installer added to `~/.zshrc` or `~/.bash_profile` is under `# osmium`. the window's own web data is in `~/Library/WebKit/com.brad.osmium` and `~/Library/Caches/com.brad.osmium`.

### windows

there is no finished app to download yet. the script sets up the source and builds the window on your computer.

**you need** 64-bit windows and [git](https://git-scm.com) (`winget install Git.Git`). the window uses the webview2 runtime and the c# compiler that come with windows. the script installs [bun](https://bun.sh) if you don't have it, and stops if yours is older than 1.4.

**install**, in powershell:

```powershell
irm osm.boratto.ca/install.ps1 | iex
```

it puts the code in `%LOCALAPPDATA%\osmium`, installs its dependencies (plan for about 1 gb), builds `Osmium.exe`, adds osmium to the start menu, and adds the folder to your PATH. it needs no admin rights. set `$env:OSM_DIR` first to use another folder.

**update:** run the same command again, then quit and reopen osmium. it uses `git pull --ff-only`, so changes of your own are never overwritten.

**uninstall:** run `osm server always off` and `osm quit`. then delete `%LOCALAPPDATA%\osmium`, `Osmium` from the start menu, and the folder's entry in your PATH. `%USERPROFILE%\.osm` holds your chats and settings.

### linux

**you need** x64 or arm64 linux with glibc (so not alpine), and `curl`, `tar`, `gzip` and `sha256sum`. osmium's own window also needs gtk 4 and webkitgtk 6, which debian 12, ubuntu 24.04 and anything newer have:

```bash
# debian, ubuntu
sudo apt install libgtk-4-1 libwebkitgtk-6.0-4
# fedora
sudo dnf install gtk4 webkitgtk6.0
# arch
sudo pacman -S gtk4 webkitgtk-6.0
```

**install:**

```bash
curl -fsSL osm.boratto.ca/install | bash
```

it checks the download against its checksum, puts osmium in `~/.local/share/osmium`, links `osm` to `~/.local/bin/osm`, and adds osmium to your app menu. if `~/.local/bin` isn't on your PATH, it adds it in `~/.bashrc` or `~/.zshrc`. it never runs sudo. like on a mac, it changes nothing if something else is in the way, or if your `osm` runs from source.

ubuntu 23.10 and newer don't let the window use its sandbox until you allow it once. the installer prints the command for that, which does need sudo. osmium won't use the window without the sandbox.

**without the window** osmium still works. the installer leaves the window and the menu entry out, and says what to run to have them; do that, then install again. until then `osm term` opens chromium, chrome or edge as an app window, or else your default browser. with no display at all it prints the address to open.

the menu entry remembers the PATH of the terminal you installed from, as on a mac.

**update:** run the same command again, then quit osmium with `alt q` and open it again.

**uninstall:**

```bash
osm server always off
osm quit
rm -rf ~/.local/share/osmium ~/.local/bin/osm
rm -f ~/.local/share/applications/com.brad.osmium.desktop
rm -f ~/.local/share/icons/hicolor/512x512/apps/com.brad.osmium.png
rm -rf ~/.osm # your chats, settings and tabs too
```

the line it added for your PATH is under `# osmium`. if you allowed the sandbox on ubuntu, that is in `/etc/apparmor.d/osmium`.

**what was tried:** ubuntu 24.04 in a virtual machine, on arm64 with the window (on a virtual screen) and on x64 without it. the x64 window has never been opened, and neither has been tried on a real desktop. debian, fedora and arch are untried too.

### phone and other devices

nothing to install. your phone opens the osmium on your computer, through a password and a tunnel:

```bash
osm remote on
```

the first time, it asks you to choose a password. scan the qr code it prints. in chrome on android, pick `install app` or `add to home screen` from the menu to get an app of its own. it is built for android; it should open in any modern browser, but others have not been tried. see [remote access](#remote-access).

**update:** nothing to do, it always shows what your computer serves. **uninstall:** remove the app from the phone. to sign it out too, set a new password with `osm remote register`.

### from source

works on all three systems, and is how you change osmium itself. you need git and [bun](https://bun.sh) 1.4 or newer. on a mac you also need apple's command line tools (`xcode-select --install`) with a swift that can build for macos 26.

```bash
git clone https://github.com/B44ken/osmium.git
cd osmium
bun install --frozen-lockfile
ln -s "$PWD/osm" ~/.local/bin/osm # on windows put this folder on your PATH, for osm.cmd
osm term
```

on a mac the first `osm term` builds `~/Applications/Osmium.app`, which runs this folder. on windows run `platform\win\build.ps1` once to build the window; until then osmium opens in edge.

on linux it builds the window too, and adds osmium to your app menu. `sh platform/linux/build.sh` does the same by hand. it needs a c compiler, gtk 4 and webkitgtk 6:

```bash
# debian, ubuntu
sudo apt install gcc libc6-dev pkg-config libgtk-4-dev libwebkitgtk-6.0-dev
# fedora
sudo dnf install gcc pkgconf-pkg-config gtk4-devel webkitgtk6.0-devel
# arch
sudo pacman -S gcc pkgconf gtk4 webkitgtk-6.0
```

without those, or before you allow the sandbox on ubuntu, osmium opens in a browser and says what is missing.

**update:** `git pull && bun install --frozen-lockfile`, then quit and reopen osmium. the window is rebuilt by itself when its source has changed.

a change in `core/` is picked up by `osm restart`. to make a release archive, run `sh platform/build.sh`, which leaves it in `dist/`. it makes one for `darwin-arm64`; name `linux-x64` or `linux-arm64` for those, which need docker to build the window. `darwin-x64` and `windows-x64` are accepted too, but nobody has tried them, and the windows one has no window in it.

`bun test` runs the tests.

## first steps

1. open osmium. with no tabs from last time, it starts a terminal in your home folder.
2. hold `opt`. the sidebar slides out. let go and it is gone.
3. press `opt t`, then `a` for an agent, `t` for a terminal, `w` for a web tab or `e` for the editor.
4. if you have no account connected yet, run `osm opencode auth login` in a terminal tab.
5. ask the agent something. press `opt m` to change its model.

new tabs start in the folder of the tab you are on. to work in a project, `cd` there in a terminal and press `opt t`.

## every shortcut

**everywhere**

| keys | does |
|---|---|
| hold `opt` | shows the sidebar until you let go. a click in it keeps it open (newer than version 2) |
| `opt t` | new tab menu. then `t` terminal, `a` agent, `w` web, `e` editor. arrows and enter work too, escape closes it |
| `opt w` | closes the tab, and stops what is in it |
| `opt r` | renames the tab. enter keeps the name, escape doesn't, an empty name brings the default back |
| `opt [` `opt ]` | previous and next tab |
| `opt -` `opt +` | smaller and larger text, for every tab of this kind. it is saved in `osm.yaml` |
| `opt m` | the model picker, in an agent |
| `opt q` | quits osmium |

you can keep `opt` held between keys: `opt t t` is a new terminal. letters go by where the key is, not by your keyboard layout. `ctrl+alt` is left alone, because that is altgr and types characters.

**the mac app:** `cmd q` quits. `cmd w` hides the window and stops nothing. the usual `cmd z`, `shift cmd z`, `cmd x`, `cmd c`, `cmd v` and `cmd a` work.

**windows and linux:** `alt f4` and the window's x quit. on linux `ctrl shift c` copies.

**in a chat**

| keys | does |
|---|---|
| `enter` | sends. while the agent works, your message interrupts it |
| `ctrl enter` (or `cmd enter`) | sends when the turn ends |
| `shift enter` | new line |
| `tab` | completes a slash command |
| paste | attaches a picture |

**in the model picker**

| keys | does |
|---|---|
| `↑` `↓` | moves between models |
| `←` `→` | less or more thinking |
| letters | jump to a model by name |
| `enter` | picks it |
| `escape` or `opt m` | closes the picker |

**in the editor** (`mod` is `cmd` on a mac, `ctrl` elsewhere)

| keys | does |
|---|---|
| `mod s` | saves |
| `mod z`, and `shift cmd z` on a mac or `ctrl y` elsewhere | undo and redo |
| `mod f`, then `mod g` or `F3` | find and replace, next match. with `shift`, the one before |
| `mod d` | selects the next place with the same text |
| `shift mod l` | selects all of them |
| `opt mod g` | go to a line |
| `tab` `shift tab` | indent more and less |
| `mod /` | comments the line in or out |
| `opt ↑` `opt ↓` | moves the line. with `shift`, copies it |
| `opt mod ↑` `opt mod ↓` | another cursor above or below |
| `shift mod k` | deletes the line |
| `ctrl space` | suggestions |
| `F8` | the next error |
| `shift mod m` | a list of all errors |
| `F12`, or `mod` and a click | goes to the definition, if it is in the same file |

these are the main ones. the rest are [codemirror's defaults](https://codemirror.net/docs/ref/#commands.defaultKeymap).

## tabs and the sidebar

there are four kinds of tab: terminal, editor, web and agent.

**opening it.** hold `opt`, or move the mouse to the left edge of the window (the last 12 pixels). the mouse way is there because a page in a web tab can keep the keyboard to itself.

**keeping it open.** without a click, it closes when you let go of `opt` or move the mouse away. click anywhere in it and it stays open after that. it then closes when you click in the tab, type, go to another app, or use an `opt` shortcut other than `opt [` and `opt ]`. this came after version 2, so for now only osmium from source has it.

**what it lists.** your tabs, under a heading for each kind you have open: terminals, web, editors, and agents, each under the one that started it. below that:

- on an agent's tab, the past chats of the same folder
- on any other tab, the files of its folder

the `+` at the bottom is the new tab menu.

**click and drag.** a click opens a tab, and a double click renames it. drag a tab onto another of its kind to move it there; agents only move among those with the same parent. click a heading to fold that part away. an agent that started others has an arrow to hide them; hidden ones show as an up arrow with their number.

**the model's name.** beside each agent is its model, in short. it breathes while the agent works, is white when it has finished and you haven't looked, and is faded once you have. a folded agent speaks for the ones it hides.

**coming back.** every window keeps its own tabs, their order and what was folded. a reload gets them back, and a new window takes over the last one closed. phones and computers are kept apart, so your phone doesn't take over your desk's tabs. agents still running reconnect at once; stopped ones wait until you look at them, so opening osmium with twenty old chats doesn't start twenty agents.

**closing.** `opt w` ends the terminal or stops the agent in the tab. closing an agent takes you to the one that started it. closing the window is something else, see [closing and quitting](#the-server-closing-and-quitting).

## the terminal

a terminal runs your own login shell (`$SHELL`) on mac and linux, and powershell on windows. it starts in the folder of the tab you came from.

- **moving along the line:** `opt` or `ctrl` with the left or right arrow goes by a word, and `cmd` with them to the start or end. on a mac, mission control takes `ctrl` with the arrows for itself unless you turn that off in system settings → keyboard → keyboard shortcuts.
- **it outlives the page.** after a reload you get the screen back, up to the last 256 kb of output. a shell ends when it exits or its tab is closed.
- **after a quit** the shell is gone, but its tab comes back as a new shell in the same folder.
- **it knows where you are.** the sidebar lists the files of the folder you `cd` to, and new tabs open there.
- **`exit`** closes the tab.
- **scrollback** is 10,000 lines.
- `osm` is always on the PATH inside, so you can type `osm edit notes.md` and it opens beside you. `OSM=1` is set, for scripts that want to know.

on a mac, `opt` also works as meta for the shell, for the keys osmium doesn't use.

## the editor

a small code editor for quick changes, built on [codemirror](https://codemirror.net). open a file from the sidebar, with `osm edit file`, or on mac and linux with **open with → osmium**.

- `mod s` saves. **nothing is saved for you**, and closing the tab does not ask.
- when something else saves the file, such as an agent, the editor shows the new text within a second or so. with unsaved changes of your own it leaves them alone, and asks before a save would undo what the other one wrote.
- a file that doesn't exist opens empty, and is made when you save. a new editor tab is `untitled.txt` in the current folder.
- syntax colours for the many languages codemirror knows, picked by the file's name.
- line numbers, folding, bracket matching, several cursors, find and replace. long lines wrap.

**language servers** give errors, suggestions, a description when you hover, and go to definition:

| files | server | where it comes from |
|---|---|---|
| `ts` `mts` `cts` `tsx` `js` `mjs` `cjs` `jsx` | typescript-language-server | downloaded on first use |
| `py` `pyi` | pyright | downloaded on first use |
| `yaml` `yml` | yaml-language-server | downloaded on first use |
| `c` `h` `cc` `cpp` `cxx` `hh` `hpp` `hxx` | clangd | you install it, and it must be on your PATH |

each open file has a server of its own, which stops with its tab. downloads go to `~/.osm/programs`, at the versions osmium was made with and checked against their checksums. if a server can't start, the editor still works without it.

## files

the sidebar lists the files of the current folder, folders first. click a folder to look inside, `../` to go up, and a file to open it in the editor. names that start with a dot are left out.

it is for finding and opening. to move, rename or delete files, use a terminal or ask an agent.

## web tabs

a web tab shows a file from your computer: a page, a note or a picture. sites are for your browser.

`opt t w` opens an empty tab that asks for a path, once. it counts from the folder of the tab you came from, and `~` is your home. `osm web notes.md` does the same from a terminal.

| file | shows as |
|---|---|
| `.html` `.htm` | the page. its scripts run |
| `.md` | rendered, with its pictures. links to other files open in the tab |
| `.png` `.jpg` `.jpeg` `.gif` `.webp` `.svg` `.avif` `.pdf` | your browser's own view of them |
| other text | plain text |
| `.step` `.stp` `.stl` `.glb` | a [3d model](#3d-models) |

**sites.** `osm web https://github.com` opens your default browser, and no tab. so does `localhost:3000`, or `github.com` when there is no file by that name. an address typed into an empty web tab does the same. links in an agent's reply or in a `.md` file open in your browser too. tabs that showed a site in an older osmium are dropped.

**shut in.** a local page, picture or note is in a sandbox of its own: it can't reach osmium or read anything from it. a `.md` file runs no scripts at all, whatever html is in it. a pdf is left to your browser's pdf viewer.

**the keyboard.** once you click into a page, that page gets the keys. the mac and linux apps still pass osmium's `opt` shortcuts on. on windows and in a browser they don't get through, so move the mouse to the left edge.

## 3d models

`osm web ./part.step` shows a 3d model. `.step`, `.stp`, `.stl` and `.glb` work, from your computer. for one on a site, download it first.

drag to orbit, drag with the right button to pan, scroll to zoom. `fit` brings the whole model back into view. your file is read on your computer, but the code that decodes step files comes from jsdelivr.

## agents

an agent is a chat with a model that can read and change files and run commands in its folder. osmium shows the chat; opencode 2 runs it. all agents share one running opencode, which saves a lot of memory. osmium uses the `opencode` on your PATH if it is a 2.x from 2.6.7 on, and otherwise its own copy. a newer one is used once all agents have stopped.

everything goes through that one program, so every model gets the same tools, and there is one place to sign in.

claude models here run with opencode's tools, not with claude code's. `AGENTS.md` is read (or `CLAUDE.md` where there is none), and so is `~/.claude/skills`. claude code's rules, memory, hooks, plugins and mcp servers are not.

### accounts

```bash
osm opencode auth login
```

it lists what you can connect. `claude-agent` is a claude plan, and also needs [claude code](https://claude.com/claude-code) signed in. `openai` is a chatgpt account. there are many more, and you can connect several.

`osm opencode` runs exactly the opencode that your agents use, so a login there always reaches them. osmium itself never reads or stores your model keys.

### models and thinking

a model is written `provider/model`:

| you write | you get |
|---|---|
| `claude/opus`, `claude/sonnet`, `claude/haiku` | your claude plan. the same as `claude-agent/...` |
| `codex/MODEL` | your chatgpt account. the same as `openai/...` |
| `vercel/deepseek/deepseek-v4.1-flash` | vercel's ai gateway |
| `opencode/MODEL` | opencode's own models. if it has none by that name, another provider's that does |
| `provider/model` | anything else opencode offers you |

a provider on its own, such as `claude`, picks a default from it.

`opt m` opens the picker. it lists the models in `agent.models` from your [settings](#settings), by provider, not everything opencode has. being in the list doesn't mean you are signed in to it. if you aren't, the agent says so.

the thinking levels beside it are the ones the model has. your choice stays with the chat. if you change to a model without that level, it gets the nearest one.

the model can be changed at any time except in the middle of a reply. the chat goes on with the new one.

### the chat

- **the message box** shows the model, its thinking level and how full its context is.
- **sending while it works** interrupts the agent, along with any command it is running, and it goes on from your message. `ctrl enter` holds the message until the turn ends; click `×` on a waiting message to take it back.
- **stopping:** with an empty box, the send button stops the turn. it says `thinking` or `pending` at the time.
- **pictures:** paste them. png, jpeg, gif and webp go as they are, others become png. a model that can't see pictures says so.
- **slash commands:** type `/` for what opencode offers, and `tab` to complete the first.
- **tool calls** are one line each. click one to see what came out of it.
- **thinking** is folded. click to read it.
- **a plan** the agent makes stays above the message box until all of it is done.
- **pictures in replies:** agents can show you a screenshot. they copy it to `~/.osm/chats/images`. pictures from other sites are not loaded, because loading one would tell that site you read it.
- **notes** say when the context is being compacted, or a failed model call is tried again.

tables, code and headings are drawn as such. html in a reply is shown as text and never run.

### permissions and questions

`agent.permissions` in `osm.yaml` has three settings:

| | what happens |
|---|---|
| `auto` | the default. opencode's own rules, with whatever you set in its config |
| `ask` | asks you before every edit and every shell command |
| `bypass` | allows everything, and never waits for you |

when an agent asks, `allow` and `deny` appear above the message box. your answer counts once. a change to the setting applies to agents started after it.

agents can also ask you questions, with buttons to pick from or a line to type on. `submit` answers, `skip` declines and lets it go on, and `cancel` stops the turn.

### loops

agents keep going until they say they are done. when a turn has ended and nothing has happened for `agent.loop` minutes (10), osmium asks the agent to continue any unfinished work that doesn't need you. it asks again after each quiet stretch.

why: models often stop halfway and wait for a "go on".

a loop ends when

- the agent ends it, with its agent tool, because nothing is left
- you click `loop ×` beside the message box
- you stop a turn

the next message turns it on again. an agent is not woken while it works, waits for your answer, or you have something typed in its box. set `agent.loop` to `0` for no loops.

### past chats

every chat is saved as you go. on an agent's tab the sidebar lists the past chats of that folder, and one click opens one again where it stopped, along with the agents it started and the ones above it.

chats from claude code in the same folder are listed too. those, and chats from older versions of osmium, can't be resumed as they were. a new session begins, and the agent is told where to read the old transcript.

## agents working together

every agent has a short name, such as luna or otto, shown in the sidebar. ask one in plain words:

> start a codex agent and a deepseek agent to review this, then compare notes

the ones it starts appear under it in the sidebar, without taking you away from your tab. they can run on any model, start agents of their own, and tell the one that started them when they finish.

a message to a working agent joins its running turn once the current tool call is done, so nothing is cut off. only what you type yourself interrupts. with `when` set to `queue` it waits until the turn ends, and with `interrupt` it cancels the turn. a message to a stopped agent starts it again.

osmium puts a short note before the first message an agent process gets. it says what the agent is called, how to reach the others, how to show a picture and how to end its loop. it also suggests how to share work out: the big thread stays free, and hard, medium and simple work go to `claude/opus`, `claude/sonnet` and `opencode/deepseek-v4.1-flash`. you don't see the note in the chat. it is part of the code, not a setting.

### the agent tool

every agent gets one tool, `osmium_agent`, with these actions:

| action | takes | does |
|---|---|---|
| `list` | | running agents, and the 20 last stopped ones from the past week |
| `read` | `name`, `last` (20) | an agent's status and its last rows |
| `message` | `name`, `text`, `when` (`queue` or `interrupt`) | sends it a message. reopens it if it has stopped |
| `start` | `text`, `model`, `cwd` | starts an agent. the folder is relative to the caller's |
| `rename` | `name`, `text` | gives it a title. empty text brings the default back |
| `end_loop` | `name` | ends its loop |
| `stop` | `name` | stops another agent, even in the middle of a turn. its chat is kept, and a message reopens it |

`name` can be a name, an id or a title. for `rename` and `end_loop` an agent can leave it out to mean itself.

### the local http api

scripts can do the same. there is one address, `POST /agents`, and it takes and gives json:

```bash
curl localhost:7222/agents -d '{"action":"list"}'
curl localhost:7222/agents -d '{"action":"read","name":"luna","last":20}'
curl localhost:7222/agents -d '{"action":"message","name":"luna","text":"run the tests again"}'
curl localhost:7222/agents -d '{"action":"message","name":"luna","text":"then fix the docs","when":"queue"}'
curl localhost:7222/agents -d '{"action":"message","name":"luna","text":"stop","when":"interrupt"}'
curl localhost:7222/agents -d '{"action":"start","model":"claude/sonnet","cwd":"/path/to/project","text":"fix the docs"}'
curl localhost:7222/agents -d '{"action":"rename","name":"luna","text":"docs"}'
curl localhost:7222/agents -d '{"action":"end_loop","name":"luna"}'
curl localhost:7222/agents -d '{"action":"stop","name":"luna"}'
```

- `message` and `start` take a `from`, which the agent sees as the sender. without it the sender is "a script". if `from` is the name of a running agent, a new agent goes under it, and is told to report back to it.
- give `start` a full path in `cwd`. without a sender it counts from the server's folder, which is your home.
- `message` answers with `delivered`, `queued` or `reopened`. `start` answers with the new agent's name.
- `list` gives each agent's `id`, `name`, `title`, `status`, `model`, `cwd` and `loop`, whether it is `busy`, and its `parent` and `parentId` if another agent started it.
- mistakes come back as `{"error": "..."}` with status 400, or 404 for a name nobody has.

it only answers on your own computer. other websites can't use it, see [security](#security).

## usage limits

osmium can show how much of a plan or a budget is gone. any limit you list in `~/.osm/osm.yaml` gets a bar under the `+` in the sidebar. none are listed to begin with.

the key is the bar's label. the value is a shell command that prints how much is used:

```yaml
usage:
  claude 5h: claude -p /usage --no-session-persistence | grep 'Current session'
  vercel $20: >-
    curl -sf https://ai-gateway.vercel.sh/v1/credits -H "Authorization: Bearer $AI_GATEWAY_API_KEY" |
    jq '100 - 100 * (.balance | tonumber) / 20'
```

the first is the five hour limit of a claude plan, from claude code, and asking uses none of it. put `all models` in place of `Current session` for the week's. the second is how much of $20 of vercel credit is gone, with the key from your own shell. put your own amount in its label and command. it needs `jq`, which comes with macos.

why commands: osmium then needs no key of yours, and doesn't have to know any provider. anything you can ask from a terminal can be a bar.

**what a command prints.** a percentage, and if you like, when the limit resets: `42`, or `42 2027-01-01T00:00:00Z`. the time can also be epoch seconds or milliseconds. `42%` and `42.5` work too, and so does a line of words with `42%` and `resets Dec 30 at 3am` in it, in your computer's own time zone. only the last line counts.

**how it runs.** in your home folder, in the shell your terminal tabs use, with its startup files read. so what works in a terminal tab works here. commands run when you open osmium, every 5 minutes while a window or a phone has it open, and again soon after a limit resets. with nothing open they don't run. one that takes over 20 seconds is stopped.

**what you see.** the bar is blue, orange from 80% and red from 95%. beside it are the percentage and when it resets. a phone shows the same bars.

**when a command fails,** its bar keeps the last value until the limit resets, and then goes away. one that never gave a value has no bar. `~/.osm/log.txt` says which failed and why, but not what it printed, since that could hold a secret.

a change to the list shows within half a minute, or at once after a reload.

## the osm command

| command | does |
|---|---|
| `osm` | prints the list of commands. on windows it opens a terminal tab |
| `osm term` | a terminal in this folder |
| `osm edit PATH...` | each file in an editor tab. with no path, `untitled.txt` |
| `osm web PATH` | a local file in a [web tab](#web-tabs): a page, markdown, a picture, pdf, text or a 3d model. with nothing, an empty tab |
| `osm web URL` | your default browser, not a tab |
| `osm agent` | an agent in this folder |
| `osm restart` | restarts the server without stopping your agents. see [closing and quitting](#the-server-closing-and-quitting) |
| `osm quit` | stops everything, remote access too |
| `osm server always` | says whether the server starts at login |
| `osm server always on` | starts it at login from now on |
| `osm server always off` | undoes that |
| `osm remote` | is remote access on, and where |
| `osm remote on` | turns it on, and prints the address and a qr code. asks for a password if there is none yet |
| `osm remote off` | turns it off |
| `osm remote register NAME` | gives this computer a [name](#names), and sets the password. again to change the password |
| `osm remote register` | changes the password, for the name too if there is one |
| `osm remote connect TARGET` | opens the osmium of [another computer](#from-another-computer). TARGET is its name or `https://...` |
| `osm opencode ARGS...` | runs the opencode that agents use |

`term`, `edit`, `web` and `agent` start the server if it isn't running, and use the window you have open, or open one. `osm web` with an address does neither.

three environment variables, for unusual cases:

- `OSM_PORT` runs a second osmium on another port, with tabs of its own. it shares chats and settings with the first.
- `OSM_RELEASE` is another place for the mac and linux installer to download from.
- `OSM_SITE` is another site for the names of `osm remote`, for working on it.

## settings

settings are in `~/.osm/osm.yaml`. put in only what you want to change; the rest keeps its default. there is no settings screen.

| setting | default | what it does |
|---|---|---|
| `font.mono` | `'Menlo'` | the font of terminals, the editor and code in chats |
| `font.sans` | `'Inter'` | nothing at the moment |
| `font.size` | `14` | the text size for a kind of tab that has none below |
| `font.sizes.term` | `15` | text size in terminals |
| `font.sizes.edit` | `14` | in the editor |
| `font.sizes.agent` | `14` | in chats |
| `window.open` | `'app'` | `'browser'` uses your default browser instead of osmium's window |
| `window.width` | `900` | the window's first width. the mac app then remembers how you left it |
| `window.height` | `600` | the same for its height |
| `window.sidebar.width` | `250` | width of the sidebar |
| `window.sidebar.slidedelay` | `0.12` | seconds you hold `opt`, or the mouse at the left edge, before the sidebar slides out, so a quick shortcut doesn't flash it. files and past chats aren't looked up before then either |
| `window.sidebar.slideduration` | `0.06` | seconds the sidebar takes to slide |
| `agent.permissions` | `'auto'` | `'auto'`, `'ask'` or `'bypass'`, see [permissions](#permissions-and-questions) |
| `agent.model` | `'claude/opus'` | the model of a new chat |
| `agent.effort` | not set | how much a new chat thinks: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` or `ultra`. not set means the model's own default |
| `agent.loop` | `10` | minutes of quiet before an agent is woken, `0` for never |
| `agent.models` | see below | what the model picker lists |
| `usage` | none | your [usage limits](#usage-limits): a label and a command for each bar |
| `remote.tunnel` | `'quick'` | `'quick'`, `'cloudflare'`, `'tailscale'` or `'none'`, see [tunnels](#tunnels) |
| `remote.host` | `''` | your address, for `cloudflare`. with `none` it is only what osmium shows you |

`agent.models` starts as `claude/fable`, `claude/opus`, `claude/sonnet`, `claude/haiku`, `vercel/deepseek/deepseek-v4.1-flash`, `vercel/zai/glm-5.3-flash`, `vercel/zai/glm-5.4` and `vercel/moonshotai/kimi-k3.1-pro`. a list of your own replaces all of it.

an example:

```yaml
font:
  mono: 'JetBrains Mono'
agent:
  effort: 'high'
  permissions: 'ask'
  models:
    - claude/opus
    - claude/haiku
```

**when a change counts.** the font and the sidebar: when the window is reloaded or opened again. an agent's settings: for agents started after the change. the list of models: the next time you open the picker. usage limits: within half a minute. remote: the next `osm remote on`.

`opt -` and `opt +` write the new size into this file. that rewrites the whole file, and **comments in it are lost**.

## the server, closing and quitting

the server listens on `http://localhost:7222`, for your own computer only. it starts when you open osmium, and is started again if it crashes, after a wait that grows from one second to a minute.

| what you do | what happens |
|---|---|
| `cmd w` on a mac | hides the window. nothing stops |
| reload, lose the connection, close osmium on your phone | nothing stops |
| `opt w` | stops what is in that tab |
| `opt q`, `cmd q`, or closing the window on windows and linux | everything stops: windows, agents and terminals. the tabs are kept |
| the same with remote on | as above, but the server starts again with no window, so your phone can still reach it |
| `osm restart` | the server starts again with new code. agents go on working and windows load themselves again, but terminals start over. where opencode can't be left running, on windows or when it is stuck, agents are cut off, opened again and told to continue |
| `osm quit` | stops everything, whether remote is on or not |

**always on.** `osm server always on` starts the server at login. it uses a launch agent on a mac, the registry's `Run` key on windows, and a systemd user service on linux. it counts from your next login.

**agents show up.** an agent that starts working without a tab gets one in the window you have open, and in the one on your phone.

**after an update** the server restarts with the new code the next time you open osmium. it waits while there is a window, a terminal or a busy agent, and an agent in a loop counts as busy. `osm restart` does it now.

## the window on each system

it is the same page everywhere, in a thin native window.

- **mac:** a clear window with macos's glass behind it, in your accent colour, and no title bar. drag it by its edge, just inside the part that resizes it. in the finder, **open with → osmium** opens files in the editor.
- **windows:** a normal dark window, using webview2.
- **linux:** a gtk 4 window, using webkitgtk. it is offered under **open with** for text files.
- **a browser:** `http://localhost:7222` works in any browser on the same computer. your browser may keep some shortcuts to itself.

links in an agent's reply, and links that open a new window, go to your default browser.

## remote access

osmium has no password, because only your own computer can reach it. for other devices there is a second way in, called the door, with a password and a tunnel in front:

```bash
osm remote on
```

the first time, it asks for a password. enter gives you a random one. to change it, run `osm remote register`.

the door is on port 7225 (three above osmium's own), also only on your own computer. the tunnel is what connects it to the outside.

your computer stays awake while remote is on, though its screen may turn off. on a laptop, closing the lid can still put it to sleep. on linux this needs systemd. remote stays on across restarts until you turn it off.

### tunnels

`remote.tunnel` in `osm.yaml` says which:

- **`quick`** needs no account. its address is new each time, unless you claim a [name](#names). osmium checks every minute that the address works, and gets another when it stays dead.
- **`cloudflare`** is a named tunnel on your own domain. make one at cloudflare, point it at `http://localhost:7225`, put the address in `remote.host`, and `osm remote on` asks for its token. to give it another one, take `token` out of `~/.osm/remote.json` first.
- **`tailscale`** can be reached only from your own tailscale devices. tailscale must be installed and signed in. osmium uses `tailscale serve` on port 443 and turns that off again after.
- **`none`** is for a tunnel you already have. point it at port 7225.

the first two use cloudflared. if you don't have it, it is downloaded from cloudflare's github to `~/.osm/bin`.

### names

a quick tunnel's address changes, so a bookmark or an installed app would stop working. a name fixes that:

```bash
osm remote register mypc # a-z and 0-9, 1 to 30 of them
```

your osmium is then at `https://osm.boratto.ca/remote/mypc`. names are first come, first served.

it asks for a password, which becomes the one you sign in with too. on another computer, the same command and that password move the name there. on this one, `osm remote register` changes it.

a name registered by an older osmium had a password of its own. register it again on its computer, and there is one for both.

how it works: your computer tells the site its new tunnel address whenever that changes. the page at the site looks the address up, and then talks to your computer directly through the tunnel. your chats and keystrokes don't pass through the site. before it asks for your password, the page makes the computer prove with a key that it is the one that claimed the name.

names work with `quick` only. on the page of a name, local html files and 3d models don't open; use the direct address for those, which `osm remote` prints.

### on a phone

the phone gets a bar at the top in place of the `opt` key.

| finger | does | or tap |
|---|---|---|
| drag right, anywhere on the page | pulls the sidebar out. drag left puts it back | `≡` |
| swipe across the top bar | next or previous tab | its name, then `next` or `previous` |
| long press on a tab, or on the name in the bar | rename or close it | its name in the bar |
| pinch | text size, kept on this phone | its name, then `a−` or `a+` |
| long press on `send` | sends when the turn ends | `queue` |
| drag in a terminal | scrolls back. a quick flick keeps going | |

- android's back button closes whatever is open.
- **in a chat**, enter is a new line. `+` adds a picture from the camera or the gallery, made smaller if it is over 2048 pixels. the model's name opens the picker.
- **in a terminal** there is a row with `esc`, `tab`, `ctrl`, `alt`, the arrows and `paste`. `ctrl` and `alt` hold for the next key. hold an arrow to repeat it.
- **in the editor** the bar has a `save` button.
- **running elsewhere** in the sidebar lists the agents running on your computer that have no tab on this phone.
- a dot on `≡` means another tab has something new.
- if your computer can't be reached, the installed app says so and keeps trying.

pages from other sites keep their touches to themselves, so there the top bar is the way out. distances and timings of the gestures are at the top of `core/client/gestures.ts`.

### from another computer

```bash
osm remote connect mypc # its name, or the https:// address that `osm remote` prints there
```

this opens a window on the osmium there, which must have remote on. closing the window leaves that osmium running, but `opt q` in it quits it.

## security

**whoever gets in can do what you can.** osmium has terminals, so its password is worth as much as your computer's login. use a long one. pressing enter when osmium asks for a new one gives you a random one of 24 characters.

**on your own computer** there is no password. the server listens on 127.0.0.1 and nothing else. requests from other websites are refused, and so are other host names, so a page you visit can't use it. other programs and other users on the same computer can reach it.

**at the door**

- without the password you get the sign-in page, the app's name and its icons, and nothing else.
- only a hash (argon2id) of the password is kept.
- passwords are checked one at a time. a wrong one costs a second, and after ten in a row the wait doubles, up to 30 seconds. more than a few waiting are refused.
- a signed-in device holds a random token, and your computer keeps only its hash. it lasts 90 days after its last use.
- a new password signs every device out at once, and cuts open connections. if you lose your phone, run `osm remote register`.
- remote access can't be turned on or off, or its password changed, through the door's own controls. but a signed-in device has a terminal, and can run `osm remote` there.

**the tunnel** is encrypted from the device to the tunnel's company, and from there to you. with `quick` and `cloudflare`, cloudflare is in the middle and could in principle read it. `tailscale` is encrypted between your devices.

**names.** the site keeps a name's public key, its current tunnel address, and a salted hash of the name's password. that password is not the one you type: your computer makes it from yours and the name with a slow hash (scrypt), so the site never sees yours. only guessing could find it, one slow try at a time, which is another reason for a long one. anyone who knows a name can look up the address and key, and then meets your password. five wrong passwords stop a name from being moved for 15 minutes. your sign-in password goes from the page to your computer and not to the site, but you do trust the site to serve an honest page. if you'd rather not, use the direct address.

**web tabs** show your own files, each shut in an origin of its own: they can't see osmium, your other tabs or each other. that matters for a page or a note you downloaded.

**agents** can run commands as you. `ask` is the careful setting. `bypass` is for when you are fine with anything they do.

**in plain files:** chats are saved as readable text, and `~/.osm/remote.json` holds the cloudflare token and the key to your name. other users of the computer can't read that one; the rest is as safe as your home folder is.

## where files are kept

nearly everything is in `~/.osm`:

| path | what it is |
|---|---|
| `osm.yaml` | your settings |
| `tabs.json` | the tabs of each window. `tabs-PORT.json` for an osmium on another port |
| `chats/` | one json file for each chat |
| `chats/images/` | pictures you sent, and ones agents showed you |
| `models.json` | readable names of models |
| `programs/` | opencode and language servers that osmium downloaded |
| `bin/` | cloudflared, if osmium downloaded it |
| `remote.json` | the password's hash, signed-in devices, the tunnel token, and your name and its key |
| `log.txt` | what the server and the agents say, for when something is wrong. lines with `[server` say how each server ended, and which agents the next one took over. it holds text of your chats too |
| `daemon-*.sock` | how `osm quit` reaches the server. not on windows |
| `webview/`, `edge/`, `chromium/` | the window's browser data on windows and linux |

elsewhere:

| path | what it is |
|---|---|
| `~/Applications/Osmium.app` | the mac app |
| `~/.local/share/osmium` | osmium itself, on linux |
| `~/.local/bin/osm` | the `osm` command |
| `~/Library/LaunchAgents/com.brad.osmium.server.plist` | `always on`, on a mac |
| `~/.config/systemd/user/osmium.service` | `always on`, on linux |
| `~/.local/share/applications/com.brad.osmium.desktop` | the entry in the app menu, on linux |

opencode keeps its own files, with your logins and its sessions, in its own places. osmium only reads `~/.claude/projects`, to list claude code's past chats.

to take your osmium to a new computer, copy `osm.yaml` and `chats/`.

## what leaves your computer

osmium has no analytics, no account and no update check. this is what it does send:

| what | where to | when |
|---|---|---|
| your messages, and what the agent reads | the provider of the model you picked, through opencode | when you use an agent |
| a request for the list of model names | vercel | once a day at most, when a chat opens and your list has a `vercel/` model |
| downloads of opencode and language servers | the npm registry | the first time each is needed |
| a download of cloudflared | github | the first `osm remote on`, if you don't have it |
| the remote traffic itself | cloudflare or tailscale | while remote is on |
| a lookup of the tunnel's address | cloudflare's and google's dns | at `osm remote on` with a tunnel, if your own dns doesn't know it yet |
| the tunnel's address, and the key that proves the name is yours | osm.boratto.ca | while remote is on, if you claimed a name |
| whatever your usage commands ask | wherever you point them | every 5 minutes while osmium is open, if you listed any |
| whatever a local file links in | the sites it names | when a web tab shows a page or a note with pictures or scripts from a site |
| a request for the step decoder | jsdelivr | when you open a step file. the file itself is not sent |

opencode is a program of its own, and may do more by itself. osmium turns its automatic updates off.

## the demo on the homepage

[osm.boratto.ca](https://osm.boratto.ca) is a small desktop. the window on it is osmium itself, with a real agent, on a pretend computer inside the page. it has the keyboard as soon as it has loaded, so the shortcuts work without a click. drag its edges or corners to resize it. it needs a mouse and some room; phones and tablets get a picture instead.

it starts with three tabs: a page about osmium, a terminal and an agent. closing the last tab brings those three back. the agent's chat is a recorded one, about osmium itself. it costs nothing until you go on with it.

**the computer** is [just-bash](https://www.npmjs.com/package/just-bash), a shell written in javascript, with a small project in `~/feeds` and osmium's own source in `~/osmium`. the terminal, the editor and the agent share its files. they are only in the page's memory, so a reload starts over. `osm agent`, `osm term` and `osm edit` open tabs, as in the real one. commands there have no network, and can't touch your computer.

**your own computer** can be there too. type `osm remote connect NAME` in the demo's terminal, with the [name](#names) of a computer that has remote on. its osmium opens in a second window, and asks for its password. that one is real, not a demo. one window shows at a time, and the dock at the bottom switches between them. only you can open one: the demo's agent can't.

**the agent** is deepseek v4.1 flash, the only model there. it can run commands, and write and edit files, all in the page. it can't start other agents, take pictures or loop.

**the quota** is 10 cents a week for each ip address, shown as a bar in the sidebar. what counts is the price the model is billed at. an ipv6 address counts by its first half (its /64), since one connection has all of that. it starts over on monday at 00:00 utc. there is no limit on all visitors together.

each request first sets aside the most it could cost, and corrects that when the real price is known. so the agent can stop a little before the bar is full.

**where it goes.** your messages, and what the agent read or ran, go through a cloudflare worker on the site to vercel's ai gateway, and from there to a company that runs the deepseek model. the worker holds the key, and passes on only the text of the chat, not your address. it stores the ip address (or its first half) and what it spent that week, and not the chat. rows of past weeks are deleted the next time someone uses the agent.

## troubleshooting

**something is wrong and i don't know what.** look at the end of `~/.osm/log.txt`.

**"the osmium server did not start".** the log says why. often something else has port 7222: `lsof -i :7222` shows what.

**`osm: command not found`.** open a new terminal. if that doesn't help, `~/.local/bin` is not on your PATH.

**i updated, but it looks the same.** press `opt q` and open it again.

**an agent says opencode does not offer a model.** you aren't signed in to that provider, or the name is wrong. run `osm opencode auth login`.

**an agent can't find a program that works in my terminal.** the server has the PATH it was started with. on a mac or linux, run the install command again from that terminal, then quit and reopen. from source, open osmium once with `osm quit` and `osm term` from it.

**the first agent takes a while.** it is downloading opencode. the chat says so.

**a usage limit has no bar, or an old number.** run its command in a terminal tab. its last line has to have a percentage in it. the log has a line that starts with `usage:` for each failure.

**`opt` shortcuts do nothing in a web tab.** the page has the keyboard. move the mouse to the left edge of the window.

**`osm web` says there is no such file.** it takes a path from the folder you are in. for a site, start with `https://`.

**no errors or suggestions in a c file.** install clangd and make sure it is on your PATH. for other languages, look in the log for `could not start`.

**my phone can't find my pc.** check that remote is on with `osm remote`. a quick tunnel's address changes when it restarts; register a name, or scan the new code.

**"versions differ" on the page of a name.** the site and your osmium are from different times. follow the link it shows, or update.

**too many wrong passwords.** wait half a minute and try again. if you forgot it, set a new one with `osm remote register`.

**on linux the window doesn't open.** from source, run `sh platform/linux/build.sh` in osmium's folder. otherwise run the install command again. both say what is missing.

## known limits

- the install command is for macs with apple silicon and for linux. windows is set up from source.
- on linux, osmium's own window hasn't been tried on a real desktop, and on x64 it hasn't been opened at all.
- the mac app is not signed by apple.
- the editor does not warn about unsaved changes when you close its tab, reload or quit.
- the editor goes to a definition only within the same file.
- the editor is for text. it doesn't show pictures or other binary files: a web tab shows pictures.
- changing the text size with `opt -` or `opt +` drops comments from `osm.yaml`.
- the setting `font.sans` does nothing.
- quitting ends terminals and whatever runs in them.
- on windows, `opt` shortcuts don't work while a page in a web tab has the keyboard.
- web tabs are for local files. sites open in your browser.
- over remote access, a page or `.md` file in a web tab shows without its pictures and the other files beside it.
- web tabs have no back button and no address bar. the path is asked for once, and a reload comes back to the first file.
- a web tab doesn't notice that its file has changed. close it and open it again.
- a pdf linked from a `.md` file doesn't open there. open it by its path.
- names work only with quick tunnels.
- the phone app is made for android. others are untried.
- agents remember nothing of a chat from before opencode 2 except by reading its transcript.
