package dev.clusty.app.protocol

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Tool and args parsed from the signed approval bytes `"pajama-action-v1\n" + tool + "\n" + json`.
 * The approval sheet renders from these, never from `summary`. Same rules as AgentApproval.signedAction
 * and SignedArgs in ios/Pajama/Net/Protocol.swift.
 */
data class SignedAction(val tool: String, val args: JsonObject) {
    fun string(k: String): String? = when (val v = args[k]) {
        null, is JsonNull -> null
        is JsonPrimitive -> v.content
        is JsonArray -> v.joinToString(", ") { (it as? JsonPrimitive)?.content ?: it.toString() }
        else -> v.toString()
    }

    fun flag(k: String): Boolean? = args[k].jsonBoolOrNull()

    companion object {
        const val PREFIX = "pajama-action-v1"

        fun parse(bytes: ByteArray): SignedAction? {
            val text = String(bytes, Charsets.UTF_8)
            val parts = text.split('\n', limit = 3)
            if (parts.size != 3 || parts[0] != PREFIX) return null
            val obj = runCatching { WireJson.parseToJsonElement(parts[2]) as? JsonObject }.getOrNull() ?: return null
            return SignedAction(parts[1], obj)
        }
    }
}

/** Fields of the signed args the approval sheet must always show. */
object SignedArgs {
    private enum class Kind { Str, Bool, Strings }

    /** The brief template fields the gate signs next to a task, in display order. */
    val briefKeys = listOf(
        "objective" to "Objective", "context" to "Context", "output" to "Output",
        "boundaries" to "Boundaries", "done" to "Done when", "budget" to "Budget",
    )
    private val brief: Map<String, Kind> = briefKeys.associate { it.first to Kind.Str }

    private val shown: Map<String, Map<String, Kind>> = mapOf(
        "send_to_terminal" to mapOf(
            "sessionId" to Kind.Str, "tabId" to Kind.Str, "text" to Kind.Str, "key" to Kind.Str, "job" to Kind.Str,
            "kind" to Kind.Str, "waiting" to Kind.Bool, "statusOk" to Kind.Bool, "task" to Kind.Str,
        ) + brief,
        "spawn_worker" to mapOf("group" to Kind.Str, "title" to Kind.Str, "cwd" to Kind.Str, "prompt" to Kind.Str, "task" to Kind.Str) + brief,
        "close_tab" to mapOf("tabId" to Kind.Str, "jobs" to Kind.Strings),
    )

    /** The hand-off label of send_to_terminal and spawn_worker. Signed, so always shown. */
    fun task(a: SignedAction): String? {
        if (a.tool != "send_to_terminal" && a.tool != "spawn_worker") return null
        val t = a.args["task"] ?: return null
        return (t as? JsonPrimitive)?.takeIf { it.isString }?.content ?: t.toString()
    }

    /** Signed keys that may hold real line breaks (a spawn_worker brief is multi-line by design). */
    fun allowsNewlines(tool: String, key: String): Boolean =
        tool == "spawn_worker" && (key == "prompt" || (key != "budget" && brief.containsKey(key)))

    /**
     * Signed keys the sheet would not show faithfully: unknown keys or values of a type it can't render.
     * Non-empty blocks Allow: nothing may be signed unseen. Unknown tools are shown as raw JSON, so [].
     */
    fun unshown(a: SignedAction): List<String> {
        val kinds = shown[a.tool] ?: return emptyList()
        return a.args.keys.sorted().filter { k ->
            val kind = kinds[k] ?: return@filter true
            val v: JsonElement = a.args[k] ?: return@filter true
            if (v is JsonNull) return@filter false
            when (kind) {
                Kind.Str -> !(v is JsonPrimitive && v.isString)
                Kind.Bool -> v.jsonBoolOrNull() == null
                Kind.Strings -> !(v is JsonArray && v.all { it is JsonPrimitive && it.isString })
            }
        }
    }
}

/** Makes invisible and control characters visible as <U+XXXX> so nothing hides in an approval. */
object HiddenChars {
    private val ignorable = listOf(
        0x00AD..0x00AD, 0x034F..0x034F, 0x061C..0x061C, 0x115F..0x1160, 0x17B4..0x17B5, 0x180B..0x180F,
        0x200B..0x200F, 0x202A..0x202E, 0x2060..0x206F, 0x3164..0x3164, 0xFE00..0xFE0F, 0xFEFF..0xFEFF,
        0xFFA0..0xFFA0, 0xFFF0..0xFFF8, 0x1BCA0..0x1BCA3, 0x1D173..0x1D17A, 0xE0000..0xE0FFF,
    )

    fun isHidden(cp: Int): Boolean {
        val type = Character.getType(cp)
        if (type == Character.CONTROL.toInt() || type == Character.FORMAT.toInt()) return true
        if (cp == 0x2028 || cp == 0x2029 || cp == 0x0085) return true
        return ignorable.any { cp in it }
    }

    fun reveal(s: String, allowNewlines: Boolean = false): String {
        val sb = StringBuilder()
        var i = 0
        while (i < s.length) {
            val cp = s.codePointAt(i)
            if (isHidden(cp) && !(allowNewlines && cp == '\n'.code)) sb.append(String.format("<U+%04X>", cp)) else sb.appendCodePoint(cp)
            i += Character.charCount(cp)
        }
        return sb.toString()
    }

    fun found(a: SignedAction): Boolean {
        fun check(k: String, v: JsonElement): Boolean = when (v) {
            is JsonPrimitive -> v.isString && reveal(v.content, SignedArgs.allowsNewlines(a.tool, k)) != v.content
            is JsonArray -> v.any { check(k, it) }
            is JsonObject -> v.entries.any { (kk, vv) -> reveal(kk) != kk || check(kk, vv) }
        }
        return reveal(a.tool) != a.tool || a.args.entries.any { (k, v) -> reveal(k) != k || check(k, v) }
    }

    /** Runs of more than 2 blank lines become "[N blank lines]", so padding can't push text below the fold. */
    fun collapseBlankRuns(s: String): String {
        val out = ArrayList<String>()
        var blanks = 0
        fun flush() {
            if (blanks > 2) out.add("[$blanks blank lines]") else repeat(blanks) { out.add("") }
            blanks = 0
        }
        for (line in s.split('\n')) {
            if (line.isBlank()) { blanks++; continue }
            flush()
            out.add(line)
        }
        flush()
        return out.joinToString("\n")
    }
}

/** Plain words for the actions an approval can carry, same as the iOS ActionNames and TierBadge. */
object ActionNames {
    fun plain(tool: String): String = when (tool) {
        "send_to_terminal" -> "Type into a terminal"
        "spawn_worker" -> "Start a new agent"
        "close_tab" -> "Close a tab"
        else -> HiddenChars.reveal(tool)
    }

    fun tierLabel(tier: Int): String = when {
        tier <= 1 -> "Low risk"
        tier == 2 -> "Check this"
        else -> "Risky"
    }
}
