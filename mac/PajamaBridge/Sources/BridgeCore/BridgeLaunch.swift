import Foundation

/// Which bridge the app starts: the `clusty` binary inside the app bundle (what users get), or
/// `node <repo>/bridge/src/cli.ts serve` from a git checkout (the developer override).
public enum BridgeSource: String, CaseIterable, Sendable {
    case embedded
    case repo
}

/// What to run for `serve`. Pure data, so the choice is unit tested.
public struct LaunchPlan: Equatable, Sendable {
    public let executable: String
    public let arguments: [String]
    public let workingDirectory: String
    /// Folders to put in front of PATH (node's folder for the repo bridge).
    public let pathPrefix: [String]
}

public enum LaunchProblem: Error, Equatable {
    /// Embedded chosen, but this build of the app has no clusty binary inside.
    case noEmbeddedBinary
    /// Repo chosen, but there is no bridge/src/cli.ts in the folder.
    case noRepoBridge(cli: String)
    /// Repo chosen, but no usable node was found.
    case noNode
}

public enum BridgeLaunch {
    /// Name of the binary inside the bundle (Contents/MacOS/clusty).
    public static let binaryName = "clusty"

    /// Contents/MacOS/clusty of this app when it exists and is executable, else nil (a developer build without it).
    public static func embeddedBinary(bundle: URL, fileManager: FileManager = .default) -> String? {
        let path = bundle.appendingPathComponent("Contents/MacOS/\(binaryName)").path
        return fileManager.isExecutableFile(atPath: path) ? path : nil
    }

    /// The setting "bridgeSource" ("embedded" | "repo", anything else means automatic):
    /// automatic picks the embedded binary when the app has one, else the repo.
    public static func source(setting: String?, embeddedAvailable: Bool) -> BridgeSource {
        if let s = setting.flatMap(BridgeSource.init(rawValue:)) { return s }
        return embeddedAvailable ? .embedded : .repo
    }

    /// What is missing before any lookup (node is checked later, by `plan`), nil when Start can go on.
    public static func precheck(source: BridgeSource, embedded: String?, repo: String,
                                fileManager: FileManager = .default) -> LaunchProblem? {
        switch source {
        case .embedded: return embedded == nil ? .noEmbeddedBinary : nil
        case .repo:
            let cli = "\(repo)/bridge/src/cli.ts"
            return fileManager.fileExists(atPath: cli) ? nil : .noRepoBridge(cli: cli)
        }
    }

    /// The command for `serve`. `node` is only needed (and only looked up by the caller) for the repo bridge.
    public static func plan(source: BridgeSource, embedded: String?, repo: String, node: NodeInfo?,
                            home: String = NSHomeDirectory(),
                            fileManager: FileManager = .default) -> Result<LaunchPlan, LaunchProblem> {
        switch source {
        case .embedded:
            guard let embedded else { return .failure(.noEmbeddedBinary) }
            return .success(LaunchPlan(executable: embedded, arguments: ["serve"], workingDirectory: home, pathPrefix: []))
        case .repo:
            let cli = "\(repo)/bridge/src/cli.ts"
            guard fileManager.fileExists(atPath: cli) else { return .failure(.noRepoBridge(cli: cli)) }
            guard let node else { return .failure(.noNode) }
            return .success(LaunchPlan(
                executable: node.path,
                arguments: ["--disable-sigusr1", "--disable-warning=ExperimentalWarning", cli, "serve"],
                workingDirectory: "\(repo)/bridge",
                pathPrefix: [(node.path as NSString).deletingLastPathComponent]))
        }
    }
}
