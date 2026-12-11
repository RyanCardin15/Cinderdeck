import Foundation

// CPU and memory of an app together with the WebKit helper processes macOS groups
// with it (task pane WebContent, GPU and networking). Sampling runs on its own
// utility queue and is read through a lock, so it never waits on, or delays,
// capture, input or the main thread.

// libproc's resource-coalition flavor groups an app with the XPC services launched for
// it, as Activity Monitor's Energy view does. Read-only; if unsupported, only the app
// process itself is measured.
private struct CoalitionInfo {
  var resource: UInt64 = 0
  var jetsam: UInt64 = 0
  var reserved1: UInt64 = 0
  var reserved2: UInt64 = 0
  var reserved3: UInt64 = 0
}
private func coalition(_ pid: pid_t) -> UInt64? {
  var info = CoalitionInfo()
  let size = Int32(MemoryLayout<CoalitionInfo>.size)
  return proc_pidinfo(pid, 20, 0, &info, size) == size && info.resource != 0 ? info.resource : nil
}
private func allProcesses() -> [pid_t] {
  var pids = [pid_t](repeating: 0, count: 8192)
  let count = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
  return pids.prefix(Int(max(0, count))).filter { $0 > 0 }
}
func processName(_ pid: pid_t) -> String {
  var name = [CChar](repeating: 0, count: 64)
  guard proc_name(pid, &name, UInt32(name.count)) > 0 else { return "" }
  return String(cString: name)
}

enum ProcessKind: Sendable {
  /// The app itself and helpers that are not a web engine.
  case host
  /// Web content, GPU and networking processes of an embedded web engine.
  case web

  static func classify(_ name: String) -> ProcessKind {
    name.hasPrefix("com.apple.WebKit.") || name.contains("WebContent")
      || name.contains("Helper (Renderer)") || name.contains("Helper (GPU)") ? .web : .host
  }
}

struct ProcessSample {
  var t: Double
  /// Percent of one core since the previous sample; may exceed 100.
  var cpuHost: Double
  var cpuWeb: Double
  var memory: Double
  var processes: Int

  var json: [String: Any] {
    [
      "t": wire(t, digits: 3), "cpu": wire(cpuHost + cpuWeb, digits: 2),
      "cpuHost": wire(cpuHost, digits: 2), "cpuWeb": wire(cpuWeb, digits: 2), "memory": memory,
      "processes": processes,
    ]
  }
}

final class ProcessMeter: @unchecked Sendable {
  static let capacity = 3000
  static let interval = 0.2
  /// Exited members are dropped and newly launched processes checked this often.
  static let revalidateEvery = 1_000.0
  /// Every process is re-examined this often, which also catches a reused pid.
  static let scanEvery = 5_000.0

  let pid: pid_t
  private let queue = DispatchQueue(label: "deckhand.external.meter", qos: .utility)
  private var timer: DispatchSourceTimer?
  private let lock = NSLock()
  // Guarded by `lock`.
  private var ring: [ProcessSample] = []
  private var head = 0
  private var counts = (members: 1, grouped: false)
  // Touched only by init and then the sampling queue.
  private var group: UInt64?
  private var members: [pid_t: ProcessKind] = [:]
  private var seen: Set<pid_t> = []
  private var cpu: [pid_t: Double] = [:]
  private var sampledAt = 0.0
  private var revalidatedAt = 0.0
  private var scannedAt = 0.0
  private let timebase: Double = {
    var info = mach_timebase_info_data_t()
    mach_timebase_info(&info)
    return Double(info.numer) / Double(info.denom)
  }()

  /// Finds the group and takes a CPU baseline, so the first sample is a real interval.
  init(pid: pid_t) {
    self.pid = pid
    ring.reserveCapacity(Self.capacity)
    scan(at: epochMilliseconds())
    _ = measure()
  }

