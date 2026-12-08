package dev.clusty.app.protocol

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.descriptors.nullable
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonPrimitive

// Protocol v1 (PLAN.md "Protocol v1"), the same shapes as ios/Pajama/Net/Protocol.swift.
// Every optional field has a default and unknown keys are ignored, so a newer bridge never breaks
// an older app. A malformed push is dropped by ServerEvent.decode, never a reason to close the socket.

val WireJson = Json {
    ignoreUnknownKeys = true
    coerceInputValues = true
    explicitNulls = false
    encodeDefaults = false
}

private val COLOR_RE = Regex("^#[0-9a-fA-F]{6}$")

/**
 * A string field that reads as null when the bridge sends any other JSON type, never failing the
 * object around it. The Swift decoders do the same with `try?` on the fields added after v1.
 */
@OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
object LenientString : KSerializer<String?> {
    override val descriptor: SerialDescriptor = PrimitiveSerialDescriptor("LenientString", PrimitiveKind.STRING).nullable

    override fun deserialize(decoder: Decoder): String? {
        val json = decoder as? JsonDecoder ?: return decoder.decodeString()
        return (json.decodeJsonElement() as? JsonPrimitive)?.takeIf { it.isString }?.content
    }

    override fun serialize(encoder: Encoder, value: String?) {
        if (value == null) encoder.encodeNull() else encoder.encodeString(value)
    }
}

/** A boolean field that reads as null for any other JSON type (a string "true" included). */
@OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
object LenientBool : KSerializer<Boolean?> {
    override val descriptor: SerialDescriptor = PrimitiveSerialDescriptor("LenientBool", PrimitiveKind.BOOLEAN).nullable

    override fun deserialize(decoder: Decoder): Boolean? {
        val json = decoder as? JsonDecoder ?: return decoder.decodeBoolean()
        return json.decodeJsonElement().jsonBoolOrNull()
    }

    override fun serialize(encoder: Encoder, value: Boolean?) {
        if (value == null) encoder.encodeNull() else encoder.encodeBoolean(value)
    }
}

@Serializable
data class TabGroup(
    val id: String,
    val name: String,
    /** sRGB `#rrggbb`. Read it through [safeColor]: a null or malformed value is the default gray. */
    @Serializable(with = LenientString::class) val color: String? = null,
    val collapsed: Boolean? = null,
    val tabIds: List<String> = emptyList(),
    val windowId: String? = null,
    /** The group this one is nested in (one level deep). Null = top-level. */
    val parentId: String? = null,
    /** The terminal the group lives in: "iterm2", "tmux" or "pty". Null from older bridges. */
    @Serializable(with = LenientString::class) val source: String? = null,
    /** This group's terminal can nest one level. Null = ask the machine's `groups.nest` feature. */
    @Serializable(with = LenientBool::class) val canNest: Boolean? = null,
) {
    val safeColor: String get() = color?.takeIf { COLOR_RE.matches(it) } ?: DEFAULT_COLOR

    companion object {
        /** The bridge's DEFAULT_GROUP_COLOR, the palette's Gray. */
        const val DEFAULT_COLOR = "#8e8e93"
    }
}

enum class ClaudeStatus(val wire: String, val priority: Int, val label: String) {
    Working("working", 3, "working"),
    Idle("idle", 1, "idle"),
    Done("done", 2, "done"),
    Waiting("waiting", 5, "needs you"),
    Error("error", 4, "error");

    companion object {
        fun from(s: String?): ClaudeStatus? = entries.firstOrNull { it.wire == s }
    }
}

@Serializable
data class ClaudeInfo(
    /** Raw status string. Unknown values read as null through [state], never failing the tree. */
    @Serializable(with = LenientString::class) val status: String? = null,
    @Serializable(with = LenientString::class) val detail: String? = null,
) {
    val state: ClaudeStatus? get() = ClaudeStatus.from(status)
}

/** `session.account`: `{id|null, label, plan|null, color|null}`. */
@Serializable
data class TabAccount(
    @Serializable(with = LenientString::class) val id: String? = null,
    @Serializable(with = LenientString::class) val label: String? = null,
    @Serializable(with = LenientString::class) val plan: String? = null,
    @Serializable(with = LenientString::class) val color: String? = null,
)

