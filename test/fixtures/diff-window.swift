// A window for test/diff-window.test.mjs: a date picker, a note and tabs, and a button for each thing that changes one of them.
import AppKit

final class Odd: NSView {
  var held = ["a": 1]
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .group }
  override func accessibilityLabel() -> String? { "Odd" }
  override func accessibilityValue() -> Any? { held }
}

final class Delegate: NSObject, NSApplicationDelegate {
  let window = NSWindow(contentRect: NSRect(x: 100, y: 200, width: 560, height: 420), styleMask: [.titled], backing: .buffered, defer: false)
  let picker = NSDatePicker(frame: NSRect(x: 20, y: 370, width: 220, height: 28))
  let note = NSTextView(frame: NSRect(x: 20, y: 280, width: 500, height: 70))
  let tabs = NSTabView(frame: NSRect(x: 20, y: 120, width: 500, height: 140))
  let odd = Odd(frame: NSRect(x: 300, y: 370, width: 60, height: 28))

  func applicationDidFinishLaunching(_: Notification) {
    let menu = NSMenu(), item = NSMenuItem(), sub = NSMenu(title: "Fixture")
    sub.addItem(withTitle: "Hide", action: #selector(NSApplication.hide(_:)), keyEquivalent: "")
    item.submenu = sub
    menu.addItem(item)
    NSApp.mainMenu = menu
    picker.datePickerElements = [.yearMonthDay]
    picker.dateValue = DateComponents(calendar: .current, year: 2027, month: 3, day: 4, hour: 9).date!
    picker.setAccessibilityLabel("Due")
    note.string = "milk and eggs"
    note.setAccessibilityLabel("Note")
    note.setSelectedRange(NSRange(location: 0, length: 0))
    for name in ["One", "Two"] { let t = NSTabViewItem(identifier: name); t.label = name; t.view = NSView(); tabs.addTabViewItem(t) }
    for v in [picker, note, tabs] as [NSView] { window.contentView!.addSubview(v) }
    for (i, (title, act)) in [("Next day", #selector(nextDay)), ("Second tab", #selector(secondTab)), ("Nothing", #selector(nothing)), ("Show odd", #selector(showOdd)), ("Change odd", #selector(changeOdd))].enumerated() {
      let b = NSButton(title: title, target: self, action: act)
      b.frame = NSRect(x: 10 + i * 108, y: 20, width: 106, height: 30)
      window.contentView!.addSubview(b)
    }
    window.title = "Fixture"
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(note)
    NSApp.activate(ignoringOtherApps: true)
    print("ready")
    fflush(stdout)
  }
  @objc func nextDay() { picker.dateValue = Calendar.current.date(byAdding: .day, value: 1, to: picker.dateValue)! }
  @objc func secondTab() { tabs.selectTabViewItem(at: 1) }
  @objc func nothing() {}
  @objc func showOdd() { window.contentView!.addSubview(odd) }
  @objc func changeOdd() { odd.held["a", default: 0] += 1 }
}

let delegate = Delegate()
NSApplication.shared.setActivationPolicy(.regular)
NSApplication.shared.delegate = delegate
NSApplication.shared.run()
