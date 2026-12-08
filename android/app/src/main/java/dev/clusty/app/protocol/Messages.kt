package dev.clusty.app.protocol

import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** Keys of `key {sessionId, key}`. */
enum class TermKey(val wire: String) {
    Enter("enter"), Esc("esc"), Tab("tab"), ShiftTab("shift-tab"),
    CtrlC("ctrl-c"), CtrlD("ctrl-d"), CtrlZ("ctrl-z"), CtrlL("ctrl-l"),
    Up("up"), Down("down"), Left("left"), Right("right"),
    Backspace("backspace"), PgUp("pgup"), PgDn("pgdn"),
}

/** Every request the app sends. Encoded flat: `{t, id?, ...fields}`, keys sorted like the iOS encoder. */
sealed class ClientRequest(val type: String) {
    data class Pair(val name: String, val pubkey: String, val approvalPubkey: String, val watchApprovalPubkey: String, val mac: String) : ClientRequest("pair")
    data class Auth(val deviceId: String, val sig: String) : ClientRequest("auth")
    data object Snapshot : ClientRequest("snapshot")
    data class Subscribe(val sessionId: String) : ClientRequest("subscribe")
    data class Unsubscribe(val sessionId: String) : ClientRequest("unsubscribe")
    data class Input(val sessionId: String, val text: String) : ClientRequest("input")
    data class Key(val sessionId: String, val key: TermKey) : ClientRequest("key")
    data class Scrollback(val sessionId: String, val lines: Int) : ClientRequest("scrollback")
    data class TabCreate(val groupId: String? = null, val cwd: String? = null, val command: String? = null, val claude: Boolean = false) : ClientRequest("tab.create")
    data class ClaudeStart(val sessionId: String) : ClientRequest("claude.start")
    data class TabClose(val tabId: String) : ClientRequest("tab.close")
    data class TabRename(val tabId: String, val title: String) : ClientRequest("tab.rename")
    data class TabFocus(val tabId: String) : ClientRequest("tab.focus")
    /** `groupId` null = ungroup, sent as an explicit JSON null like iOS. */
    data class TabMove(val tabId: String, val groupId: String?) : ClientRequest("tab.move")
    /** Without `tabIds` an iTerm2 bridge opens a fresh tab for the group (iTerm2 can't hold an empty one). */
    data class GroupCreate(val name: String, val color: String, val tabIds: List<String>? = null) : ClientRequest("group.create")
    data class GroupRename(val groupId: String, val name: String) : ClientRequest("group.rename")
    data class GroupColor(val groupId: String, val color: String) : ClientRequest("group.color")
    data class GroupDelete(val groupId: String) : ClientRequest("group.delete")
    /** Nest in a top-level group, or `parentId` null = make top-level (an explicit JSON null). */
    data class GroupParent(val groupId: String, val parentId: String?) : ClientRequest("group.parent")
    data class AgentApprove(val approvalId: String, val allow: Boolean, val sig: String, val key: String) : ClientRequest("agent.approve")
    data object TokenRefresh : ClientRequest("token.refresh")
    data object Ping : ClientRequest("ping")

    /** Payload fields besides `t` and `id`. */
    fun fields(): Map<String, JsonElement> = when (this) {
        is Pair -> mapOf("name" to s(name), "pubkey" to s(pubkey), "approvalPubkey" to s(approvalPubkey), "watchApprovalPubkey" to s(watchApprovalPubkey), "mac" to s(mac))
        is Auth -> mapOf("deviceId" to s(deviceId), "sig" to s(sig))
        Snapshot, TokenRefresh, Ping -> emptyMap()
        is Subscribe -> mapOf("sessionId" to s(sessionId))
        is Unsubscribe -> mapOf("sessionId" to s(sessionId))
        is Input -> mapOf("sessionId" to s(sessionId), "text" to s(text))
        is Key -> mapOf("sessionId" to s(sessionId), "key" to s(key.wire))
        is Scrollback -> mapOf("sessionId" to s(sessionId), "lines" to JsonPrimitive(lines))
        is TabCreate -> buildMap {
            groupId?.let { put("groupId", s(it)) }
            cwd?.let { put("cwd", s(it)) }
            command?.let { put("command", s(it)) }
            if (claude) put("claude", JsonPrimitive(true))
        }
        is ClaudeStart -> mapOf("sessionId" to s(sessionId))
        is TabClose -> mapOf("tabId" to s(tabId))
        is TabRename -> mapOf("tabId" to s(tabId), "title" to s(title))
        is TabFocus -> mapOf("tabId" to s(tabId))
        is TabMove -> mapOf("tabId" to s(tabId), "groupId" to (groupId?.let(::s) ?: JsonNull))
        is GroupCreate -> buildMap {
            put("name", s(name))
            put("color", s(color))
            tabIds?.takeIf { it.isNotEmpty() }?.let { ids -> put("tabIds", JsonArray(ids.map(::s))) }
        }
        is GroupRename -> mapOf("groupId" to s(groupId), "name" to s(name))
        is GroupColor -> mapOf("groupId" to s(groupId), "color" to s(color))
        is GroupDelete -> mapOf("groupId" to s(groupId))
        is GroupParent -> mapOf("groupId" to s(groupId), "parentId" to (parentId?.let(::s) ?: JsonNull))
        is AgentApprove -> mapOf("approvalId" to s(approvalId), "allow" to JsonPrimitive(allow), "sig" to s(sig), "key" to s(key))
    }

