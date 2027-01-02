import ApplicationServices
import Foundation

// Accessibility outline of a window: compact, indented text an agent can read and
// target. Each element costs one batched Accessibility round trip, web content is
// walked alongside the host app's own tree, and a scope or filter keeps both the
// walk and the result small.

enum SnapshotScope: String {
  /// The whole window.
  case window
  /// Every web view in the window.
  case web
  /// Web views docked beside the document, such as an Office task pane.
  case taskpane
  /// The container around the keyboard focus.
  case focused
  /// Sheets, dialogs and popovers, native or web.
  case dialog
}

struct SnapshotOptions: Equatable {
  var scope = SnapshotScope.window
  /// Levels of the printed outline, counting the top one.
  var depth = 80
  var limit = 1500
  /// Lowercased words that must all appear in an element.
  var terms: [String] = []
  var interactive = false

  init() {}
  init(_ params: Params) throws {
    if let raw = params["scope"] {
      guard let name = raw as? String, let scope = SnapshotScope(rawValue: name) else {
        throw Failure.invalid_command
      }
      self.scope = scope
    }
    if let raw = params["depth"] {
      guard let depth = raw as? Int else { throw Failure.invalid_command }
      self.depth = min(80, max(1, depth))
    }
    if let raw = params["limit"] {
      guard let limit = raw as? Int else { throw Failure.invalid_command }
      self.limit = min(1500, max(50, limit))
    }
    if let raw = params["query"] {
      guard let query = raw as? String, query.count <= 100 else { throw Failure.invalid_command }
      terms = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
    }
    if let raw = params["interactive"] {
      guard let interactive = raw as? Bool else { throw Failure.invalid_command }
      self.interactive = interactive
    }
  }
}

/// Everything the outline prints about one element, from a single read.
struct SnapshotNode<Element> {
  var role = ""
  var subrole = ""
  var title = ""
  var description = ""
  var value = ""
  var placeholder = ""
  var help = ""
  var rect: CGRect?
  /// Nil when the element does not say.
  var enabled: Bool?
  var focused = false
  var selected = false
  var domID = ""
  var domClasses: [String] = []
  var children: [Element] = []
}

protocol SnapshotSource: Sendable {
  associatedtype Element
  /// One round trip for an element's attributes and children; nil if it is gone.
  func node(_ element: Element) -> SnapshotNode<Element>?
  /// The on-screen part of a very large container, when the host exposes one.
  func visibleChildren(_ element: Element) -> [Element]
}

struct AXSource: SnapshotSource {
  private static let attributes =
    [
      kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
      kAXValueAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute,
      kAXFocusedAttribute, kAXSelectedAttribute, "AXPlaceholderValue", kAXHelpAttribute,
      kAXChildrenAttribute, "AXDOMIdentifier", "AXDOMClassList",
    ] as CFArray

  private static func text(_ value: AnyObject?) -> String {
    switch present(value) {
    case let string as String: return string
    case let attributed as NSAttributedString: return attributed.string
    case let number as NSNumber: return number.stringValue
    default: return ""
    }
  }
  func node(_ element: AXUIElement) -> SnapshotNode<AXUIElement>? {
    var raw: CFArray?
    guard
      AXUIElementCopyMultipleAttributeValues(
        element, Self.attributes, AXCopyMultipleAttributeOptions(rawValue: 0), &raw) == .success,
      let values = raw as? [AnyObject], values.count == 15
    else { return nil }
    var node = SnapshotNode<AXUIElement>()
    node.role = Self.text(values[0])
    node.subrole = Self.text(values[1])
    node.title = Self.text(values[2])
    node.description = Self.text(values[3])
    node.value = Self.text(values[4])
    node.rect = axRect(values[5], values[6])
    node.enabled = (present(values[7]) as? NSNumber)?.boolValue
    node.focused = (present(values[8]) as? NSNumber)?.boolValue ?? false
    node.selected = (present(values[9]) as? NSNumber)?.boolValue ?? false
    node.placeholder = Self.text(values[10])
    node.help = Self.text(values[11])
    node.children = present(values[12]) as? [AXUIElement] ?? []
    node.domID = Self.text(values[13])
    node.domClasses = present(values[14]) as? [String] ?? []
    return node
  }
  func visibleChildren(_ element: AXUIElement) -> [AXUIElement] {
    var visible: CFTypeRef?
    guard
      AXUIElementCopyAttributeValue(element, "AXVisibleChildren" as CFString, &visible) == .success
    else { return [] }
    return visible as? [AXUIElement] ?? []
  }
}