@Serializable
data class TermSession(
    val id: String,
    val title: String = "",
    val cwd: String? = null,
    val job: String? = null,
    val claude: ClaudeInfo? = null,
    /** Verified by the bridge: "claude" | "shell" | "other". */
    val kind: String? = null,
    val cols: Int? = null,
    val rows: Int? = null,
    val remoteMachine: String? = null,
    val account: TabAccount? = null,
    /** The agent CLI the bridge verified ("claude", "codex", "agy", "gemini"). */
    @Serializable(with = LenientString::class) val provider: String? = null,
    @Serializable(with = LenientString::class) val model: String? = null,
    /** The name the user gave this pane on the phone. */
    @Serializable(with = LenientString::class) val name: String? = null,
) {
    /** What the pane is called: its given name, else its title, else the folder or the job. */
    val displayName: String
        get() {
            name?.takeIf { it.isNotEmpty() }?.let { return it.take(60) }
            title.trim().takeIf { it.isNotEmpty() }?.let { return it }
            cwd?.takeIf { it.isNotEmpty() }?.let { return it.trimEnd('/').substringAfterLast('/') }
            return job ?: "Pane"
        }

    /** Verified Claude Code in the foreground. Claude UI keys on this, never on the job title. */
    val isClaude: Boolean get() = kind == "claude"

    /** The verified agent CLI here, or null for shells and other programs. */
    val agentProvider: String?
        get() = provider?.takeIf { it in AgentProvider.all } ?: if (isClaude) AgentProvider.CLAUDE else null
}

@Serializable
data class TermTab(
    val id: String,
    val title: String = "",
    val groupId: String? = null,
    val windowId: String? = null,
    val index: Int = 0,
    val sessions: List<TermSession> = emptyList(),
    /** The terminal the tab lives in: "iterm2", "tmux" or "pty". Null from older bridges. */
    @Serializable(with = LenientString::class) val source: String? = null,
    /** False when the bridge cannot raise this tab on the computer. Null (older bridges) = it can. */
    @Serializable(with = LenientBool::class) val canFocus: Boolean? = null,
    /** The terminal app the tab is shown in ("Ghostty", "Windows Terminal"), from newer bridges. */
    @Serializable(with = LenientString::class) val terminal: String? = null,
) {
    val primary: TermSession? get() = sessions.firstOrNull()

    /** The most urgent Claude status across this tab's sessions (splits). */
    val claude: ClaudeInfo?
        get() = sessions.mapNotNull { it.claude }.filter { it.state != null }.maxByOrNull { it.state!!.priority }

    val agentSession: TermSession? get() = sessions.firstOrNull { it.agentProvider != null }

    val displayTitle: String get() = title.trim().ifEmpty { primary?.displayName ?: "Tab" }
}

@Serializable
data class MachineRef(val id: String = "", val name: String = "")

@Serializable
data class Tree(
    val groups: List<TabGroup> = emptyList(),
    val tabs: List<TermTab> = emptyList(),
    val machine: MachineRef? = null,
) {
    companion object {
        val Empty = Tree()
    }
}

/** `hello.machine`. */
@Serializable
data class MachineInfo(
    @Serializable(with = LenientString::class) val id: String? = null,
    @Serializable(with = LenientString::class) val name: String? = null,
    @Serializable(with = LenientString::class) val os: String? = null,
    @Serializable(with = LenientString::class) val backend: String? = null,
    val features: List<String>? = null,
)

@Serializable
data class Hello(
    val nonce: String,
    val serverVersion: String? = null,
    val machine: MachineInfo? = null,
)

@Serializable
data class CursorPos(val x: Int = 0, val y: Int = 0)

/** `frame {sessionId, cols, rows, cursor, ansi}`: a full repaint as ANSI, `ESC[H ESC[2J` + rows. */
@Serializable
data class ScreenFrame(
    val sessionId: String,
    val cols: Int,
    val rows: Int,
    val cursor: CursorPos? = null,
    val ansi: String,
) {
    /** The visible rows as plain text, as the bridge renders them (every ESC starts a CSI). */
    val plainRows: List<String>
        get() {
            val sb = StringBuilder()
            var i = 0
            val s = ansi
            while (i < s.length) {
                val c = s[i]
                if (c != '\u001b') {
                    sb.append(c); i++; continue
                }
                i++
                if (i >= s.length) break
                if (s[i] != '[') { i++; continue }
                i++
                while (i < s.length && s[i].code !in 0x40..0x7e) i++
                i++
            }
            return sb.toString().split("\r\n")
        }
}

@Serializable
data class Notice(val level: String = "info", val text: String = "")

@Serializable
data class AgentStatus(val state: String = "idle", val detail: String? = null)

@Serializable
data class AgentMsg(val role: String = "agent", val text: String = "", val speak: Boolean? = null)

@Serializable
data class AgentAction(val tool: String? = null)

