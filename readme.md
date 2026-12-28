# osmium

osmium is a nice minimalist shell & editor & stuff. agents use your subscription (claude, codex, opencode or freebuff) through acp. currently, it supports mac and windows.

https://github.com/user-attachments/assets/45b2af43-8a52-429a-8e30-2b74f2397556

## install

on a mac, in terminal:

```bash
curl -fsSL https://osm.boratto.ca/install.sh | sh
```

on windows, in powershell:

```powershell
irm https://osm.boratto.ca/install.ps1 | iex
```

you need node 22 or newer, and macos 26 with apple's command line tools (`xcode-select --install`) or 64-bit windows 10 or 11 with git. [bun](https://bun.sh) is installed for you if you don't have it.

the code goes to `~/.local/share/osmium`, or `%LOCALAPPDATA%\osmium` on windows; set `OSM_DIR` to put it somewhere else. run the same command again to update.

## use it
**non-obivous shortcuts**

`opt t` new tab menu: then `t` terminal, `a` agent, `w` web, `e` editor

`opt r` (or double click in the sidebar) rename a tab

`opt [` `opt ]` switch tabs

`opt w` close a tab

`opt q` quit

`opt m` pick the model for the current agent

`opt -` `opt +` font size for the current pane

finder's **open with → osmium** opens files in editor tabs.

**closing and quitting**

quitting stops everything and keeps the tabs for next time, and the next open runs the newest code. `cmd+q` on mac, and `alt+f4` or the window's x on windows, quit too; `cmd+w` only hides the window. with remote on, quitting still closes the windows and ends agents and terminals, but the server starts again with no window, so your phone can still reach your pc. a reload, a lost connection or closing osmium on your phone stops nothing. closing a tab stops what is in it.

**from the terminal**

```bash
# new terminal
osm term

# new text editor
osm edit ~/.osm/osm.yaml

# new browser
osm web github.com
osm web ./index.html
osm web ./part.step # also .stp and .glb; drag to orbit, scroll to zoom

# new agent
osm agent
```

step import downloads the viewer's decoder from jsdelivr; models are parsed locally.

**swarms**

every agent has a name, shown in the sidebar, and gets an `agent` tool (it may show up as `mcp__osmium__agent` or `osmium_agent`) to list, message, read, start, rename and end its peers across `claude`, `codex` and `opencode`. just ask: `start a codex agent and an opencode agent to review this, then compare notes`.

a message to a busy agent cuts in: yours joins the running turn, while ctrl+enter (cmd+enter on mac) waits for the turn to end instead. messages from other agents wait unless `interrupt` is true, which stops the turn and delivers right away. messaging a stopped agent reopens it.

**loops**

agents keep going until they say they are done. once a turn has ended and nothing has happened for `agent.loop` minutes (10), osmium asks the agent to continue any unfinished work that doesn't need an answer from you, and again after each quiet stretch.

an agent ends its own loop with the agent tool (`action: "end_loop"`) when nothing is left to do. you can end it too, with `loop ×` beside the message box, or by stopping a turn. the next message turns it back on. an agent that is working, waiting on your answer, or has a draft of yours in its box is left alone.

scripts can join in too: one JSON endpoint, `POST /agents`. `from` is optional on `message` and `start`.

```bash
curl localhost:7222/agents -d '{"action":"list"}'                                               # list
curl localhost:7222/agents -d '{"action":"read","name":"luna","last":20}'                       # read
curl localhost:7222/agents -d '{"action":"message","name":"luna","text":"run the tests again"}' # message
curl localhost:7222/agents -d '{"action":"message","name":"luna","text":"stop","interrupt":true}' # cut in
curl localhost:7222/agents -d '{"action":"start","model":"opencode","text":"fix the docs"}'      # start one
curl localhost:7222/agents -d '{"action":"rename","name":"luna","text":"Docs"}'                 # rename
curl localhost:7222/agents -d '{"action":"end_loop","name":"luna"}'                             # end its loop
```

## always on

the server needs no window, and starts again if it crashes. `osm server always on` also starts it at login, `osm server always off` undoes that, and `osm server always` says which it is. `osm server stop` stops everything, remote on or not.

an agent at work gets a tab by itself in the window you have open, and in the one on your phone. after an update osmium restarts the next time you open it, but not while there is a window, a terminal or a busy agent.

## from your phone

osmium has no password, because only your pc can reach it. for your phone there is a second way in, with a password and a tunnel:

```bash
osm remote password        # set one, or press enter to be given one
osm remote on              # prints the address and a qr code
osm remote                 # is it on, and where?
osm remote devices         # what is signed in
osm remote devices rm 1    # sign one out
osm remote off
```

a new password signs every device out. without it only the app's name and icons load. your pc stays awake while remote is on, though its screen may turn off.

`~/.osm/osm.yaml` says which tunnel:

```yaml
remote:
  tunnel: 'quick' # or `cloudflare`, `tailscale` or `none`
  host: '' # your address, for `cloudflare`
```

- `quick` needs no account, but its address is new each time, so an installed app won't find it again
- `cloudflare` is a named tunnel on your own domain. `osm remote token` saves its token
- `tailscale` can be reached only from your own devices
- `none` is for a tunnel you already have. point it at port 7225

the first two use cloudflared, which is downloaded to `~/.osm/bin` if you don't have it.

then open the address in chrome on android, and pick `install app` (or `add to home screen`) from its menu.

| finger | does | or tap |
|---|---|---|
| drag right, from anywhere on the page | pulls the sidebar out. drag left puts it back | `≡` |
| swipe across the top bar | next or previous tab | its name, then `next` or `previous` |
| long press on a tab | rename or close it | its name in the top bar |
| pinch | text size, kept on this phone | its name, then `a−` or `a+` |
| long press on `send` | sends when the turn ends | `queue` |
| drag in a terminal | scrolls back | |

android's back closes whatever is open. in the message box enter is a new line, `+` adds a picture, and the model's name opens the picker. terminals get a row of the keys a phone lacks, where `ctrl` and `alt` hold for the next key.

pages of other sites keep their touches to themselves, so there the top bar is the way out. distances and timings are at the top of `core/client/gestures.ts`.

## from another computer

`osm remote connect user@host` opens a window on the osmium there, through ssh. add `--port` if it isn't on 7222. `osm remote connect https://address` needs no ssh.

your own tunnel works too:

```bash
ssh -L 9000:127.0.0.1:7222 pc # then open http://127.0.0.1:9000
```

**settings**

edit `~/.osm/osm.yaml` to change these. for example:

```yaml
font:
  mono: 'Menlo'
  sans: 'Inter'
  sizes:
    term: 15
    edit: 14
    agent: 14
window:
  open: 'app' # or `browser` for your default browser
  width: 900
  height: 600
  sidebar:
    width: 250
    slidedelay: 0.12
    slideduration: 0.06
agent:
  permissions: 'auto' # or `ask` or `bypass`
  effort: 'xhigh'
  model: 'codex/gpt-6-sol' # format is `provider/model`
  # opencode: 'opencode/deepseek-v4.1-flash-free'
  # opencode other providers: 'opencode/cloudflare-ai-gateway/anthropic/claude-opus-4.5'
  # freebuff (your account via `freebuff login`): 'freebuff/deepseek/deepseek-v4.1-flash'
  loop: 10 # minutes of quiet before an agent is woken to continue, or 0 for never
```
