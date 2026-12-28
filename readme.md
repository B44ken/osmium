# osmium

osmium is a nice minimalist shell & editor & stuff. agents run on [opencode](https://opencode.ai) 2, with your claude plan, chatgpt account or any other provider you connect to it. currently, it supports mac, windows and linux.

https://github.com/user-attachments/assets/45b2af43-8a52-429a-8e30-2b74f2397556

## install

on a mac or linux, in a terminal:

```bash
curl -fsSL osm.boratto.ca/install | bash
```

run the same command again to update.

on a mac you need apple silicon and macos 26 or newer, and nothing else. the app goes to `~/Applications`. it isn't signed by apple.

on linux you need x64 or arm64 with glibc (so not alpine). osmium goes to `~/.local/share/osmium`, with `osm` in `~/.local/bin`. its own window needs gtk 4 and webkitgtk 6 (debian 12, ubuntu 24.04 or newer), and without them it opens in your browser; the installer says what to run to have it. to uninstall:

```bash
osm quit; osm server always off
rm -r ~/.local/share/osmium ~/.local/bin/osm
rm -f ~/.local/share/applications/com.brad.osmium.desktop ~/.local/share/icons/hicolor/512x512/apps/com.brad.osmium.png
rm -r ~/.osm # your settings, tabs and chats
```

installing this way on windows is coming soon.

**agents**

osmium uses the `opencode` on your PATH if it is 2.x, and otherwise downloads its own the first time an agent starts. connect your accounts to it with `osm opencode auth login` (`claude-agent` for a claude plan, which also needs [claude code](https://claude.com/claude-code) signed in, and `openai` for chatgpt). a model is written `claude/opus`, `codex/...` (or `openai/...`), `vercel/...`, or opencode's own `provider/model`. claude models here run with opencode's tools: it reads `AGENTS.md` (or `CLAUDE.md` where there is none) and `~/.claude/skills`, but claude code's rules, memory, hooks, plugins and mcp servers are not loaded.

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

quitting stops everything and keeps the tabs for next time, and the next open runs the newest code. `cmd+q` on mac, and `alt+f4` or the window's x on windows and linux, quit too; `cmd+w` only hides the window. with remote on, quitting still closes the windows and ends agents and terminals, but the server starts again with no window, so your phone can still reach your pc. a reload, a lost connection or closing osmium on your phone stops nothing. closing a tab stops what is in it.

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

every agent has a name, shown in the sidebar, and gets an `agent` tool (it may show up as `mcp__osmium__agent` or `osmium_agent`) to list, message, read, start, rename and end its peers whatever model they run. just ask: `start a codex agent and a deepseek agent to review this, then compare notes`.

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
curl localhost:7222/agents -d '{"action":"start","model":"vercel/deepseek/deepseek-v4.1-flash","text":"fix the docs"}'      # start one
curl localhost:7222/agents -d '{"action":"rename","name":"luna","text":"Docs"}'                 # rename
curl localhost:7222/agents -d '{"action":"end_loop","name":"luna"}'                             # end its loop
```

## always on

the server needs no window, and starts again if it crashes. `osm server always on` also starts it at login, `osm server always off` undoes that, and `osm server always` says which it is. `osm quit` stops everything, remote on or not.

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

`osm connect user@host` opens a window on the osmium there, through ssh. add `--port` if it isn't on 7222. `osm connect https://address` needs no ssh.

your own tunnel works too:

```bash
ssh -L 9000:127.0.0.1:7222 pc # then open http://127.0.0.1:9000
```

**usage limits**

any limit you list in `~/.osm/osm.yaml` gets a bar in the sidebar. the key is its label, and the value a shell command that prints how much is used:

```yaml
usage:
  claude 5h: claude -p /usage --no-session-persistence | grep 'Current session'
  vercel $20: >-
    curl -sf https://ai-gateway.vercel.sh/v1/credits -H "Authorization: Bearer $AI_GATEWAY_API_KEY" |
    jq '100 - 100 * (.balance | tonumber) / 20'
```

the first asks claude code, without using any of the limit; `all models` in place of `Current session` is the week's. the second is how much of $20 of vercel's ai gateway credits is gone, with the key from your own shell. put your own amount in its label and command. it needs `jq`, which macos has.

a command prints a percentage and, if you like, when the limit resets: `42`, or `42 2027-01-01T00:00:00Z` (or epoch seconds or ms). a line of words with `42%` and `resets Dec 30 at 3am` in it works too. it runs in your home folder, in the shell your terminal tabs use, when you open osmium and every 5 minutes while it is open. it has 20 seconds. when one fails its bar keeps the last value until the reset, and `~/.osm/log.txt` says which it was. osmium keeps no keys. a change to the list shows within half a minute.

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
  permissions: 'auto' # your opencode's own rules, or `ask` or `bypass`
  effort: 'xhigh'
  model: 'codex/gpt-6-sol' # format is `provider/model`
  # or: 'claude/opus', 'vercel/deepseek/deepseek-v4.1-flash', 'opencode/deepseek-v4.1-flash-free'
  loop: 10 # minutes of quiet before an agent is woken to continue, or 0 for never
```
