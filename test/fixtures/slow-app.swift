// An app for test/diff-window.test.mjs that can be told, a line at a time on its standard input, to answer slowly, to fail to
// answer for one thing, or to change it. Each line is answered with "ok".
import AppKit

var slow = "none" // "menus" or "window"

// An element that says what it is told to. An exception while answering reaches the reader as a plain failure when it asks
// for that one thing, and as "no value" when it asks for many at once.
class Thing: NSAccessibilityElement {
  let role: NSAccessibility.Role
  var title: String?, desc: String?, value: Any?, on = true, kids: [Thing] = [], fails: Set<String> = []
  init(_ role: NSAccessibility.Role, title: String? = nil, desc: String? = nil, value: Any? = nil, kids: [Thing] = [], at frame: NSRect = .zero) {
    self.role = role; self.title = title; self.desc = desc; self.value = value; self.kids = kids
    super.init()
    setAccessibilityFrame(frame)
    for k in kids { k.setAccessibilityParent(self) }
  }
  func check(_ what: String) { if fails.contains(what) || fails.contains("all") { NSException(name: .genericException, reason: "no \(what)").raise() } }
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { role }
  override func accessibilityTitle() -> String? { check("title"); return title }
  override func accessibilityLabel() -> String? { check("desc"); return desc }
  override func accessibilityValue() -> Any? { check("value"); return value }
  override func isAccessibilityEnabled() -> Bool { check("enabled"); return on }
  override func accessibilityChildren() -> [Any]? { kids }
  override func accessibilityFrame() -> NSRect { check("frame"); return super.accessibilityFrame() }
  override func accessibilityPerformPress() -> Bool { true }
}

// It has no title. Asked for many things at once it answers quickly, and asked again for its title alone it takes its time.
final class Filler: Thing {
  let part: String
  var asked = Date.distantPast
  init(_ part: String, _ role: NSAccessibility.Role, at frame: NSRect = .zero) { self.part = part; super.init(role, at: frame) }
  override func accessibilityTitle() -> String? {
    if slow == part && Date().timeIntervalSince(asked) < 0.5 { Thread.sleep(forTimeInterval: 0.15) }
    asked = Date()
    return nil
  }
}

let closeItem = Thing(.menuItem, title: "Close")
let fileMenu = Thing(.menu, kids: [Thing(.menuItem, title: "New")] + (0..<10).map { _ in Filler("menus", .menuItem) } + [closeItem])
let bar = Thing(.menuBar, kids: [Thing(.menuBarItem, title: "File", kids: [fileMenu])])
let lost = ["one", "two"].map { Thing(.group, desc: $0) }
var focus: Any?

final class App: NSApplication {
  override func accessibilityMenuBar() -> Any? { bar }
  override func accessibilityAttributeValue(_ attribute: NSAccessibility.Attribute) -> Any? {
    if attribute.rawValue == "AXMenuBar" { return bar }
    if attribute == .focusedUIElement, let f = focus { return f }
    return super.accessibilityAttributeValue(attribute)
  }
  override func accessibilityApplicationFocusedUIElement() -> Any? { focus ?? super.accessibilityApplicationFocusedUIElement() }
  override var accessibilityFocusedUIElement: Any? { focus ?? super.accessibilityFocusedUIElement }
}

final class Box: NSView {
  var things: [Thing] = []
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .group }
  override func accessibilityChildren() -> [Any]? { things }
}

final class Delegate: NSObject, NSApplicationDelegate {
  let window = NSWindow(contentRect: NSRect(x: 100, y: 200, width: 560, height: 420), styleMask: [.titled], backing: .buffered, defer: false)
  let box = Box(frame: NSRect(x: 0, y: 0, width: 560, height: 300))
  var named: [String: Thing] = ["close": closeItem], dates: [String: NSDatePicker] = [:]

  func applicationDidFinishLaunching(_: Notification) {
    func at(_ k: Int) -> NSRect { NSRect(x: 110 + k % 10 * 50, y: 220 + k / 10 * 40, width: 40, height: 24) }
    named["icon"] = Thing(.button, desc: "Mute", at: at(10))
    named["button"] = Thing(.button, title: "Send", desc: "Send now", at: at(11))
    named["text"] = Thing(.textArea, desc: "Note", value: "milk", at: at(12))
    box.things = (0..<10).map { Filler("window", .group, at: at($0)) } + ["icon", "button", "text"].map { named[$0]! }
    for t in box.things { t.setAccessibilityParent(box) }
    window.contentView!.addSubview(box)
    for (k, name) in ["Start", "End"].enumerated() {
      let d = NSDatePicker(frame: NSRect(x: 20 + 260 * k, y: 370, width: 220, height: 28))
      d.datePickerElements = [.yearMonthDay]
      d.dateValue = DateComponents(calendar: .current, year: 2027, month: 3, day: 4 + k, hour: 9).date!
      d.setAccessibilityLabel(name)
      dates[name] = d
      window.contentView!.addSubview(d)
    }
    window.title = "Slow"
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    Thread.detachNewThread {
      while let line = readLine() {
        DispatchQueue.main.sync { self.obey(line.split(separator: " ").map(String.init)) }
        print("ok"); fflush(stdout)
      }
      exit(0)
    }
    print("ready"); fflush(stdout)
  }

  func obey(_ w: [String]) {
    switch w[0] {
    case "slow": slow = w[1]
    case "fail": named[w[1]]!.fails = w[2] == "none" ? [] : [w[2]]
    case "on", "off": named[w[1]]!.on = w[0] == "on"
    case "describe": named[w[1]]!.desc = w[2]
    case "focus":
      for t in lost { t.fails = ["all"] }
      focus = w[1] == "none" ? nil : lost[w[1] == "one" ? 0 : 1]
    case "date": dates[w[1]]!.dateValue = Calendar.current.date(byAdding: .day, value: 1, to: dates[w[1]]!.dateValue)!
    case "remove": dates[w[1]]!.removeFromSuperview()
    case "restore": window.contentView!.addSubview(dates[w[1]]!)
    default: fatalError("unknown command \(w)")
    }
  }
}

let delegate = Delegate()
let app = App.shared
app.setActivationPolicy(.regular)
app.delegate = delegate
app.run()