/// One printed element. `content` is its line without what every snapshot changes: the ref
/// and the position.
struct SnapshotEntry {
  var content: String
  var line: String
}

struct SnapshotOutline<Element> {
  var text: String
  var entries: [SnapshotEntry]
  var refs: [Element]
  var truncated: Bool
  var durationMs: Double
  var axCalls: Int
}

// MARK: Lines

enum SnapshotLine {
  // Unlabeled containers add depth and tokens but no information; their children
  // are listed in place.
  static let structuralRoles: Set<String> = [
    "", "AXGroup", "AXGenericElement", "AXUnknown", "AXSplitGroup", "AXScrollArea", "AXLayoutArea",
    "AXLayoutItem", "AXSplitter", "AXMatte",
  ]
  static let interactiveRoles: Set<String> = [
    "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton",
    "AXPopUpButton", "AXMenuButton", "AXComboBox", "AXSlider", "AXIncrementor",
    "AXDisclosureTriangle", "AXMenuItem", "AXMenuBarItem", "AXColorWell", "AXDateField",
  ]
  static let dialogSubroles: Set<String> = [
    "AXDialog", "AXSystemDialog", "AXApplicationDialog", "AXApplicationAlertDialog",
    "AXApplicationAlert",
  ]

  static func blank(_ value: String) -> Bool {
    value.trimmingCharacters(in: .whitespaces).isEmpty
  }
  static func short(_ role: String) -> String {
    role.hasPrefix("AX") ? String(role.dropFirst(2)) : role
  }
  static func quoted(_ raw: String, _ limit: Int) -> String {
    var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if value.count > limit { value = String(value.prefix(limit)) + "…" }
    return "\""
      + value.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
      .replacingOccurrences(of: "\n", with: "\\n").replacingOccurrences(of: "\r", with: "") + "\""
  }
  /// A DOM id or class that prints as one selector token; others are left out.
  static func token(_ raw: String) -> String? {
    guard !raw.isEmpty, raw.utf8.count <= 40 else { return nil }
    for scalar in raw.unicodeScalars {
      guard scalar.value > 0x20, scalar.value < 0x7f, scalar != "\"", scalar != "\\" else {
        return nil
      }
    }
    return raw
  }
  /// `#id.class.class`, at most four classes with the rest counted.
  static func selector<Element>(_ node: SnapshotNode<Element>) -> String {
    var text = token(node.domID).map { "#" + $0 } ?? ""
    let classes = node.domClasses.compactMap(token)
    for name in classes.prefix(4) { text += "." + name }
    if classes.count > 4 { text += ".+\(classes.count - 4)" }
    return text
  }
  static func name<Element>(_ node: SnapshotNode<Element>) -> String {
    [node.title, node.description, node.placeholder].first { !blank($0) } ?? node.help
  }
  static func value<Element>(_ node: SnapshotNode<Element>) -> String {
    let value = node.subrole == "AXSecureTextField" ? "" : node.value
    return value == name(node) ? "" : value
  }
  static func isStructural<Element>(_ node: SnapshotNode<Element>) -> Bool {
    structuralRoles.contains(node.role) && blank(name(node)) && value(node).isEmpty
  }
  static func isInteractive<Element>(_ node: SnapshotNode<Element>) -> Bool {
    node.focused || interactiveRoles.contains(node.role)
  }
  /// Text the `query` words are matched against, lowercased.
  static func haystack<Element>(_ node: SnapshotNode<Element>) -> String {
    ([short(node.role), short(node.subrole), name(node), value(node), "#" + node.domID]
      + node.domClasses.map { "." + $0 }).joined(separator: " ").lowercased()
  }
  /// The line between its `[eN]` ref and its position.
  static func text<Element>(_ node: SnapshotNode<Element>) -> String {
    let name = name(node)
    let value = value(node)
    var line = short(node.role)
    if !node.subrole.isEmpty, node.subrole != "AXUnknown" { line += ":" + short(node.subrole) }
    line += selector(node)
    if !name.isEmpty { line += " " + quoted(name, 160) }
    if node.subrole == "AXSecureTextField" {
      line += " = [secure]"
    } else if !value.isEmpty {
      line += " = " + quoted(value, 300)
    }
    var states: [String] = []
    if node.focused { states.append("focused") }
    if node.selected { states.append("selected") }
    if node.enabled == false { states.append("disabled") }
    if !states.isEmpty { line += " (" + states.joined(separator: ", ") + ")" }
    return line
  }
  /// Coordinates are normalized element centers in the window, directly usable as click x/y.
  static func place<Element>(_ node: SnapshotNode<Element>, in frame: CGRect) -> String {
    guard let rect = node.rect, rect.width > 0, rect.height > 0, frame.width > 0, frame.height > 0
    else { return "" }
    let x = min(1, max(0, (rect.midX - frame.minX) / frame.width))
    let y = min(1, max(0, (rect.midY - frame.minY) / frame.height))
    return String(
      format: " @%.3f,%.3f %.3fx%.3f", x, y, rect.width / frame.width, rect.height / frame.height)
  }
}

