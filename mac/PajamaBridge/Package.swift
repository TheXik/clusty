// swift-tools-version:6.0
import PackageDescription

// Clusty (internal name PajamaBridge): a small macOS launcher and status island for `pajama serve`.
// build.sh turns the release binary into ~/Applications/Clusty.app.
let package = Package(
    name: "PajamaBridge",
    platforms: [.macOS(.v15)],
    targets: [
        .target(name: "BridgeCore"),
        .executableTarget(name: "PajamaBridge", dependencies: ["BridgeCore"], resources: [.process("Resources")]),
        .testTarget(name: "BridgeCoreTests", dependencies: ["BridgeCore"]),
    ],
    swiftLanguageModes: [.v5]
)
