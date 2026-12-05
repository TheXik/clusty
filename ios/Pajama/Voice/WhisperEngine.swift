import Foundation
@preconcurrency import WhisperKit

/// The production speech engine: WhisperKit large-v3 turbo, on device, only from the pinned and
/// verified files of `WhisperModelStore`. Nothing here downloads anything. The tokenizer is built by
/// this file from the verified folder, so WhisperKit never falls back to fetching one from the Hub.
///
/// Loading costs about 0.8 GB, so the model unloads after `idleTimeout` without use.
/// No decoder prompt: the jargon prompt from the bake-off caused latency tails.
actor WhisperEngine {
    static let shared = WhisperEngine()

    /// Unload after this long without a transcription to give back about 0.8 GB.
    static let idleTimeout: Duration = .seconds(120)
    /// Language detection is limited to these Whisper codes.
    static let languages = ["en", "sk"]

    private var kit: WhisperKit?
    private var loadedFrom: WhisperFolders?
    private var lastUse = ContinuousClock.now
    private var idle: Task<Void, Never>?

    // One operation at a time: two loads at once would need 1.6 GB, and the Neural Engine runs one job anyway.
    private var locked = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    // MARK: Public

    /// First load after a download. Core ML specializes the model for the Neural Engine (about 150 s
    /// on the first run, cached by the OS after that).
    func compile(_ folders: WhisperFolders) async throws {
        await lock()
        defer { unlock() }
        _ = try await loaded(folders)
        touch()
    }

    /// Loads in the background so the first transcription does not wait. Errors are ignored here,
    /// the transcription that follows reports them.
    func preload(_ folders: WhisperFolders) async {
        await lock()
        defer { unlock() }
        _ = try? await loaded(folders)
        touch()
    }

    /// 16 kHz mono samples to text.
    func transcribe(samples: [Float], folders: WhisperFolders) async throws -> String {
        await lock()
        defer { unlock() }
        let k = try await loaded(folders)
        defer { touch() }
        let out = try await k.transcribe(audioArray: samples, decodeOptions: Self.options)
        return Self.text(out)
    }

    /// An audio file AVAudioFile can read (the watch sends AAC m4a) to text.
    func transcribe(fileURL: URL, folders: WhisperFolders) async throws -> String {
        await lock()
        defer { unlock() }
        let k = try await loaded(folders)
        defer { touch() }
        let out = try await k.transcribe(audioPath: fileURL.path, decodeOptions: Self.options)
        return Self.text(out)
    }

    /// Frees the model now (Delete in Settings, the bench, or the idle timer).
    func unload() async {
        await lock()
        defer { unlock() }
        await drop()
    }

    var isLoaded: Bool { kit != nil }

    // MARK: Loading

    /// Builds a loaded WhisperKit from verified folders. Also used by the bench, so both run the same path.
    nonisolated static func makeKit(_ folders: WhisperFolders) async throws -> WhisperKit {
        let config = WhisperKitConfig(
            modelFolder: folders.model.path,
            tokenizerFolder: folders.tokenizer,
            verbose: false,
            logLevel: .error,
            prewarm: false,
            load: false,
            download: false
        )
        let k = try await WhisperKit(config)
        // Set before loadModels, so loadTokenizerIfNeeded() skips its Hub fallback entirely.
        k.tokenizer = try await PinnedWhisperTokenizer(folder: folders.tokenizer, languages: languages)
        try await k.loadModels()
        // loadTokenizerIfNeeded() normally sets this. large-v3 has 51866 logits (multilingual).
        guard k.textDecoder.logitsSize == 51866 else {
            await k.unloadModels()
            throw WhisperEngineError.unexpectedModel
        }
        k.textDecoder.isModelMultilingual = true
        return k
    }

    /// Auto-detect between English and Slovak, greedy, no timestamps, no prompt. Long audio is cut on pauses.
    nonisolated static let options = DecodingOptions(
        verbose: false,
        task: .transcribe,
        language: nil,
        temperature: 0,
        usePrefillPrompt: true,
        detectLanguage: true,
        skipSpecialTokens: true,
        withoutTimestamps: true,
        chunkingStrategy: .vad
    )

    nonisolated static func text(_ results: [TranscriptionResult]) -> String {
        results.map(\.text).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func loaded(_ folders: WhisperFolders) async throws -> WhisperKit {
        if let kit, loadedFrom == folders { return kit }
        await drop()
        let k = try await Self.makeKit(folders)
        kit = k
        loadedFrom = folders
        return k
    }

    private func drop() async {
        idle?.cancel()
        idle = nil
        if let kit { await kit.unloadModels() }
        kit = nil
        loadedFrom = nil
    }

    private func touch() {
        lastUse = .now
        idle?.cancel()
        idle = Task { [weak self] in
            try? await Task.sleep(for: Self.idleTimeout)
            guard !Task.isCancelled else { return }
            await self?.unloadIfIdle()
        }
    }

    private func unloadIfIdle() async {
        await lock()
        defer { unlock() }
        guard kit != nil, ContinuousClock.now - lastUse >= Self.idleTimeout else { return }
        await drop()
    }

    private func lock() async {
        if !locked {
            locked = true
            return
        }
        await withCheckedContinuation { waiters.append($0) }
    }

    private func unlock() {
        if waiters.isEmpty { locked = false } else { waiters.removeFirst().resume() }
    }
}

nonisolated enum WhisperEngineError: LocalizedError {
    case unexpectedModel
    case tokenizer(String)

    var errorDescription: String? {
        switch self {
        case .unexpectedModel: "The speech model is not the expected Whisper large-v3 model."
        case .tokenizer(let token): "The speech tokenizer is missing \(token)."
        }
    }
}

/// The Whisper tokenizer, read only from the verified local folder. WhisperKit's own loader falls back
/// to downloading from the Hub when a local load fails, which would bypass the pin.
/// `allLanguageTokens` holds only the allowed languages, so language detection picks one of those.
nonisolated final class PinnedWhisperTokenizer: WhisperTokenizer, @unchecked Sendable {
    private let base: TokenizerWrapper
    let specialTokens: SpecialTokens
    let allLanguageTokens: Set<Int>

    init(folder: URL, languages: [String]) async throws {
        let base = try await AutoTokenizerWrapper.from(modelFolder: folder)
        func id(_ token: String) throws -> Int {
            guard let v = base.convertTokenToId(token) else { throw WhisperEngineError.tokenizer(token) }
            return v
        }
        specialTokens = SpecialTokens(
            endToken: try id("<|endoftext|>"),
            englishToken: try id("<|en|>"),
            noSpeechToken: try id("<|nospeech|>"),
            noTimestampsToken: try id("<|notimestamps|>"),
            specialTokenBegin: try id("<|endoftext|>"),
            startOfPreviousToken: try id("<|startofprev|>"),
            startOfTranscriptToken: try id("<|startoftranscript|>"),
            timeTokenBegin: try id("<|0.00|>"),
            transcribeToken: try id("<|transcribe|>"),
            translateToken: try id("<|translate|>"),
            whitespaceToken: base.convertTokenToId(" ") ?? 220
        )
        allLanguageTokens = Set(try languages.map { try id("<|\($0)|>") })
        self.base = base
    }

    func encode(text: String) -> [Int] { base.encode(text: text) }
    func decode(tokens: [Int]) -> String { base.decode(tokens: tokens) }
    func convertTokenToId(_ token: String) -> Int? { base.convertTokenToId(token) }
    func convertIdToToken(_ id: Int) -> String? { base.convertIdToToken(id) }

    /// Word timestamps are off in Pajama. This simple split (a new word at a leading space, a special
    /// token or punctuation) keeps the protocol whole for any caller that asks.
    func splitToWordTokens(tokenIds: [Int]) -> (words: [String], wordTokens: [[Int]]) {
        var words: [String] = []
        var wordTokens: [[Int]] = []
        for token in tokenIds {
            let piece = base.decode(tokens: [token])
            let special = token >= specialTokens.specialTokenBegin
            let punctuation = piece.trimmingCharacters(in: .whitespaces).unicodeScalars
                .allSatisfy { CharacterSet.punctuationCharacters.contains($0) } && !piece.isEmpty
            if special || piece.hasPrefix(" ") || punctuation || words.isEmpty {
                words.append(piece)
                wordTokens.append([token])
            } else {
                words[words.count - 1] += piece
                wordTokens[wordTokens.count - 1].append(token)
            }
        }
        return (words, wordTokens)
    }
}
