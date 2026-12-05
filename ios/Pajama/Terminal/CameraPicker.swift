import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The system camera for a new photo or video, saved to a temp file and attached like a picked one.
struct CameraPicker: UIViewControllerRepresentable {
    var onCapture: (PendingFile) -> Void
    @Environment(\.dismiss) private var dismiss

    static var isAvailable: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.mediaTypes = [UTType.image.identifier, UTType.movie.identifier]
        picker.videoQuality = .typeHigh
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let file = Self.save(info) { parent.onCapture(file) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }

        private static func save(_ info: [UIImagePickerController.InfoKey: Any]) -> PendingFile? {
            if let movie = info[.mediaURL] as? URL {
                let dest = TempFiles.unique(name: TempFiles.stamp("video", ext: movie.pathExtension))
                guard (try? FileManager.default.moveItem(at: movie, to: dest)) != nil else { return nil }
                return PendingFile(url: dest, name: dest.lastPathComponent, isVideo: true)
            }
            // JPEG keeps the orientation and every agent on the Mac can read it (HEIC not always).
            guard let image = info[.originalImage] as? UIImage,
                  let data = image.jpegData(compressionQuality: 0.9) else { return nil }
            let dest = TempFiles.unique(name: TempFiles.stamp("photo", ext: "jpg"))
            guard (try? data.write(to: dest)) != nil else { return nil }
            return PendingFile(url: dest, name: dest.lastPathComponent, isVideo: false)
        }
    }
}