// MARK: Walk

private final class OutlineNode<Element> {
  let element: Element
  /// The printed line, or nil for a container listed only through its children.
  var line: String?
  var place = ""
  var children: [OutlineNode] = []
  /// Children beyond the per-container cap.
  var unlisted = 0
  /// Children left out by the depth option.
  var collapsed = 0
  var isRoot = false
  var isDocked = false
  init(_ element: Element) { self.element = element }
}

private final class OutlineTally: @unchecked Sendable {
  private let lock = NSLock()
  private(set) var calls = 0
  private(set) var truncated = false
  private(set) var docked = false
  func add(calls: Int, truncated: Bool) {
    lock.lock()
    self.calls += calls
    if truncated { self.truncated = true }
    lock.unlock()
  }
  func sawDocked() {
    lock.lock()
    docked = true
    lock.unlock()
  }
}

/// One thread's walk. The host app's tree and each web view are separate walkers,
/// because a web view answers from its own process and need not wait its turn.
private final class OutlineWalker<Source: SnapshotSource>: @unchecked Sendable {
  typealias Node = OutlineNode<Source.Element>
  struct Plan {
    let source: Source
    let frame: CGRect
    let options: SnapshotOptions
    let deadline: ContinuousClock.Instant
    let tally: OutlineTally
    let group: DispatchGroup
    let queue: DispatchQueue
  }
  /// Elements read by one walker; the time limit is what normally ends a walk.
  static var visitCap: Int { 20_000 }

  let plan: Plan
  let inWeb: Bool
  var calls = 0
  var visited = 0
  var listed = 0
  var truncated = false

  init(_ plan: Plan, inWeb: Bool) {
    self.plan = plan
    self.inWeb = inWeb
  }

  private func isScopeRoot(_ node: SnapshotNode<Source.Element>) -> Bool {
    switch plan.options.scope {
    case .window, .focused: return false
    case .web, .taskpane: return node.role == "AXWebArea"
    case .dialog:
      return node.role == "AXSheet" || node.role == "AXPopover"
        || SnapshotLine.dialogSubroles.contains(node.subrole)
    }
  }
  private func childList(_ element: Source.Element, _ node: SnapshotNode<Source.Element>) -> (
    list: ArraySlice<Source.Element>, total: Int
  ) {
    let total = node.children.count
    guard total > 300 else { return (node.children[...], total) }
    // Large grids and lists often expose only their visible portion here.
    calls += 1
    let visible = plan.source.visibleChildren(element)
    return ((visible.isEmpty ? node.children : visible).prefix(300), total)
  }

  /// `indent` is the printed nesting, `level` the real one.
  func visit(_ element: Source.Element, indent: Int, level: Int, emitting: Bool) -> Node? {
    if truncated { return nil }
    if listed >= plan.options.limit || visited >= Self.visitCap || ContinuousClock.now > plan.deadline {
      truncated = true
      return nil
    }
    calls += 1
    guard let raw = plan.source.node(element) else { return nil }
    visited += 1
    // Off-window subtrees (scrolled-out cells, collapsed panes) are skipped.
    if let rect = raw.rect, rect.width > 0, rect.height > 0, !rect.intersects(plan.frame) {
      return nil
    }
    let node = Node(element)
    var emitting = emitting
    var indent = indent
    if !emitting, isScopeRoot(raw) {
      emitting = true
      indent = 0
      node.isRoot = true
      if let rect = raw.rect, rect.width <= plan.frame.width * 0.65 {
        node.isDocked = true
        plan.tally.sawDocked()
      }
    }
    var childIndent = indent
    if emitting {
      var list = !SnapshotLine.isStructural(raw)
      if !plan.options.terms.isEmpty {
        let haystack = SnapshotLine.haystack(raw)
        list = plan.options.terms.allSatisfy { haystack.contains($0) }
      }
      if list, plan.options.interactive { list = SnapshotLine.isInteractive(raw) }
      if list {
        node.line = SnapshotLine.text(raw)
        node.place = SnapshotLine.place(raw, in: plan.frame)
        listed += 1
        childIndent += 1
      }
    }
    guard level < 80, !raw.children.isEmpty else { return node }
    if emitting, childIndent >= plan.options.depth {
      node.collapsed = raw.children.count
      return node
    }
    let (list, total) = childList(element, raw)
    if emitting { node.unlisted = total - list.count }
    if raw.role == "AXWebArea", !inWeb {
      let walker = OutlineWalker(plan, inWeb: true)
      let plan = plan
      plan.group.enter()
      plan.queue.async {
        for child in list {
          if let found = walker.visit(child, indent: childIndent, level: level + 1, emitting: emitting) {
            node.children.append(found)
          }
        }
        plan.tally.add(calls: walker.calls, truncated: walker.truncated)
        plan.group.leave()
      }
    } else {
      for child in list {
        if let found = visit(child, indent: childIndent, level: level + 1, emitting: emitting) {
          node.children.append(found)
        }
      }
    }
    return node
  }
}

