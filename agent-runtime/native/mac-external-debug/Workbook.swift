import AppKit
import Foundation

// Reads and edits open workbooks through Excel's own scripting interface, with no
// add-in. Values travel as typed Apple Event data and are never placed in script source.
//
// Three behaviours of Excel for Mac shape this file:
// - A bulk read of `value` over a block that holds an error cell can terminate Excel, so
//   values are always read through ISERROR, evaluated inside Excel.
// - A sheet or workbook that does not exist resolves to the active one, so every
//   operation first checks where its range actually landed.
// - Excel drops a formula it cannot parse without reporting it. Callers read back.

struct ExcelFailure: Error {
  let code: String
  let detail: String
}

typealias Descriptor = NSAppleEventDescriptor

func fourCharCode(_ text: String) -> UInt32 { text.utf8.reduce(0) { $0 << 8 | UInt32($1) } }

/// Where a range landed, parsed from Excel's external address.
struct ExcelPlace: Equatable {
  let book: String
  let sheet: String
  let address: String

  init?(external text: String) {
    guard let bang = text.lastIndex(of: "!") else { return nil }
    var owner = String(text[..<bang])
    if owner.count >= 2, owner.hasPrefix("'"), owner.hasSuffix("'") {
      owner = owner.dropFirst().dropLast().replacingOccurrences(of: "''", with: "'")
    }
    guard let open = owner.firstIndex(of: "["), let close = owner.lastIndex(of: "]"), open < close
    else { return nil }
    book = String(owner[owner.index(after: open)..<close])
    sheet = String(owner[owner.index(after: close)...])
    address = text[text.index(after: bang)...].replacingOccurrences(of: "$", with: "")
  }

  func isIn(book: String, sheet: String) -> Bool {
    self.book.compare(book, options: .caseInsensitive) == .orderedSame
      && self.sheet.compare(sheet, options: .caseInsensitive) == .orderedSame
  }
}

/// Marks an error inside an evaluated block. A private-use character no cell should hold.
let excelErrorMark = "\u{E000}"
/// Marks a cell that holds nothing, which otherwise evaluates to zero.
let excelBlankMark = "\u{E001}"
/// Excel refuses a longer expression.
let excelEvaluateLimit = 255

func excelReference(book: String, sheet: String, address: String) -> String {
  let owner = "[\(book)]\(sheet)".replacingOccurrences(of: "'", with: "''")
  return "'\(owner)'!\(address)"
}

func excelGuardedExpression(
  book: String, sheet: String, address: String, blanks: Bool = false
) -> String? {
  // Not IFERROR: evaluating it adds a hidden name to the workbook and marks it changed.
  let block = excelReference(book: book, sheet: sheet, address: address)
  // The plus makes one cell answer with its value. Without it the answer is a reference, which
  // Excel cannot return unless the sheet is on screen.
  let value = blanks ? "IF(ISBLANK(\(block)),\"\(excelBlankMark)\",+\(block))" : "+\(block)"
  let text = "IF(ISERROR(\(block)),\"\(excelErrorMark)\",\(value))"
  return text.utf16.count <= excelEvaluateLimit ? text : nil
}

/// A range's cells as rows, whichever of a scalar, a row or a block Excel answered with.
func excelRows(_ value: Descriptor?, rows: Int, columns: Int) -> [[Descriptor?]] {
  let list = fourCharCode("list")
  func items(_ value: Descriptor) -> [Descriptor?] {
    value.numberOfItems < 1 ? [] : (1...value.numberOfItems).map { value.atIndex($0) }
  }
  guard let value else { return [] }
  guard value.descriptorType == list else { return [[value]] }
  let outer = items(value)
  if outer.first??.descriptorType == list { return outer.map { $0.map(items) ?? [] } }
  return rows == 1 || columns > 1 ? [outer] : outer.map { [$0] }
}

func excelScalar(_ value: Descriptor?) -> Any {
  guard let value else { return NSNull() }
  switch value.descriptorType {
  case fourCharCode("true"): return true
  case fourCharCode("fals"): return false
  case fourCharCode("bool"): return value.booleanValue
  case fourCharCode("doub"), fourCharCode("long"), fourCharCode("shor"), fourCharCode("comp"),
    fourCharCode("sing"):
    let number = value.doubleValue
    return number.isFinite ? number : NSNull()
  case fourCharCode("utxt"), fourCharCode("TEXT"), fourCharCode("utf8"):
    return value.stringValue ?? ""
  default: return NSNull()
  }
}

