import SwiftUI
import Testing
import WebKit
@testable import Osmium

@MainActor struct SidebarTests {
    @Test func reorderingPreservesSelectionAndViewsAndChangesCycling() {
        let tabs = Tabs()
        let views = (0..<3).map { _ in WKWebView() }
        tabs.list = views.enumerated().map { i, view in
            Tab(id: "\(i)", type: .web, title: "\(i)", cwd: "/tmp", content: .web(view))
        }
        tabs.curId = "1"

        tabs.list.move(fromOffsets: [0], toOffset: 3)
        #expect(tabs.list.map(\.id) == ["1", "2", "0"])
        #expect(tabs.curId == "1")
        tabs.swap(off: -1)
        #expect(tabs.curId == "0")
        tabs.swap(off: 1)
        #expect(tabs.curId == "1")

        tabs.list.move(fromOffsets: [2], toOffset: 0)
        #expect(tabs.list.map(\.id) == ["0", "1", "2"])
        #expect(tabs.curId == "1")
        for (i, tab) in tabs.list.enumerated() {
            guard case .web(let view) = tab.content else { Issue.record("tab content changed"); return }
            #expect(view === views[i])
        }
    }
}
