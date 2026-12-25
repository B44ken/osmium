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

`opt m` pick the model for the current agent

`opt -` `opt +` font size for the current pane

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