/// Combines the parts of a read into what each cell holds: typed values with errors by
/// name, and formulas that can be written back unchanged. Without text, blanks must be marked.
func excelMergeCells(values: [[Any]]?, formulas: [[String]], text: [[String]]?)
  -> (values: [[Any]], formulas: [[String]])
{
  var merged: [[Any]] = []
  var written: [[String]] = []
  merged.reserveCapacity(formulas.count)
  written.reserveCapacity(formulas.count)
  for (r, row) in formulas.enumerated() {
    var valueRow: [Any] = []
    var formulaRow: [String] = []
    for (c, formula) in row.enumerated() {
      let shown = text.flatMap { r < $0.count && c < $0[r].count ? $0[r][c] : nil } ?? ""
      var value: Any = NSNull()
      var isError = false
      if let values, r < values.count, c < values[r].count {
        value = values[r][c]
      } else if !shown.isEmpty {
        value = shown
      }
      if value as? String == excelBlankMark {
        value = NSNull()
      } else if value as? String == excelErrorMark {
        // A narrow column shows an error as hashes; it is still an error.
        let named = shown.hasPrefix("#") && shown.contains { $0 != "#" }
        value = named ? shown : "#ERROR!"
        isError = true
      } else if text != nil, formula.isEmpty, shown.isEmpty {
        // Evaluating an empty cell yields zero. Nothing stored means nothing here, unless
        // it is part of a spilled result, which always shows something.
        value = NSNull()
      }
      // Text that only looks like a formula or an error keeps the apostrophe that made it text.
      let literal = (formula.hasPrefix("=") || formula.hasPrefix("#"))
        && !isError && value as? String == formula
      formulaRow.append(literal ? "'" + formula : formula)
      valueRow.append(value)
    }
    merged.append(valueRow)
    written.append(formulaRow)
  }
  return (merged, written)
}

final class ExcelBridge: @unchecked Sendable {
  static let bundleID = "com.microsoft.Excel"
  static let maximumCells = 60_000
  static let maximumReply = 48_000_000
  /// Every event runs here, in order: a check and the edit it guards are never interleaved.
  private let queue = DispatchQueue(label: "cinderdeck.excel", qos: .userInitiated)
  /// When Excel last answered. Only touched on the queue.
  private var answered = Date.distantPast
  /// The request being served. One request is several events, and none may start once its
  /// caller has been told that it timed out. Only touched on the queue.
  private var current = Params()

  private enum Code {
    static let workbook = "X141"
    static let sheet = "XwSH"
    static let range = "X117"
    static let formula = "2122"
    static let text = "XRgt"
    static let numberFormat = "1593"
  }

  func call(_ method: String, _ params: Params) async throws -> Reply {
    try await withCheckedThrowingContinuation { continuation in
      queue.async { continuation.resume(with: Result { try self.run(method, params) }) }
    }
  }

  // MARK: Events

  private func process() throws -> Descriptor {
    if let app = NSRunningApplication.runningApplications(withBundleIdentifier: Self.bundleID)
      .first(where: { !$0.isTerminated })
    {
      excel = Self.executable(app.processIdentifier).map { (app.processIdentifier, $0) }
      return Descriptor(processIdentifier: app.processIdentifier)
    }
    // The list of running apps is now and then empty for a moment. Giving up then would leave
    // an edit half taken back, so ask the system about the process that answered last.
    if let excel, Self.executable(excel.pid) == excel.path {
      return Descriptor(processIdentifier: excel.pid)
    }
    throw ExcelFailure(code: "app_missing", detail: "Microsoft Excel is not running.")
  }
  private var excel: (pid: pid_t, path: String)?
  private static func executable(_ pid: pid_t) -> String? {
    var buffer = [CChar](repeating: 0, count: 4096)
    return proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 ? String(cString: buffer) : nil
  }

  @discardableResult
  private func send(
    _ suite: String, _ event: String, _ direct: Descriptor?,
    _ parameters: [(String, Descriptor)] = [], timeout: TimeInterval = 20
  ) throws -> Descriptor? {
    let message = Descriptor(
      eventClass: fourCharCode(suite), eventID: fourCharCode(event),
      targetDescriptor: try process(), returnID: -1, transactionID: 0)
    if let direct { message.setParam(direct, forKeyword: fourCharCode("----")) }
    for (key, value) in parameters { message.setParam(value, forKeyword: fourCharCode(key)) }
    try current.checkDeadline()
    let left = current.double("deadline").map { ($0 - epochMilliseconds()) / 1_000 } ?? timeout
    let reply: Descriptor
    do {
      reply = try message.sendEvent(
        options: [.waitForReply, .neverInteract], timeout: max(0.1, min(timeout, left)))
    } catch {
      throw Self.failure((error as NSError).code, nil)
    }
    if let number = reply.paramDescriptor(forKeyword: fourCharCode("errn"))?.int32Value, number != 0
    {
      throw Self.failure(
        Int(number), reply.paramDescriptor(forKeyword: fourCharCode("errs"))?.stringValue)
    }
    return reply.paramDescriptor(forKeyword: fourCharCode("----"))
  }

  static func failure(_ number: Int, _ message: String?) -> ExcelFailure {
    switch number {
    case -1743, -1744:
      return ExcelFailure(
        code: "automation_permission",
        detail: "Allow control of Microsoft Excel in System Settings > Privacy & Security > Automation.")
    case -600, -609:
      return ExcelFailure(code: "disconnected", detail: "Microsoft Excel quit or is not running.")
    case -1712:
      return ExcelFailure(
        code: "timeout",
        detail:
          "Excel did not answer. It may be showing a dialog or editing a cell; finish that in Excel and retry."
      )
    case -1728, -1719:
      return ExcelFailure(
        code: "target_missing", detail: message ?? "That workbook, sheet or range does not exist.")
    default:
      return ExcelFailure(
        code: "invalid_command",
        detail: "Excel refused the request (\(number))\(message.map { ": \($0)" } ?? "").")
    }
  }

