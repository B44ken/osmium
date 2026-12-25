# osmium

osmium is a nice minimalist shell & editor & stuff. agents use your subscription (claude or codex) through acp. currently, it supports mac and windows.

https://github.com/user-attachments/assets/45b2af43-8a52-429a-8e30-2b74f2397556

## install

```bash
curl $something | install.sh
```

## use it
**non-obivous shortcuts**

`opt t` new tab menu: then `t` terminal, `a` agent, `w` web, `e` editor (windows)

`opt r` (or double click in the sidebar) rename a tab (windows)

`opt [` `opt ]` switch tabs

`opt w` close the current tab (stops its agent or terminal)

`opt q` quit (cmd+q on mac: stops every agent and terminal, ends the server, closes the window)

`opt m` pick the model for the current agent

`opt -` `opt +` font size for the current pane

**closing and quitting**

closing a window, reloading, or losing the connection stops nothing: agents and terminals keep running, and the tabs are back with the next window. closing one tab (`opt w`) stops that tab's agent or terminal. quitting (`opt q`, `cmd+q` on mac) stops everything, ends the server, and closes the window; saved tabs stay on disk for the next start.

**from the terminal**

```bash
# new terminal
osm 

# new text editor
osm edit ~/.osm/osm.yaml

# new browser
osm web github.com
osm web ./index.html

# new agent
osm agent
```

**swarms**

every agent has a name, shown in the sidebar, and gets an `agent` tool (it may show up as `mcp__osmium__agent` or `osmium_agent`) to list, message, read, start, rename and end its peers across `claude`, `codex` and `opencode`. just ask: `start a codex agent and an opencode agent to review this, then compare notes`.

a message to a busy agent cuts in: yours joins the running turn, while ctrl+enter (cmd+enter on mac) waits for the turn to end instead. messages from other agents wait unless `interrupt` is true, which stops the turn and delivers right away. messaging a stopped agent reopens it.

**loops**

agents keep going until they say they are done. once a turn has ended and nothing has happened for `agent.loop` minutes (10), osmium asks the agent to continue any unfinished work that doesn't need an answer from you, and again after each quiet stretch.

an agent ends its own loop with the agent tool (`action: "end_loop"`) when nothing is left to do. you can end it too, with `loop ×` beside the message box, or by stopping a turn. the next message turns it back on. an agent that is working, waiting on your answer, or has a draft of yours in its box is left alone.

scripts can join in too (port 7224 in the mac app): one JSON endpoint, `POST /agents`. `from` is optional on `message` and `start`.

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

the osmium server keeps running on its own. closing the window, reloading or a phone turning its screen off stops nothing: terminals and agents keep going, and their tabs are there when a window opens again. `opt q` quits everything (agents, terminals and the server), the same as `osm stop`. while an agent is working, each kind that has a window open (desktop or phone) gets its tab in the background in that kind's newest window, with its parents, unless a window of that kind already shows it.

on windows `osm always on` starts the server at login without a window or a console, `osm always off` removes that, and `osm always` prints which it is. a small supervisor starts the server again if it crashes, waiting a second at first, doubling to a minute, and back to a second after a minute up; `osm stop` or quitting ends it cleanly. opening osmium on a server whose code is newer than the running one restarts it first, unless a window is open, an agent is working or looping or has messages or a question waiting, or a terminal is alive.

## from your phone


the app stays local on port 7222 with no password. for your phone, remote access opens a second port (7225) behind a password and puts a tunnel in front of it:

```bash
osm password        # set one: asked twice, never echoed. empty generates one and shows it once
osm remote on       # start the door and tunnel, wait for the address, print it with a QR code
osm remote          # is it on? which address?
osm devices         # devices signed in
osm devices rm 1    # sign one out and close its sockets at once
osm remote off      # stop the tunnel and the door
```

pick the tunnel in `~/.osm/osm.yaml`:

```yaml
remote:
  tunnel: 'quick' # cloudflared quick tunnel: no account, new address each start
  host: ''
```

`cloudflare` runs a named tunnel in your own domain (`osm remote token` saves its token without echoing it, and `host` is its address). `tailscale` runs `tailscale serve` to the door, reachable only from your own devices, and undoes it on off. `none` runs only the door, for a tunnel you already have. cloudflared is taken from PATH or downloaded to `~/.osm/bin` on the first `osm remote on`.

only the phone's install files (`/manifest.webmanifest`, `/sw.js`, the icons) load without signing in; nothing private does. changing the password signs every device out. while remote is on, the PC stays awake (the screen may still turn off).

**on a phone**

open osmium in chrome on android and pick `install app` (or `add to home screen`) from its menu. it then starts like any other app, and says so when it can't reach your pc.

| finger | does | or tap |
|---|---|---|
| drag right, from anywhere on the page | pulls the sidebar out. drag left puts it back | `≡` |
| swipe across the top bar | next or previous tab | its name, then `next` or `previous` |
| long press on a tab | rename or close it | its name in the top bar |
| pinch | text size, kept on this phone | its name, then `a−` or `a+` |
| long press on `send` | sends when the turn ends | `queue` |
| drag in a terminal | scrolls back | |

android's back closes whatever is open before it leaves. in the message box enter makes a new line, `+` attaches a picture from the camera or gallery, and the model's name opens the picker. terminals have a row of keys above the keyboard, where `ctrl` and `alt` hold for the next key.

a wide table keeps its own sideways scroll, and pages of other sites keep all of their touches, so there the top bar is the way out. distances and timings are at the top of `core/shell/gestures.ts`.

## from another computer

`osm connect user@host` runs `ssh -N -L` to the server there (port 7222; add `--port` for another), waits until it answers, opens a window on the local end of the tunnel, and ends ssh when that window closes. `osm connect https://address` opens a window on that address directly. the server accepts `localhost` and `127.0.0.1` on any port as long as the page's origin is its own, so a plain tunnel works too:

```bash
ssh -L 9000:127.0.0.1:7222 pc
# then open http://127.0.0.1:9000/ in a browser, or:
Osmium.exe --url http://127.0.0.1:9000/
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
  open: 'app' # or `browser` for your default browser (windows)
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
  loop: 10 # minutes of quiet before an agent is woken to continue, or 0 for never
```
