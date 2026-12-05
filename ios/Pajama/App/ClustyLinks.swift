import Foundation

/// Every public Clusty address and the pairing command, in one place.
enum ClustyLinks {
    /// How to install the Clusty bridge on a computer.
    static let install = URL(string: "https://clusty.lukashellesch.com/install")!
    static let docs = URL(string: "https://clusty.lukashellesch.com/docs")!
    static let privacy = URL(string: "https://clusty.lukashellesch.com/privacy")!
    static let supportEmail = "clusty@lukashellesch.com"
    static let supportMail = URL(string: "mailto:clusty@lukashellesch.com")!
    /// Tailscale for iPhone on the App Store (checked 2026-12-04).
    static let tailscaleAppStore = URL(string: "https://apps.apple.com/app/tailscale/id1470499037")!
    /// What the user runs on the computer to pair. It prints the QR code and asks for the 6-digit code.
    static let pairCommand = "clusty pair"
}