  private func specifier(_ type: String, _ form: String, _ key: Descriptor, _ owner: Descriptor)
    -> Descriptor
  {
    let record = Descriptor.record()
    record.setDescriptor(
      Descriptor(typeCode: fourCharCode(type)), forKeyword: fourCharCode("want"))
    record.setDescriptor(
      Descriptor(enumCode: fourCharCode(form)), forKeyword: fourCharCode("form"))
    record.setDescriptor(key, forKeyword: fourCharCode("seld"))
    record.setDescriptor(owner, forKeyword: fourCharCode("from"))
    return record.coerce(toDescriptorType: fourCharCode("obj ")) ?? record
  }
  private func property(_ code: String, _ owner: Descriptor) -> Descriptor {
    specifier("prop", "prop", Descriptor(typeCode: fourCharCode(code)), owner)
  }
  private func named(_ type: String, _ name: String, _ owner: Descriptor) -> Descriptor {
    specifier(type, "name", Descriptor(string: name), owner)
  }
  private func every(_ type: String, _ owner: Descriptor) -> Descriptor {
    let all = withUnsafeBytes(of: fourCharCode("all ")) { Data($0) }
    return specifier(
      type, "indx",
      Descriptor(descriptorType: fourCharCode("abso"), data: all) ?? Descriptor.null(), owner)
  }
  private func get(_ object: Descriptor) throws -> Descriptor? { try send("core", "getd", object) }
  private func set(_ object: Descriptor, _ value: Descriptor, timeout: TimeInterval = 20) throws {
    try send("core", "setd", object, [("data", value)], timeout: timeout)
  }
  private func strings(_ value: Descriptor?) -> [String] {
    guard let value else { return [] }
    if value.descriptorType != fourCharCode("list") { return value.stringValue.map { [$0] } ?? [] }
    return value.numberOfItems < 1
      ? [] : (1...value.numberOfItems).map { value.atIndex($0)?.stringValue ?? "" }
  }

  /// One property of every item, in one event. Nulls when Excel answers with another count.
  private func column(_ code: String, of items: Descriptor, count: Int) -> [Any] {
    let value = try? get(property(code, items))
    if count == 1, let value, value.descriptorType != fourCharCode("list") {
      return [excelScalar(value)]
    }
    guard let value, value.numberOfItems == count else {
      return Array(repeating: NSNull(), count: count)
    }
    return (1...max(1, count)).map { excelScalar(value.atIndex($0)) }
  }

  // MARK: Targets

  private func place(of range: Descriptor) throws -> ExcelPlace? {
    try send("sTBL", "1515", range, [("5123", Descriptor(boolean: true))])?.stringValue
      .flatMap(ExcelPlace.init(external:))
  }
  private func names(_ params: Params) throws -> (book: String, sheet: String) {
    guard let book = params.string("book"), !book.isEmpty, let sheet = params.string("sheet"),
      !sheet.isEmpty
    else { throw ExcelFailure(code: "invalid_command", detail: "book and sheet are required.") }
    return (book, sheet)
  }
  private func worksheet(_ book: String, _ sheet: String) -> Descriptor {
    named(Code.sheet, sheet, named(Code.workbook, book, Descriptor.null()))
  }
  /// The range, after Excel confirms that it is in the workbook and sheet that were asked for.
  private func target(_ params: Params) throws -> (range: Descriptor, place: ExcelPlace) {
    let (book, sheet) = try names(params)
    guard let address = params.string("address"), address.utf8.count <= 60,
      address.range(
        of: "^\\$?[A-Za-z]{0,3}\\$?[0-9]{0,7}(:\\$?[A-Za-z]{0,3}\\$?[0-9]{0,7})?$",
        options: .regularExpression) != nil
    else { throw ExcelFailure(code: "invalid_command", detail: "address must be one A1 range.") }
    let range = named(Code.range, address, worksheet(book, sheet))
    guard let place = try place(of: range), place.isIn(book: book, sheet: sheet) else {
      throw ExcelFailure(
        code: "target_missing", detail: "No open workbook \"\(book)\" has a sheet \"\(sheet)\".")
    }
    return (range, place)
  }
  private func requireSheet(_ book: String, _ sheet: String) throws -> Descriptor {
    let object = worksheet(book, sheet)
    guard let place = try place(of: named(Code.range, "A1", object)),
      place.isIn(book: book, sheet: sheet)
    else {
      throw ExcelFailure(
        code: "target_missing", detail: "No open workbook \"\(book)\" has a sheet \"\(sheet)\".")
    }
    return object
  }

  // MARK: Commands

  private func run(_ method: String, _ params: Params) throws -> Reply {
    current = params
    defer { current = Params() }
    if method == "Excel.permission" {
      return .json(permission(prompt: params.bool("prompt") == true))
    }
    // Excel answers nothing while a dialog is open or a cell is being edited. Ask something
    // trivial first, so that is known in seconds rather than after every event times out.
    if Date().timeIntervalSince(answered) > 2 {
      _ = try send("core", "getd", property("pnam", Descriptor.null()), timeout: 3)
    }
    do {
      let reply = try perform(method, params)
      answered = Date()
      return reply
    } catch let failure as ExcelFailure where failure.code == "timeout" {
      answered = .distantPast
      guard Self.changing.contains(method) else { throw failure }
      // Excel keeps an event it has not got to, and may still carry it out.
      throw ExcelFailure(
        code: "timeout",
        detail: "\(failure.detail) The change may still happen; read the range before retrying.")
    }
  }