private let outlineQueue = DispatchQueue(
  label: "deckhand.external.snapshot", qos: .userInitiated, attributes: .concurrent)

/// Walks from `root` and prints the outline. `rooted` false means only subtrees the
/// scope selects are printed; `note` and `calls` carry what finding the root cost.
func snapshotOutline<Source: SnapshotSource>(
  source: Source, root: Source.Element?, title: String, frame: CGRect, options: SnapshotOptions,
  rooted: Bool, note: String = "", calls: Int = 0, timeout: Duration = .seconds(3)
) -> SnapshotOutline<Source.Element> {
  let clock = ContinuousClock()
  let started = clock.now
  let tally = OutlineTally()
  let group = DispatchGroup()
  let walker = OutlineWalker<Source>(
    .init(
      source: source, frame: frame, options: options, deadline: started.advanced(by: timeout),
      tally: tally, group: group, queue: outlineQueue),
    inWeb: false)
  let tree = root.flatMap { walker.visit($0, indent: 0, level: 0, emitting: rooted) }
  // Web views finish on their own threads; merge only once every one is done.
  group.wait()
  tally.add(calls: walker.calls + calls, truncated: walker.truncated)

  // Refs are assigned here, in document order, whichever thread read the element.
  var refs: [Source.Element] = []
  var lines: [String] = []
  var entries: [SnapshotEntry] = []
  var budget = 120_000
  var truncated = tally.truncated
  let dockedOnly = options.scope == .taskpane && tally.docked
  func write(_ node: OutlineNode<Source.Element>, _ indent: Int, _ emitting: Bool) {
    if truncated && (refs.count >= options.limit || budget <= 0) { return }
    var emitting = emitting
    var indent = indent
    if node.isRoot {
      if dockedOnly, !node.isDocked { return }
      emitting = true
      indent = 0
    }
    var childIndent = indent
    if emitting, let content = node.line {
      if refs.count >= options.limit || budget <= 0 {
        truncated = true
        return
      }
      let margin = String(repeating: "  ", count: min(indent, 24))
      let more = node.collapsed > 0 ? " [+\(node.collapsed) children]" : ""
      let line = margin + "[e\(refs.count)] " + content + node.place + more
      refs.append(node.element)
      lines.append(line)
      entries.append(SnapshotEntry(content: margin + content + more, line: line))
      budget -= line.utf8.count + 1
      childIndent += 1
    }
    for child in node.children { write(child, childIndent, emitting) }
    if emitting, node.unlisted > 0, !truncated {
      lines.append(
        String(repeating: "  ", count: min(childIndent, 24))
          + "… \(node.unlisted) more children not listed")
    }
  }
  if let tree { write(tree, 0, rooted) }

  let elapsed = clock.now - started
  let durationMs =
    (Double(elapsed.components.seconds) * 1000
      + Double(elapsed.components.attoseconds) / 1_000_000_000_000_000)
  var header =
    "Accessibility snapshot of \(SnapshotLine.quoted(title, 200)) (\(Int(frame.width))×\(Int(frame.height)) pt), \(refs.count) elements in \(Int(durationMs.rounded())) ms (\(tally.calls) AX calls). "
    + "@x,y is the normalized element center for click/move/drag; [eN] refs work with press and click/move {ref} until the next snapshot."
  var filters: [String] = []
  if options.scope != .window { filters.append("scope \(options.scope.rawValue)") }
  if !options.terms.isEmpty { filters.append("query \(SnapshotLine.quoted(options.terms.joined(separator: " "), 100))") }
  if options.interactive { filters.append("interactive only") }
  if options.depth < 80 { filters.append("depth \(options.depth)") }
  if !filters.isEmpty { header += "\nShowing " + filters.joined(separator: ", ") + "." }
  if !note.isEmpty { header += "\n" + note }
  if options.scope == .taskpane, tree != nil, !tally.docked, !refs.isEmpty {
    header += "\nNo docked pane was found, so every web view is shown."
  }
  if refs.isEmpty, !truncated, note.isEmpty, !filters.isEmpty {
    header += "\nNothing in this window matches. Widen the scope or query."
  }
  if truncated {
    header +=
      "\nTruncated at the \(options.limit)-element, 3-second, or 120 KB limit. Snapshot a subtree with ref, or narrow with scope, query or depth, to see more."
  }
  return SnapshotOutline(
    text: ([header] + lines).joined(separator: "\n"), entries: entries, refs: refs,
    truncated: truncated, durationMs: durationMs, axCalls: tally.calls)
}

