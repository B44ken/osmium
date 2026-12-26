import AppKit
import Darwin
import SwiftUI
import SwiftTerm

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    var onQuit: (() -> Void)?
    var onReopen: (() -> Void)?
    var onOpen: (([URL]) -> Void)?
    func application(_ application: NSApplication, open urls: [URL]) { onOpen?(urls) }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply { onQuit?(); return .terminateNow }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { if !flag { onReopen?() }; return true }
}

@MainActor
final class Osmium {
    var tabs = Tabs(), keyb = Keyboard(), pipe = Pipe()
    let appDelegate = AppDelegate()
    var window: GlassWindow!

    func openFiles(_ urls: [URL]) {
        window.makeKeyAndOrderFront(nil)   // cmd+w may have hidden it
        do { try osm(["edit"] + urls.map(\.path)) }
        catch { NSApp.presentError(error) }
    }

    @discardableResult func osm(_ args: [String], done: (@Sendable (Process) -> Void)? = nil) throws -> Process {
        let root = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let process = Process()
        process.executableURL = URL(filePath: Bundle.main.object(forInfoDictionaryKey: "OsmiumBunExecutable") as! String)
        process.arguments = [root.appending(path: "core/cmd/osm.ts").path] + args
        process.terminationHandler = done
        try process.run()
        return process
    }

    func readPipe() {
        guard let c = self.pipe.getOne(), c.cmd == "new" else { return }
        Task { await MainActor.run {
            guard !self.tabs.list.contains(where: { $0.id == c.id! }) else { return }
            self.newTab(type: TabType(rawValue: c.type!)!, path: c.path!, id: c.id!)
        }}
        Task { try? await Task.sleep(nanoseconds: UInt64(2e6)) }
    }

    func newTab(type: TabType, path: String, id: String) {
        let dir = type == .editor ? (path as NSString).deletingLastPathComponent : path
        let cwd = (dir as NSString).expandingTildeInPath   // zsh won't expand a literal "~" handed to it as a working directory
        let content: TabContent
        switch type {
        case .terminal: content = .makeTerm(cwd)
        case .web:      content = .makeWeb(path)
        case .agent:    content = .makeAgent(path, id: id)
        case .editor:   content = .makeEdit(path)
        }
        let opened = Date()
        let ready = {
            let ms = { (d: Date) in Int(Date().timeIntervalSince(d) * 1000) }
            print("term ready engine=\(cfg.term.engine) tab_ms=\(ms(opened)) launch_ms=\(ms(launchedAt))")
        }
        if case .terminal(let term) = content { term.processDelegate = self; term.onPainted = ready }
        if case .webterm(let term) = content {
            term.onPainted = ready
            term.onExit = { [weak self] in self?.removeTab(id) }
        }
        tabs.list.append(Tab(id: id, type: type, title: path, cwd: cwd, content: content))
        tabs.curId = id
    }

    func openFirstTerm() { newTab(type: .terminal, path: "~", id: UUID().uuidString) }

    func resumeChat(_ chat: PastChat) {
        if tabs.list.contains(where: { $0.id == chat.id }) { tabs.curId = chat.id; return }
        newTab(type: .agent, path: chat.cwd, id: chat.id)
    }

    // opt+/opt- resizes every tab of the current tab's type; agent panes redraw off the observable
    func bumpFont(_ delta: Double) {
        guard let type = tabs.cur?.type, type != .web else { return }
        Fonts.shared.bump(type, by: delta)
        let size = Fonts.shared.size(type)
        for tab in tabs.list where tab.type == type {
            switch tab.content {
            case .terminal(let t): t.font = NSFont(name: cfg.font.mono, size: size)!
            case .web(let w):      w.evaluateJavaScript("window.osmFont(\(size))")
            case .webterm(let w):  w.web.evaluateJavaScript("window.osmFont(\(size))")
            case .agent(let a):    a.web.evaluateJavaScript("window.osmFont(\(size))")
            }
        }
    }

    func closeTab() {
        guard let id = tabs.curId else { return }
        if case .agent(let agent) = tabs.cur?.content {
            Task {
                do { try await agent.close() }
                catch { NSApp.presentError(error) }
            }
        }
        removeTab(id)
    }

    func removeTab(_ id: String) {
        tabs.list.removeAll { $0.id == id }
        if !tabs.list.contains(where: { $0.id == tabs.curId }) { tabs.curId = tabs.list.last?.id }
    }

    // cmd+q: stop every agent and terminal and end the server, then the app exits
    func quitEverything() {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:7224/quit")!)
        request.httpMethod = "POST"
        let done = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: request) { _, _, _ in done.signal() }.resume()
        _ = done.wait(timeout: .now() + 2)
        for tab in tabs.list {
            if case .terminal(let t) = tab.content, let pid = t.process?.shellPid, pid > 0 { kill(pid, SIGTERM) }
        }
    }

    init() {
        setupMenu()
        window = GlassWindow(radius: 12)
        appDelegate.onQuit = { [weak self] in self?.quitEverything() }
        appDelegate.onReopen = { [weak self] in self?.window.makeKeyAndOrderFront(nil) }
        appDelegate.onOpen = { [weak self] in self?.openFiles($0) }
        NSApp.delegate = appDelegate
        window.host(ZStack {
            Viewer(tabs: tabs)
            Sidebar(tabs: tabs, keyboard: keyb,
                    onPick: { self.resumeChat($0) },
                    onOpen: { self.newTab(type: .editor, path: $0, id: UUID().uuidString) })
        })

        Thread { while true { self.readPipe() } }.start()

        keyb.on("opt t", { self.newTab(type: .terminal, path: self.tabs.cur.map { Files.cwd($0) } ?? "~", id: UUID().uuidString) })
        keyb.on("opt ]", { self.tabs.swap(off: 1) })
        keyb.on("opt [", { self.tabs.swap(off: -1) })
        keyb.on("opt w", { self.closeTab() })
        keyb.on("opt =", { self.bumpFont(1) })
        keyb.on("opt -", { self.bumpFont(-1) })

        // open with one terminal; CLI skips its inject on fresh spawn. a web terminal's pty lives in the
        // editor server, so that has to be up before the page loads
        if cfg.term.engine == "web" {
            try! osm(["serve"]) { p in
                precondition(p.terminationStatus == 0, "osm serve failed; see log.txt")
                Task { @MainActor in self.openFirstTerm() }
            }
        } else { openFirstTerm() }

        NSApp.activate(ignoringOtherApps: true)
    }
}

// ctrl+d (zsh EOF → process exits) fires processTerminated on the main queue (LocalProcess default).
extension Osmium: LocalProcessTerminalViewDelegate {
    nonisolated func processTerminated(source: TerminalView, exitCode: Int32?) {
        MainActor.assumeIsolated {
            tabs.list.removeAll { if case .terminal(let t) = $0.content { return t === source }; return false }
            if !tabs.list.contains(where: { $0.id == tabs.curId }) { tabs.curId = tabs.list.last?.id }
        }
    }
    nonisolated func sizeChanged(source: LocalProcessTerminalView, newCols: Int, newRows: Int) {}
    nonisolated func setTerminalTitle(source: LocalProcessTerminalView, title: String) {}
    nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
}