  private static let changing: Set<String> = [
    "Excel.write", "Excel.format", "Excel.name", "Excel.chart", "Excel.shift",
    "Excel.sheet",
  ]

  private func perform(_ method: String, _ params: Params) throws -> Reply {
    switch method {
    case "Excel.books": return .json(try books())
    case "Excel.sheets": return .json(try sheets(params))
    case "Excel.names": return .json(try definedNames(params))
    case "Excel.selection": return .json(try selection())
    case "Excel.read": return try read(params)
    case "Excel.write": return .json(try write(params))
    case "Excel.format": return .json(try format(params))
    case "Excel.style":
      // One entry per cell: far more than fits on a line of the protocol.
      guard let payload = jsonLine(try style(params)) else { throw Failure.unavailable }
      return .binary(["binary": payload.count, "encoding": "json"], payload)
    case "Excel.errors": return .json(try errors(params))
    case "Excel.name": return .json(try defineName(params))
    case "Excel.chart": return .json(try chart(params))
    case "Excel.shift": return .json(try shift(params))
    case "Excel.sheet": return .json(try changeSheet(params))
    case "Excel.select": return .json(try select(params))
    case "Excel.calculate":
      try send("smXL", "1338", nil, timeout: 60)
      return .json(["calculated": true])
    default: throw Failure.invalid_command
    }
  }

  /// Never prompts unless asked, and never launches Excel.
  private func permission(prompt: Bool) -> [String: Any] {
    guard let target = try? process() else { return ["running": false, "automation": "unknown"] }
    let status = AEDeterminePermissionToAutomateTarget(
      target.aeDesc, typeWildCard, typeWildCard, prompt)
    let automation: String
    switch status {
    case noErr: automation = "granted"
    case OSStatus(errAEEventNotPermitted): automation = "denied"
    case -1744: automation = "undetermined"
    default: automation = "unknown"
    }
    return ["running": true, "automation": automation]
  }

  private func books() throws -> [String: Any] {
    let root = Descriptor.null()
    let names = strings(try get(property("pnam", every(Code.workbook, root))))
    let active = try? get(property("pnam", property("1172", root)))?.stringValue
    let sheet = try? get(property("pnam", property("1107", root)))?.stringValue
    let all = every(Code.workbook, root)
    let paths = column("1773", of: all, count: names.count)
    let saved = column("1842", of: all, count: names.count)
    let locked = column("1830", of: all, count: names.count)
    let books = names.indices.prefix(50).map { index -> [String: Any] in
      [
        "name": names[index], "path": paths[index], "saved": saved[index],
        "readOnly": locked[index],
      ]
    }
    return [
      "books": Array(books), "activeBook": active ?? NSNull(), "activeSheet": sheet ?? NSNull(),
      // Values are then only as fresh as the last time the user recalculated.
      "manual": (try? get(property("1208", root)))?.enumCodeValue == Self.manualCalculation,
    ]
  }

  private func sheets(_ params: Params) throws -> [String: Any] {
    guard let book = params.string("book") else { throw Failure.invalid_command }
    let workbook = named(Code.workbook, book, Descriptor.null())
    let all = every(Code.sheet, workbook)
    let names = strings(try get(property("pnam", all)))
    guard let first = names.first else {
      throw ExcelFailure(code: "target_missing", detail: "\"\(book)\" is not an open workbook.")
    }
    _ = try requireSheet(book, first)
    let locked = column("1656", of: all, count: names.count)
    let shown = try? get(property("pvis", all))
    let listed = shown?.numberOfItems == names.count
    let sheets = try names.indices.prefix(200).map { index -> [String: Any] in
      let name = names[index]
      let used = try place(of: property("1756", named(Code.sheet, name, workbook)))
      let state = (listed ? shown?.atIndex(index + 1) : names.count == 1 ? shown : nil)?.enumCodeValue
      return [
        "name": name,
        "used": used.map { $0.isIn(book: book, sheet: name) ? $0.address : "" } ?? "",
        "visible": state != 0x0271_0000 && state != 0x0271_0002,
        "protected": locked[index] as? Bool ?? false,
      ]
    }
    return ["sheets": Array(sheets), "total": names.count]
  }

  private func definedNames(_ params: Params) throws -> [String: Any] {
    guard let book = params.string("book") else { throw Failure.invalid_command }
    let workbook = named(Code.workbook, book, Descriptor.null())
    let all = every("X220", workbook)
    let names = (try? strings(get(property("pnam", all)))) ?? []
    let references = (try? strings(get(property("DPVu", all)))) ?? []
    guard names.count == references.count else { return ["names": [], "complete": false] }
    return [
      "names": zip(names, references).prefix(2000).map { ["name": $0, "refersTo": $1] },
      "complete": names.count <= 2000,
    ]
  }

  private func selection() throws -> [String: Any] {
    guard let place = try place(of: property("sele", Descriptor.null())) else {
      return ["book": NSNull(), "sheet": NSNull(), "address": NSNull()]
    }
    return ["book": place.book, "sheet": place.sheet, "address": place.address]
  }