/// What appeared and disappeared between two outlines of the same part of a window. Moving
/// is not a change: one inserted row would otherwise report everything below it.
func snapshotDiff(from old: [SnapshotEntry], to new: [SnapshotEntry]) -> String {
  var remaining: [String: Int] = [:]
  for entry in old { remaining[entry.content, default: 0] += 1 }
  var added: [String] = []
  for entry in new {
    if let count = remaining[entry.content], count > 0 {
      remaining[entry.content] = count - 1
    } else {
      added.append("+ " + entry.line)
    }
  }
  // Of several that looked the same, the later ones are reported gone.
  var removed: [String] = []
  for entry in old.reversed() {
    if let count = remaining[entry.content], count > 0 {
      remaining[entry.content] = count - 1
      removed.append("- " + entry.content)
    }
  }
  // Refs count from the top, so what is not listed here may have a new one too.
  let renumbered =
    "Every [eN] ref was renumbered. Refs printed here are current; for any other element take a snapshot without diff."
  guard !added.isEmpty || !removed.isEmpty else { return "(no accessibility changes)" }
  return ([renumbered] + added + removed.reversed()).joined(separator: "\n")
}

// MARK: Focus scope

/// The container around the keyboard focus, if the focus is inside `window`.
/// Returns how many Accessibility calls the search made.
func focusedContainer(pid: pid_t, window: AXUIElement) -> (root: AXUIElement?, calls: Int) {
  var calls = 1
  var raw: CFTypeRef?
  guard
    AXUIElementCopyAttributeValue(
      AXUIElementCreateApplication(pid), kAXFocusedUIElementAttribute as CFString, &raw) == .success,
    let raw, CFGetTypeID(raw) == AXUIElementGetTypeID()
  else { return (nil, calls) }
  let focused = raw as! AXUIElement
  calls += 1
  var owner: CFTypeRef?
  guard AXUIElementCopyAttributeValue(focused, kAXWindowAttribute as CFString, &owner) == .success,
    let owner, CFEqual(owner, window)
  else { return (CFEqual(focused, window) ? window : nil, calls) }
  let containers: Set<String> = [
    "AXWebArea", "AXSheet", "AXToolbar", "AXTabGroup", "AXTable", "AXOutline", "AXList",
    "AXPopover", "AXMenu", "AXMenuBar", "AXDrawer", "AXBrowser", "AXGrid",
  ]
  let attributes = [kAXRoleAttribute, kAXSubroleAttribute, kAXParentAttribute] as CFArray
  var current = focused
  var parentOfFocus: AXUIElement?
  for step in 0..<7 {
    calls += 1
    var values: CFArray?
    guard
      AXUIElementCopyMultipleAttributeValues(
        current, attributes, AXCopyMultipleAttributeOptions(rawValue: 0), &values) == .success,
      let list = values as? [AnyObject], list.count == 3
    else { break }
    let role = present(list[0]) as? String ?? ""
    let subrole = present(list[1]) as? String ?? ""
    if containers.contains(role) || subrole.hasPrefix("AXLandmark")
      || SnapshotLine.dialogSubroles.contains(subrole)
    {
      return (current, calls)
    }
    guard let parent = present(list[2]), CFGetTypeID(parent) == AXUIElementGetTypeID(),
      !CFEqual(parent, window)
    else { break }
    let next = parent as! AXUIElement
    if step == 0 { parentOfFocus = next }
    current = next
  }
  // No landmark nearby: the focused element with its siblings.
  return (parentOfFocus ?? focused, calls)
}
