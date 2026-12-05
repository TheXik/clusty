import Foundation

/// Runs a short helper program and returns its exit status and stdout. Blocking, call it off the main thread.
public func runTool(_ exe: String, _ args: [String], timeout: TimeInterval = 5) -> (status: Int32, out: String)? {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: exe)
    p.arguments = args
    let out = Pipe()
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    p.standardInput = FileHandle.nullDevice
    do { try p.run() } catch { return nil }
    let timer = DispatchWorkItem { if p.isRunning { p.terminate() } }
    DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: timer)
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    timer.cancel()
    return (p.terminationStatus, String(decoding: data, as: UTF8.self))
}

public struct NodeInfo: Equatable, Sendable {
    public let path: String
    /// PATH of a login shell, so the bridge finds the same tools as in a terminal.
    public let loginPath: String?
}

public enum NodeLocator {
    public static let minMajor = 24

    /// Login shell lookup first, then the newest ~/.nvm node with major >= 24. Nil when none works.
    public static func find(home: String = NSHomeDirectory()) -> NodeInfo? {
        var loginPath: String?
        // Markers, because login profiles may print their own lines (for example an ssh-agent pid).
        let script = "printf '@@NODE@@%s\\n' \"$(command -v node)\"; printf '@@PATH@@%s\\n' \"$PATH\""
        if let r = runTool("/bin/zsh", ["-lc", script]) {
            var nodeLine: String?
            for line in r.out.split(separator: "\n").map(String.init) {
                if line.hasPrefix("@@NODE@@") { nodeLine = String(line.dropFirst(8)) }
                if line.hasPrefix("@@PATH@@") { loginPath = String(line.dropFirst(8)) }
            }
            if let n = nodeLine, n.hasPrefix("/"), usable(n) {
                return NodeInfo(path: n, loginPath: loginPath)
            }
        }
        for candidate in nvmCandidates(home: home) where usable(candidate) {
            return NodeInfo(path: candidate, loginPath: loginPath)
        }
        return nil
    }

    /// ~/.nvm/versions/node/vX.Y.Z/bin/node with X >= 24, newest first.
    public static func nvmCandidates(home: String) -> [String] {
        let dir = (home as NSString).appendingPathComponent(".nvm/versions/node")
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []
        return names.compactMap { name -> (v: [Int], path: String)? in
            guard name.hasPrefix("v") else { return nil }
            let v = name.dropFirst().split(separator: ".").compactMap { Int($0) }
            guard v.count == 3, v[0] >= minMajor else { return nil }
            return (v, "\(dir)/\(name)/bin/node")
        }
        .sorted { $0.v.lexicographicallyPrecedes($1.v) }
        .reversed()
        .map(\.path)
    }

    static func usable(_ path: String) -> Bool {
        guard FileManager.default.isExecutableFile(atPath: path),
              let r = runTool(path, ["--version"]), r.status == 0 else { return false }
        let major = Int(r.out.trimmingCharacters(in: .whitespacesAndNewlines).dropFirst().split(separator: ".").first ?? "") ?? 0
        return major >= minMajor
    }
}

public enum LoginShell {
    /// PATH of a login shell, so the embedded bridge finds the same tools (claude, tmux) as in a terminal.
    public static func path() -> String? {
        guard let r = runTool("/bin/zsh", ["-lc", "printf '@@PATH@@%s\\n' \"$PATH\""]) else { return nil }
        for line in r.out.split(separator: "\n").map(String.init) where line.hasPrefix("@@PATH@@") {
            let v = String(line.dropFirst(8))
            return v.isEmpty ? nil : v
        }
        return nil
    }
}

public enum PortCheck {
    public enum Failure: Error { case lsofFailed }

    /// Pids listening on the TCP port (any address). Empty means the port is free.
    public static func listeners(port: Int) -> Result<[Int32], Failure> {
        guard let r = runTool("/usr/sbin/lsof", ["-nP", "-iTCP:\(port)", "-sTCP:LISTEN", "-t"]) else { return .failure(.lsofFailed) }
        let pids = r.out.split(separator: "\n").compactMap { Int32($0.trimmingCharacters(in: .whitespaces)) }
        // lsof exits 1 when nothing matches.
        if r.status != 0 && !pids.isEmpty { return .failure(.lsofFailed) }
        if r.status != 0 && r.status != 1 { return .failure(.lsofFailed) }
        var seen = Set<Int32>()
        return .success(pids.filter { seen.insert($0).inserted })
    }

    /// Same order as bridge/src/config.ts: PAJAMA_PORT, then config.json "port", then 7878.
    public static func bridgePort(env: [String: String] = ProcessInfo.processInfo.environment,
                                  home: String = NSHomeDirectory()) -> Int {
        if let p = env["PAJAMA_PORT"].flatMap(Int.init), p > 0 { return p }
        let pajamaHome = env["PAJAMA_HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? (home as NSString).appendingPathComponent(".pajama")
        let file = (pajamaHome as NSString).appendingPathComponent("config.json")
        if let data = FileManager.default.contents(atPath: file),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let p = (obj["port"] as? NSNumber)?.intValue, p > 0 { return p }
        return 7878
    }
}