  private func read(_ params: Params) throws -> Reply {
    let (range, place) = try target(params)
    let rows = params.int("rows") ?? 0
    let columns = params.int("columns") ?? 0
    guard rows > 0, columns > 0, rows <= Self.maximumCells, columns <= 16_384,
      rows * columns <= Self.maximumCells
    else {
      throw ExcelFailure(
        code: "too_large", detail: "Read at most \(Self.maximumCells) cells at a time.")
    }
    func block(_ code: String) throws -> [[String]] {
      excelRows(try get(property(code, range)), rows: rows, columns: columns).map {
        $0.map { $0?.stringValue ?? "" }
      }
    }
    let formulas = try block(Code.formula)
    guard formulas.count == rows, formulas.allSatisfy({ $0.count == columns }) else {
      // One cell at the limit of 32,767 characters does this to the whole block.
      throw ExcelFailure(code: "too_large", detail: "Excel returned a block of another size.")
    }
    // What cells display takes Excel as long as what they hold, and is only needed by those who
    // ask for it, to name errors, and where blanks cannot be marked.
    func expression(blanks: Bool) -> String? {
      excelGuardedExpression(
        book: place.book, sheet: place.sheet, address: place.address, blanks: blanks)
    }
    let marked = params.bool("text") == true ? nil : expression(blanks: true)
    var text = marked == nil ? try block(Code.text) : nil
    var values: [[Any]]?
    if let expression = marked ?? expression(blanks: false) {
      values = excelRows(
        try send("smXL", "2435", nil, [("pnam", Descriptor(string: expression))]),
        rows: rows, columns: columns
      ).map { $0.map(excelScalar) }
    }
    if text == nil, values?.contains(where: { $0.contains { $0 as? String == excelErrorMark } }) == true {
      text = try block(Code.text)
    }
    let merged = excelMergeCells(values: values, formulas: formulas, text: text)
    var result: [String: Any] = ["values": merged.values, "formulas": merged.formulas]
    if params.bool("text") == true { result["text"] = text ?? [] }
    // Names too long for Excel to evaluate: values are then what the cells display.
    if values == nil { result["displayed"] = true }
    guard let payload = jsonLine(result) else { throw Failure.unavailable }
    // The other side takes a longer reply for a broken stream and drops the helper.
    guard payload.count <= Self.maximumReply else {
      throw ExcelFailure(code: "too_large", detail: "Those cells hold too much text to read at once.")
    }
    return .binary(
      [
        "binary": payload.count, "encoding": "json", "book": place.book, "sheet": place.sheet,
        "address": place.address,
      ], payload)
  }

  private func write(_ params: Params) throws -> [String: Any] {
    guard let rows = params["rows"] as? [[Any]], let width = rows.first?.count, width > 0,
      rows.allSatisfy({ $0.count == width }), rows.count * width <= Self.maximumCells
    else { throw ExcelFailure(code: "invalid_command", detail: "rows must be a full block.") }
    let (range, place) = try target(params)
    let block = Descriptor.list()
    for (r, row) in rows.enumerated() {
      let line = Descriptor.list()
      for (c, value) in row.enumerated() {
        let item: Descriptor
        if let number = value as? NSNumber {
          item =
            CFGetTypeID(number) == CFBooleanGetTypeID()
            ? Descriptor(boolean: number.boolValue) : Descriptor(double: number.doubleValue)
        } else {
          item = Descriptor(string: value as? String ?? "")
        }
        line.insert(item, at: c + 1)
      }
      block.insert(line, at: r + 1)
    }
    try set(property(Code.formula, range), block, timeout: 60)
    return ["address": place.address]
  }

  private func color(_ value: String) throws -> Descriptor {
    guard value.range(of: "^#[0-9A-Fa-f]{6}$", options: .regularExpression) != nil,
      let number = UInt32(value.dropFirst(), radix: 16)
    else { throw ExcelFailure(code: "invalid_command", detail: "Colors are #RRGGBB.") }
    let list = Descriptor.list()
    for (index, shift) in [16, 8, 0].enumerated() {
      list.insert(Descriptor(int32: Int32(number >> UInt32(shift) & 255)), at: index + 1)
    }
    return list
  }

  private func format(_ params: Params) throws -> [String: Any] {
    let (range, place) = try target(params)
    let font = property("XftO", range)
    if let value = params.string("numberFormat") {
      try set(property(Code.numberFormat, range), Descriptor(string: value))
    }
    if let value = params.bool("bold") { try set(property("bold", font), Descriptor(boolean: value)) }
    if let value = params.bool("italic") {
      try set(property("ital", font), Descriptor(boolean: value))
    }
    if let value = params.string("color") { try set(property("colr", font), try color(value)) }
    if let value = params.string("fill") {
      let interior = property("XitO", range)
      if value == "none" {
        try set(property("1098", interior), Descriptor(enumCode: Self.noColor))
      } else {
        try set(property("colr", interior), try color(value))
      }
    }
    if let value = params.bool("wrap") { try set(property("1633", range), Descriptor(boolean: value)) }
    if let value = params.string("align") {
      guard let code = Self.alignments[value] else { throw Failure.invalid_command }
      try set(property("1575", range), Descriptor(enumCode: code))
    }
    if let value = params.double("columnWidth") {
      try set(property("1536", range), Descriptor(double: value))
    }
    if params.bool("autofit") == true { try send("sTBL", "1524", property("1553", range)) }
    return [
      "address": place.address,
      // Nil when the range mixes formats.
      "numberFormat": try get(property(Code.numberFormat, range))?.stringValue ?? NSNull(),
    ]
  }