  var memberCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return counts.members
  }
  var grouped: Bool {
    lock.lock()
    defer { lock.unlock() }
    return counts.grouped
  }

  func start() {
    guard timer == nil else { return }
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(
      deadline: .now() + Self.interval, repeating: Self.interval, leeway: .milliseconds(10))
    timer.setEventHandler { [weak self] in self?.sample() }
    self.timer = timer
    timer.resume()
  }
  func stop() {
    timer?.cancel()
    timer = nil
  }
  deinit { timer?.cancel() }

  /// Samples taken after `since` (epoch ms), oldest first, at most `limit`.
  func samples(since: Double, limit: Int = 1000) -> [ProcessSample] {
    lock.lock()
    defer { lock.unlock() }
    var found: [ProcessSample] = []
    for offset in 0..<ring.count {
      let sample = ring[(head + offset) % ring.count]
      if sample.t > since {
        found.append(sample)
        if found.count == limit { break }
      }
    }
    return found
  }

  /// Takes one sample now and stores it. The timer calls this; tests may too.
  @discardableResult func sample() -> ProcessSample {
    let now = epochMilliseconds()
    if now - scannedAt >= Self.scanEvery {
      scan(at: now)
    } else if now - revalidatedAt >= Self.revalidateEvery {
      revalidate(at: now)
    }
    let sample = measure()
    lock.lock()
    if ring.count < Self.capacity {
      ring.append(sample)
    } else {
      ring[head] = sample
      head = (head + 1) % Self.capacity
    }
    lock.unlock()
    return sample
  }

  /// On-demand process metrics snapshot for `Native.metrics` (coalesced within 150 ms).
  func sampleMetrics() -> [String: Any] {
    let sample: ProcessSample = queue.sync {
      let now = epochMilliseconds()
      let cached = lock.withLock { () -> ProcessSample? in
        guard !ring.isEmpty else { return nil }
        let idx = (head + ring.count - 1) % ring.count
        let last = ring[idx]
        return now - last.t < 150 ? last : nil
      }
      return cached ?? self.sample()
    }
    return [
      "cpuPercent": wire(sample.cpuHost + sample.cpuWeb, digits: 1),
      "memoryMb": wire(sample.memory / (1024.0 * 1024.0), digits: 2),
      "processCount": sample.processes,
      "sampledAt": wire(sample.t, digits: 3),
    ]
  }

  private func publish() {
    lock.lock()
    counts = (members.count, members.count > 1)
    lock.unlock()
  }
  private func scan(at now: Double) {
    scannedAt = now
    revalidatedAt = now
    group = coalition(pid)
    let all = allProcesses()
    seen = Set(all)
    var found: [pid_t: ProcessKind] = [pid: .host]
    if let group {
      for candidate in all where candidate != pid && coalition(candidate) == group {
        found[candidate] = ProcessKind.classify(processName(candidate))
      }
    }
    members = found
    publish()
  }
  /// Between scans: forget exited members and look only at processes that are new.
  private func revalidate(at now: Double) {
    revalidatedAt = now
    let all = Set(allProcesses())
    for member in members.keys where member != pid && !all.contains(member) {
      members.removeValue(forKey: member)
    }
    if let group {
      for candidate in all.subtracting(seen) where coalition(candidate) == group {
        members[candidate] = ProcessKind.classify(processName(candidate))
      }
    }
    seen = all
    publish()
  }
  private func measure() -> ProcessSample {
    let now = epochMilliseconds()
    var memory: UInt64 = 0
    var busy: [ProcessKind: Double] = [.host: 0, .web: 0]
    var next: [pid_t: Double] = [:]
    for (member, kind) in members {
      var usage = rusage_info_v4()
      let result = withUnsafeMutablePointer(to: &usage) {
        $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) {
          proc_pid_rusage(member, RUSAGE_INFO_V4, $0)
        }
      }
      guard result == 0 else { continue }
      let total = Double(usage.ri_user_time + usage.ri_system_time) * timebase / 1_000_000
      if let previous = cpu[member] { busy[kind, default: 0] += max(0, total - previous) }
      next[member] = total
      memory += usage.ri_phys_footprint
    }
    let elapsed = sampledAt > 0 ? now - sampledAt : 0
    cpu = next
    sampledAt = now
    func percent(_ kind: ProcessKind) -> Double {
      elapsed > 0 ? (busy[kind] ?? 0) / elapsed * 100 : 0
    }
    return ProcessSample(
      t: now, cpuHost: percent(.host), cpuWeb: percent(.web), memory: Double(memory),
      processes: next.count)
  }
}
