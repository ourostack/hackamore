// A window for test/diff-window.test.mjs: a date picker, a note, tabs, two tiles and things that fail to answer, and a button for each thing that changes one of them.
import AppKit

final class Odd: NSView {
  var held = ["a": 1]
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .group }
  override func accessibilityLabel() -> String? { "Odd" }
  override func accessibilityValue() -> Any? { held }
}

// Its value is the time of the read, as Calendar's month gives on macOS 26: nothing on the screen changes.
final class Clock: NSView {
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .group }
  override func accessibilityLabel() -> String? { "Clock" }
  override func accessibilityValue() -> Any? { Date() }
}

final class Tile: NSView {
  var picked = false, off = false
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .group }
  override func accessibilityLabel() -> String? { "Tile" }
  override func isAccessibilitySelected() -> Bool { picked }
  override func isAccessibilityEnabled() -> Bool { !off }
}

// An exception while answering reaches the reader as a plain failure (kAXErrorFailure) when it asks for that one thing,
// and as "no value" when it asks for many at once.
final class Broken: NSView {
  let fails: String
  var changed = false
  init(_ fails: String) { self.fails = fails; super.init(frame: NSRect(x: 460, y: 370, width: 40, height: 28)) }
  required init?(coder: NSCoder) { nil }
  func check(_ what: String) { if fails == what { NSException(name: .genericException, reason: "no \(what)").raise() } }
  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { fails == "Value" ? .disclosureTriangle : fails == "Title" ? .button : .group }
  override func accessibilityLabel() -> String? { fails == "Title" ? nil : fails }
  override func accessibilityValue() -> Any? { check("Value"); return fails == "Value" && changed ? 1 : 0 }
  override func accessibilityTitle() -> String? { check("Title"); return fails == "Title" ? (changed ? "After" : "Before") : nil }
  override func isAccessibilitySelected() -> Bool { check("Picked"); return fails == "Picked" && changed }
  override func accessibilityChildren() -> [Any]? { check("Children"); return fails == "Children" && changed ? [Tile()] : [] }
}

final class Delegate: NSObject, NSApplicationDelegate {
  let window = NSWindow(contentRect: NSRect(x: 100, y: 200, width: 560, height: 420), styleMask: [.titled], backing: .buffered, defer: false)
  let picker = NSDatePicker(frame: NSRect(x: 20, y: 370, width: 220, height: 28))
  let note = NSTextView(frame: NSRect(x: 20, y: 280, width: 500, height: 70))
  let tabs = NSTabView(frame: NSRect(x: 20, y: 120, width: 500, height: 140))
  let tiles = [Tile(frame: NSRect(x: 370, y: 370, width: 30, height: 28)), Tile(frame: NSRect(x: 410, y: 370, width: 30, height: 28))]
  var broken = ["Value", "Title", "Picked", "Children"].map { Broken($0) }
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
    tiles[0].picked = true
    for v in [picker, note, tabs, Clock(frame: NSRect(x: 250, y: 370, width: 40, height: 28))] + tiles as [NSView] { window.contentView!.addSubview(v) }
    for (i, (title, act)) in [("Next day", #selector(nextDay)), ("Second tab", #selector(secondTab)), ("Nothing", #selector(nothing)), ("Show odd", #selector(showOdd)), ("Change odd", #selector(changeOdd)), ("Pick tile", #selector(pickTile)), ("Disable tile", #selector(disableTile)), ("Move tile", #selector(moveTile)), ("Next broken", #selector(nextBroken)), ("Change broken", #selector(changeBroken))].enumerated() {
      let b = NSButton(title: title, target: self, action: act)
      b.frame = NSRect(x: 10 + i % 5 * 108, y: 20 + i / 5 * 36, width: 106, height: 30)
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
  @objc func pickTile() { tiles[0].picked = false; tiles[1].picked = true }
  @objc func disableTile() { tiles[1].off = true }
  @objc func moveTile() { tiles[1].frame.origin.y -= 4 }
  @objc func changeBroken() { broken.first?.changed.toggle() }
  @objc func nextBroken() {
    if let b = window.contentView!.subviews.last as? Broken { b.removeFromSuperview(); broken.removeFirst() }
    if let b = broken.first { window.contentView!.addSubview(b) }
  }
  @objc func showOdd() { window.contentView!.addSubview(odd) }
  @objc func changeOdd() { odd.held["a", default: 0] += 1 }
}

let delegate = Delegate()
NSApplication.shared.setActivationPolicy(.regular)
NSApplication.shared.delegate = delegate
NSApplication.shared.run()