  /// The formatting a change is about to replace, cell by cell in row order. Excel answers
  /// for a whole mixed range with an arbitrary value, so a range is never asked as one. A
  /// property is left out when reading it cell by cell would take too long.
  private func style(_ params: Params) throws -> [String: Any] {
    let (range, place) = try target(params)
    let sheet = worksheet(place.book, place.sheet)
    let count = (params.int("rows") ?? 0) * (params.int("columns") ?? 0)
    guard count > 0 else { throw Failure.invalid_command }
    let columns = params.int("columns") ?? 0
    /// A mixed range answers these with a missing value, so halve it until each part agrees.
    /// "Every cell of" would be one event, but reads the sheet on screen whatever it was given.
    func split(_ code: String, _ read: (Descriptor?) -> Any) throws -> [Any]? {
      guard let origin = Self.corner(place.address) else { return nil }
      var result = [Any](repeating: NSNull(), count: count)
      var left = params.int("reads") ?? Self.maximumStyleReads
      var parts = [(row: 0, column: 0, rows: count / columns, columns: columns)]
      while let part = parts.popLast() {
        if left == 0 { return nil }
        left -= 1
        let address = Self.block(
          origin.row + part.row, origin.column + part.column, part.rows, part.columns)
        let value = read(try get(property(code, named(Code.range, address, sheet))))
        if value is NSNull, part.rows * part.columns > 1 {
          if part.columns > 1 {
            let half = part.columns / 2
            parts.append((part.row, part.column, part.rows, half))
            parts.append((part.row, part.column + half, part.rows, part.columns - half))
          } else {
            let half = part.rows / 2
            parts.append((part.row, part.column, half, 1))
            parts.append((part.row + half, part.column, part.rows - half, 1))
          }
          continue
        }
        for row in part.row..<part.row + part.rows {
          for column in part.column..<part.column + part.columns {
            result[row * columns + column] = value
          }
        }
      }
      return result
    }
    /// Fonts, fills and wrapping are right only for one cell at a time.
    func single(_ read: (Descriptor) throws -> Any) throws -> [Any]? {
      guard count <= Self.maximumFontCells else { return nil }
      if count == 1 { return [try read(range)] }
      return try (1...count).map {
        try read(specifier("ccel", "indx", Descriptor(int32: Int32($0)), range))
      }
    }
    func hex(_ value: Descriptor?) -> Any {
      guard let value, value.numberOfItems == 3 else { return NSNull() }
      let parts = (1...3).map { Int(value.atIndex($0)?.int32Value ?? 0) & 255 }
      return String(format: "#%02X%02X%02X", parts[0], parts[1], parts[2])
    }
    var result: [String: Any] = [:]
    for name in params["props"] as? [String] ?? [] {
      switch name {
      case "numberFormat": result[name] = try split(Code.numberFormat) { excelScalar($0) }
      case "wrap": result[name] = try single { excelScalar(try get(property("1633", $0))) }
      case "align":
        result[name] = try split("1575") { value in
          (Self.alignments.first { $0.value == value?.enumCodeValue }?.key as Any?) ?? NSNull()
        }
      case "bold", "italic":
        let code = name == "bold" ? "bold" : "ital"
        result[name] = try single { excelScalar(try get(property(code, property("XftO", $0)))) }
      case "color": result[name] = try single { hex(try get(property("colr", property("XftO", $0)))) }
      case "fill":
        result[name] = try single {
          let fill = property("XitO", $0)
          return try get(property("1098", fill))?.enumCodeValue == Self.noColor
            ? "none" : hex(try get(property("colr", fill)))
        }
      case "columnWidth":
        guard columns <= Self.maximumFontCells else { break }
        result[name] = try (1...columns).map {
          excelScalar(
            try get(property("1536", specifier("ccol", "indx", Descriptor(int32: Int32($0)), range))))
        }
      default: throw Failure.invalid_command
      }
    }
    return result
  }
  private static let maximumStyleReads = 300
  static func corner(_ address: String) -> (row: Int, column: Int)? {
    let first = address.prefix { $0 != ":" }
    let letters = first.prefix { $0.isLetter }
    guard let row = Int(first.dropFirst(letters.count)), !letters.isEmpty else { return nil }
    let column = letters.uppercased().unicodeScalars.reduce(0) { $0 * 26 + Int($1.value) - 64 }
    return (row, column)
  }
  static func block(_ row: Int, _ column: Int, _ rows: Int, _ columns: Int) -> String {
    func letters(_ column: Int) -> String {
      var text = ""
      var rest = column
      while rest > 0 {
        text = String(UnicodeScalar(UInt8(65 + (rest - 1) % 26))) + text
        rest = (rest - 1) / 26
      }
      return text
    }
    let first = "\(letters(column))\(row)"
    return rows * columns == 1
      ? first : "\(first):\(letters(column + columns - 1))\(row + rows - 1)"
  }
  private static let maximumFontCells = 120
  private static let manualCalculation: UInt32 = 0x023d_efd9
  private static let noColor: UInt32 = 0x01f6_efd2
  private static let alignments: [String: UInt32] = [
    "left": 0x0208_efdd, "center": 0x0208_eff4, "right": 0x0208_efc8, "general": 0x0209_0001,
  ]

