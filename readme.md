# osmium

osmium is a nice minimalist shell & editor & stuff: terminals, files, local pages and coding agents, each a tab in one quiet window. agents run on [opencode](https://opencode.ai) 2, with your claude plan, chatgpt account or any other provider you connect to it.

https://github.com/user-attachments/assets/45b2af43-8a52-429a-8e30-2b74f2397556

everything it does, in detail: [docs/about.md](docs/about.md)

## install

**mac**, with apple silicon and macos 26 or newer, in a terminal:

```bash
curl -fsSL osm.boratto.ca/install | bash
```

the app goes to `~/Applications`. it isn't signed by apple.

**windows**, in powershell, with [git](https://git-scm.com) installed. there is no finished app yet, so this sets up the source and builds the window:

```powershell
irm osm.boratto.ca/install.ps1 | iex
```

**linux**, x64 or arm64, uses the same command as the mac. osmium's own window needs [gtk 4 and webkitgtk 6](docs/about.md#linux); without them it opens in your browser. that window hasn't been tried on a real desktop yet, and on x64 not at all.

to update, run the same command again, then quit osmium and open it. [more on each system, and how to uninstall](docs/about.md#install)

## use it

open osmium from your apps, or run `osm term`. `opt` is `alt` on windows and linux.

| keys | does |
|---|---|
| hold `opt` | shows the sidebar |
| `opt t` | new tab: then `t` terminal, `a` agent, `w` web (local files), `e` editor |
| `opt [` `opt ]` | switch tabs |
| `opt r` | rename a tab |
| `opt w` | close a tab, and stop what is in it |
| `opt m` | pick the model for the current agent |
| `opt -` `opt +` | text size, for every tab of this kind |
| `opt q` | quit. agents and terminals stop, the tabs are kept |

from a terminal:

```bash
osm term
osm edit ~/.osm/osm.yaml # your settings
osm web notes.md         # or ./index.html, ./shot.png, ./part.step
osm web github.com       # sites open in your browser
osm agent
```

[every shortcut](docs/about.md#every-shortcut), [every command](docs/about.md#the-osm-command), [every setting](docs/about.md#settings), and [bars for your usage limits](docs/about.md#usage-limits)

**agents**

connect an account first:

```bash
osm opencode auth login
```

pick `claude-agent` for a claude plan, which also needs [claude code](https://claude.com/claude-code) signed in, or `openai` for chatgpt. if you don't have opencode 2, osmium downloads its own the first time an agent starts.

agents can start and message each other, whatever model they run. just ask: `start a codex agent and a deepseek agent to review this, then compare notes`. they keep going until they say they are done; `loop ×` beside the message box ends that. [more on agents](docs/about.md#agents)

## from your phone

```bash
osm remote on            # asks for a password, then prints the address and a qr code
osm remote register NAME # for an address that stays: osm.boratto.ca/remote/NAME
```

whoever has the password can do what you can on your computer, so make it a long one. [more on remote access](docs/about.md#remote-access)

## from source

you need git and [bun](https://bun.sh) 1.4 or newer. a mac also needs apple's command line tools, and linux [a few packages](docs/about.md#from-source) for the window.

```bash
git clone https://github.com/B44ken/osmium.git
cd osmium
bun install --frozen-lockfile
mkdir -p ~/.local/bin
ln -s "$PWD/osm" ~/.local/bin/osm # has to be on your PATH. on windows, put this folder there instead
osm term
```

the first `osm term` builds the window (on windows, `platform\win\build.ps1` does). quit and reopen osmium to run what you changed. `bun test` runs the tests.