    /** Reply timeout in seconds. Starting Claude waits for the new shell, so it gets longer. */
    val timeoutS: Long
        get() = when (this) {
            is ClaudeStart -> 30
            is TabCreate -> if (claude) 60 else 15
            else -> 15
        }

    fun encode(id: String?): String {
        val all = HashMap(fields())
        all["t"] = s(type)
        if (id != null) all["id"] = s(id)
        return JsonObject(all.toSortedMap()).toString()
    }

    private companion object {
        fun s(v: String) = JsonPrimitive(v)
    }
}

/** Everything the bridge sends. */
sealed interface ServerEvent {
    data class HelloEvent(val hello: Hello) : ServerEvent
    data class TreeEvent(val tree: Tree) : ServerEvent
    data class FrameEvent(val frame: ScreenFrame) : ServerEvent
    data class NoticeEvent(val notice: Notice) : ServerEvent
    data class AgentMsgEvent(val msg: AgentMsg) : ServerEvent
    data class AgentStatusEvent(val status: AgentStatus) : ServerEvent
    data class Approval(val approval: AgentApproval) : ServerEvent
    data class ApprovalCancelled(val cancel: ApprovalCancel) : ServerEvent
    /** Reply to a request: the raw object so the caller decodes what it expects. */
    data class Ok(val id: String?, val body: JsonObject) : ServerEvent
    data class Err(val id: String?, val message: String, val code: String?) : ServerEvent
    data class Unknown(val type: String) : ServerEvent

    companion object {
        /** Throws only when the text is not a JSON object with a string `t`. */
        fun decode(text: String): ServerEvent {
            val obj = WireJson.parseToJsonElement(text).jsonObject
            val t = (obj["t"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: throw IllegalArgumentException("no t")
            val id = (obj["id"] as? JsonPrimitive)?.contentOrNull
            fun <T> push(ser: KSerializer<T>, wrap: (T) -> ServerEvent): ServerEvent =
                runCatching { wrap(WireJson.decodeFromJsonElement(ser, obj)) }.getOrElse { Unknown("$t (malformed)") }
            return when (t) {
                "hello" -> HelloEvent(WireJson.decodeFromJsonElement(Hello.serializer(), obj))
                "tree" -> push(Tree.serializer(), ::TreeEvent)
                "frame" -> push(ScreenFrame.serializer(), ::FrameEvent)
                "notice" -> push(Notice.serializer(), ::NoticeEvent)
                "agent.msg" -> push(AgentMsg.serializer(), ::AgentMsgEvent)
                "agent.status" -> push(AgentStatus.serializer(), ::AgentStatusEvent)
                // An approval that does not decode is dropped, so nothing is approved by accident.
                "agent.approval" -> push(AgentApproval.serializer(), ::Approval)
                "agent.approval.cancel" -> push(ApprovalCancel.serializer(), ::ApprovalCancelled)
                "ok" -> Ok(id, obj)
                "err" -> {
                    val e = runCatching { WireJson.decodeFromJsonElement(ErrReply.serializer(), obj) }.getOrNull()
                    Err(id, e?.text ?: FriendlyErrors.forCode(null), e?.code)
                }
                else -> Unknown(t)
            }
        }
    }
}

inline fun <reified T> JsonObject.decodeAs(ser: KSerializer<T>): T = WireJson.decodeFromJsonElement(ser, this)

fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.content

fun JsonElement.asObjectOrNull(): JsonObject? = this as? JsonObject

/** A JSON boolean only (`true`/`false`), never a string or number that happens to read as one. */
fun JsonElement?.jsonBoolOrNull(): Boolean? {
    val p = this as? JsonPrimitive ?: return null
    if (p is JsonNull || p.isString) return null
    return p.jsonPrimitive.content.toBooleanStrictOrNull()
}