  /// How many cells of each sheet hold an error, counted by Excel without moving the cells.
  private func errors(_ params: Params) throws -> [String: Any] {
    guard let book = params.string("book"), let ranges = params["ranges"] as? [[String: Any]] else {
      throw Failure.invalid_command
    }
    return [
      "counts": try ranges.prefix(200).map { raw -> Any in
        let (_, place) = try target(
          Params(["book": book, "sheet": raw["sheet"] ?? "", "address": raw["address"] ?? ""]))
        let block = excelReference(book: place.book, sheet: place.sheet, address: place.address)
        let text = "SUMPRODUCT(--ISERROR(\(block)))"
        guard text.utf16.count <= excelEvaluateLimit else { return NSNull() }
        return excelScalar(try send("smXL", "2435", nil, [("pnam", Descriptor(string: text))]))
      }
    ]
  }

  private func workbook(_ params: Params) throws -> (Descriptor, String) {
    guard let book = params.string("book") else { throw Failure.invalid_command }
    let object = named(Code.workbook, book, Descriptor.null())
    guard let first = strings(try get(property("pnam", every(Code.sheet, object)))).first else {
      throw ExcelFailure(code: "target_missing", detail: "\"\(book)\" is not an open workbook.")
    }
    _ = try requireSheet(book, first)
    return (object, book)
  }

  /// Creates, repoints or deletes a workbook-level name.
  private func defineName(_ params: Params) throws -> [String: Any] {
    let (object, _) = try workbook(params)
    guard let name = params.string("name"),
      name.range(of: "^[\\p{L}_\\\\][\\p{L}\\p{N}_.\\\\?]{0,254}$", options: .regularExpression) != nil
    else { throw ExcelFailure(code: "invalid_command", detail: "That is not a valid name.") }
    let existing = strings(try? get(property("pnam", every("X220", object))))
    let found = existing.first { $0.compare(name, options: .caseInsensitive) == .orderedSame }
    guard let refersTo = params.string("refersTo") else {
      guard let found else {
        throw ExcelFailure(code: "target_missing", detail: "There is no name \"\(name)\".")
      }
      try send("core", "delo", named("X220", found, object))
      return ["name": name, "refersTo": NSNull()]
    }
    if let found {
      try set(property("2098", named("X220", found, object)), Descriptor(string: refersTo))
    } else {
      let properties = Descriptor.record()
      properties.setDescriptor(Descriptor(string: name), forKeyword: fourCharCode("pnam"))
      properties.setDescriptor(Descriptor(string: refersTo), forKeyword: fourCharCode("2098"))
      try send(
        "core", "crel", nil,
        [
          ("kocl", Descriptor(typeCode: fourCharCode("X220"))), ("insh", object),
          ("prdt", properties),
        ])
    }
    return [
      "name": name,
      "refersTo": try get(property("2098", named("X220", name, object)))?.stringValue ?? NSNull(),
    ]
  }

  private static let charts: [String: UInt32] = [
    "column": 0x0220_0033, "stackedColumn": 0x0220_0034, "bar": 0x0220_0039,
    "stackedBar": 0x0220_003a, "line": 0x0220_0004, "area": 0x0220_0001, "pie": 0x0220_0005,
    "scatter": 0x021f_efb7,
  ]

  private func chart(_ params: Params) throws -> [String: Any] {
    let (book, sheetName) = try names(params)
    let sheet = try requireSheet(book, sheetName)
    let all = every("X221", sheet)
    let existing = strings(try? get(property("pnam", all)))
    if params.string("operation") == "list" { return ["charts": existing] }
    guard let name = params.string("name"), !name.isEmpty, name.count <= 80 else {
      throw Failure.invalid_command
    }
    let object = named("X221", name, sheet)
    switch params.string("operation") {
    case "create":
      guard !existing.contains(name) else {
        throw ExcelFailure(
          code: "invalid_command", detail: "A chart named \"\(name)\" already exists.")
      }
      guard let kind = Self.charts[params.string("type") ?? "column"],
        let source = params.string("source")
      else { throw Failure.invalid_command }
      let (data, _) = try target(
        Params([
          "book": book, "sheet": params.string("sourceSheet") ?? sheetName, "address": source,
        ]))
      let (corner, _) = try target(
        Params(["book": book, "sheet": sheetName, "address": params.string("at") ?? "A1"]))
      let properties = Descriptor.record()
      for (code, value) in [
        ("plft", excelScalar(try get(property("plft", corner))) as? Double ?? 20),
        ("ptop", excelScalar(try get(property("ptop", corner))) as? Double ?? 20),
        ("pwid", 480), ("hght", 288),
      ] {
        properties.setDescriptor(Descriptor(double: value), forKeyword: fourCharCode(code))
      }
      // Excel names the new chart itself; whatever was not there before is ours.
      try send(
        "core", "crel", nil,
        [
          ("kocl", Descriptor(typeCode: fourCharCode("X221"))), ("insh", sheet),
          ("prdt", properties),
        ])
      let made = strings(try get(property("pnam", all))).first { !existing.contains($0) }
      guard let made else {
        throw ExcelFailure(code: "unavailable", detail: "Excel did not create the chart.")
      }
      let created = named("X221", made, sheet)
      do {
        let inner = property("X119", created)
        try send("sCRT", "1720", inner, [("5252", data)])
        try set(property("1708", inner), Descriptor(enumCode: kind))
        if let title = params.string("title"), !title.isEmpty {
          try set(property("1689", inner), Descriptor(boolean: true))
          try set(property("XctT", property("X256", inner)), Descriptor(string: title))
        }
        try set(property("pnam", created), Descriptor(string: name))
      } catch {
        _ = try? send("core", "delo", created)
        throw error
      }
      return ["chart": name]
    case "delete":
      guard existing.contains(name) else {
        throw ExcelFailure(code: "target_missing", detail: "There is no chart \"\(name)\".")
      }
      try send("core", "delo", object)
      return ["chart": name]
    default: throw Failure.invalid_command
    }
  }