/** Approvals v1 (PLAN.md). The phone renders args from `actionBytes`, never from `summary`. */
@Serializable
data class AgentApproval(
    val approvalId: String,
    val tool: String? = null,
    val summary: String = "",
    val action: AgentAction? = null,
    /** The exact bytes the signature covers: `"pajama-action-v1\n" + tool + "\n" + stableStringify(args)`. */
    val actionBytesB64: String? = null,
    /** ms since epoch. */
    val expiresAt: Double? = null,
    /** 1 key-only to Claude, 2 plain text to Claude or a normal spawn, 3 anything risky. */
    val tier: Int? = null,
    val warnings: List<String>? = null,
    val utterance: String? = null,
    val influencedByTerminalOutput: Boolean? = null,
) {
    /** Unknown tiers read as the riskiest. */
    val effectiveTier: Int get() = tier ?: 3
    val actionBytes: ByteArray? get() = actionBytesB64?.let { runCatching { dev.clusty.app.crypto.Bytes.fromB64(it) }.getOrNull() }
    val signedAction: SignedAction? get() = actionBytes?.let { SignedAction.parse(it) }
    fun isExpired(nowMs: Long = System.currentTimeMillis()): Boolean = expiresAt?.let { it < nowMs } ?: false
}

@Serializable
data class ApprovalCancel(val approvalId: String, val reason: String? = null)

@Serializable
data class ErrReply(val error: String? = null, val message: String? = null, val code: String? = null) {
    /** The bridge's sentence as sent, else plain words for the code. Never the bare code. */
    val text: String get() = message ?: error ?: FriendlyErrors.forCode(code)
}

/** `auth` reply: `{t:"ok", sessionToken, expiresAt}` (ms epoch). */
@Serializable
data class AuthReply(val sessionToken: String? = null, val expiresAt: Double? = null)

/** `pair` reply: `{t:"ok", deviceId}`. */
@Serializable
data class PairReply(val deviceId: String)

/** `tab.create` and `claude.start` replies. */
@Serializable
data class TabCreateReply(val tabId: String? = null, val sessionId: String? = null, val trusted: Boolean? = null, val cwd: String? = null)

object AgentProvider {
    const val CLAUDE = "claude"
    const val CODEX = "codex"
    const val AGY = "agy"
    const val GEMINI = "gemini"
    val all = setOf(CLAUDE, CODEX, AGY, GEMINI)

    fun label(id: String): String = when (id) {
        CLAUDE -> "Claude"
        CODEX -> "Codex"
        AGY -> "Gemini"
        GEMINI -> "Gemini CLI"
        else -> id
    }

    fun colorHex(id: String): String = when (id) {
        CLAUDE -> "#e0875f"
        CODEX -> "#3fcf9a"
        AGY -> "#5b9cf5"
        GEMINI -> "#b08cf2"
        else -> "#8e8e93"
    }
}

/** Machine features from `hello.machine.features` the app reads. */
object BridgeFeature {
    /** `group.parent` and `parentId`: one level of nested groups. */
    const val GROUPS_NEST = "groups.nest"
    /** Every connected terminal source supports groups (pty included). */
    const val GROUPS_ANY = "groups.any"
}

/**
 * The sentence the user sees for a failed request: the bridge's own `error` sentence, tidied, or plain
 * words for the code when the bridge sent none. Never a raw code like `E_UNSUPPORTED`.
 */
object FriendlyErrors {
    private val CODE = Regex("^E_[A-Z0-9_]+$")
    private val CODE_PREFIX = Regex("^E_[A-Z0-9_]+:\\s*")

    fun text(message: String?, code: String?): String {
        StartErrors.text(code)?.let { return it }
        val m = message?.trim()?.replace(CODE_PREFIX, "")?.trim().orEmpty()
        if (m.isEmpty() || CODE.matches(m)) return forCode(code)
        val first = m.first().uppercaseChar() + m.drop(1)
        return if (first.last() in ".!?") first else "$first."
    }

    fun forCode(code: String?): String = when (code) {
        "E_UNSUPPORTED" -> "Your computer can't do that in this terminal."
        "E_SOURCE_MISMATCH" -> "That tab and that group are in different terminals, so it can't move there."
        "E_NOT_FOUND" -> "That tab or group is no longer open."
        else -> "Your computer couldn't do that. Try again."
    }
}

/** Plain words for `claude.start` and `tab.create` error codes. */
object StartErrors {
    fun text(code: String?): String? = when (code) {
        "E_ALREADY_CLAUDE" -> "Claude is already running in this tab."
        "E_ALREADY_AGENT" -> "An agent is already running in this tab."
        "E_NOT_SHELL" -> "Close the running program first."
        "E_TARGET_CHANGED" -> "The tab changed. Try again."
        else -> null
    }
}