  private func shift(_ params: Params) throws -> [String: Any] {
    let (range, place) = try target(params)
    guard let axis = params.string("axis"), axis == "rows" || axis == "columns" else {
      throw Failure.invalid_command
    }
    let whole = property(axis == "rows" ? "1554" : "1553", range)
    switch params.string("operation") {
    case "insert":
      try send(
        "sTBL", "XiiR", whole,
        [("5164", Descriptor(enumCode: axis == "rows" ? 0x0222_efe7 : 0x0222_efbf))])
    case "delete":
      try send(
        "sTBL", "XdRg", whole,
        [("5164", Descriptor(enumCode: axis == "rows" ? 0x0223_efbe : 0x0223_efc1))])
    default: throw Failure.invalid_command
    }
    return ["address": place.address]
  }

  private func changeSheet(_ params: Params) throws -> [String: Any] {
    if params.string("operation") == "delete" { return try deleteSheet(params) }
    guard let book = params.string("book"), let name = params.string("name"), !name.isEmpty,
      name.count <= 31, name.rangeOfCharacter(from: CharacterSet(charactersIn: "\\/?*[]:")) == nil
    else { throw ExcelFailure(code: "invalid_command", detail: "That is not a valid sheet name.") }
    let workbook = named(Code.workbook, book, Descriptor.null())
    let existing = strings(try get(property("pnam", every(Code.sheet, workbook))))
    guard let first = existing.first else {
      throw ExcelFailure(code: "target_missing", detail: "\"\(book)\" is not an open workbook.")
    }
    _ = try requireSheet(book, first)
    // A sheet may take its own name in another case.
    let source = params.string("operation") == "rename" ? params.string("sheet") : nil
    guard
      !existing.contains(where: {
        $0.compare(name, options: .caseInsensitive) == .orderedSame
          && $0.compare(source ?? "", options: .caseInsensitive) != .orderedSame
      })
    else {
      throw ExcelFailure(code: "invalid_command", detail: "A sheet named \"\(name)\" already exists.")
    }
    switch params.string("operation") {
    case "add":
      // Excel switches to a sheet it creates. Put the user back where they were.
      let shown = (try? selection())?["sheet"] as? String
      let front = try? get(property("pnam", property("1172", Descriptor.null())))?.stringValue
      defer {
        if let shown, front == book { _ = try? send("smXL", "xACT", worksheet(book, shown)) }
      }
      let last = worksheet(book, existing[existing.count - 1])
      let properties = Descriptor.record()
      properties.setDescriptor(Descriptor(string: name), forKeyword: fourCharCode("pnam"))
      let position = Descriptor.record()
      position.setDescriptor(last, forKeyword: fourCharCode("kobj"))
      position.setDescriptor(
        Descriptor(enumCode: fourCharCode("afte")), forKeyword: fourCharCode("kpos"))
      try send(
        "core", "crel", nil,
        [
          ("kocl", Descriptor(typeCode: fourCharCode(Code.sheet))),
          ("insh", position.coerce(toDescriptorType: fourCharCode("insl")) ?? position),
          ("prdt", properties),
        ])
    case "rename":
      guard let sheet = params.string("sheet") else { throw Failure.invalid_command }
      try set(property("pnam", try requireSheet(book, sheet)), Descriptor(string: name))
    default: throw Failure.invalid_command
    }
    _ = try requireSheet(book, name)
    return ["sheet": name]
  }

  /// Only an empty sheet: this exists to take back a sheet that was just added.
  private func deleteSheet(_ params: Params) throws -> [String: Any] {
    let (book, name) = try names(params)
    let sheet = try requireSheet(book, name)
    let used = try place(of: property("1756", sheet))
    let block = excelReference(book: book, sheet: name, address: used?.address ?? "A1")
    let filled = excelScalar(
      try send("smXL", "2435", nil, [("pnam", Descriptor(string: "COUNTA(\(block))"))]))
    guard filled as? Double == 0 else {
      throw ExcelFailure(code: "invalid_command", detail: "\"\(name)\" is not empty.")
    }
    let alerts = property("1238", Descriptor.null())
    let before = try get(alerts)?.booleanValue ?? true
    try set(alerts, Descriptor(boolean: false))
    defer { try? set(alerts, Descriptor(boolean: before)) }
    try send("core", "delo", sheet)
    return ["sheet": name]
  }

  /// Moves the selection inside Excel without bringing Excel to the front.
  private func select(_ params: Params) throws -> [String: Any] {
    let (range, place) = try target(params)
    let (book, sheet) = try names(params)
    try send("smXL", "xACT", worksheet(book, sheet))
    try send("misc", "slct", range)
    return ["address": place.address]
  }
}
