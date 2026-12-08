package dev.clusty.app.push

import dev.clusty.app.relay.PushContent
import dev.clusty.app.relay.PushCrypto

/** One room the phone can open pushes for: its id and the push key derived at pairing. */
class PushRoom(val roomId: ByteArray, val pushEncKey: ByteArray, val machineName: String)

/**
 * Turns an FCM data message into what the notification shows. The FCM service (not wired in this MVP,
 * see android/README.md "Push") hands `RemoteMessage.data` to [decrypt] and posts the result.
 */
interface PushDecryptor {
    fun decrypt(data: Map<String, String>): DecryptedPush
}

sealed interface DecryptedPush {
    data class Opened(val content: PushContent, val room: PushRoom) : DecryptedPush
    /** Not ours, malformed or no key opened it: show the fixed generic alert, never raw data. */
    data object Generic : DecryptedPush

    companion object {
        const val GENERIC_TITLE = "Clusty"
        const val GENERIC_BODY = "New activity"
    }
}

/**
 * docs/relay-protocol.md section 11: FCM data `{c: <ct>, v: "2", cid?}`. The phone may be paired with
 * several bridges, so it tries the key of each room until one opens the box. The AEAD tag makes a
 * wrong key fail cleanly. Never logs the plaintext.
 */
class RoomPushDecryptor(private val rooms: () -> List<PushRoom>) : PushDecryptor {
    override fun decrypt(data: Map<String, String>): DecryptedPush {
        if (data["v"] != "2") return DecryptedPush.Generic
        val ct = data["c"]?.takeIf { it.length in 40..PushCrypto.PUSH_CT_MAX } ?: return DecryptedPush.Generic
        for (r in rooms()) {
            val content = runCatching { PushCrypto.open(r.pushEncKey, r.roomId, ct) }.getOrNull() ?: continue
            return DecryptedPush.Opened(sanitize(content), r)
        }
        return DecryptedPush.Generic
    }

    /** Fixed phrases from the bridge, but still: one line, bounded, no control characters. */
    private fun sanitize(c: PushContent): PushContent {
        fun clean(s: String, max: Int) = s.filter { !Character.isISOControl(it) }.take(max)
        return c.copy(title = clean(c.title, 80), body = clean(c.body, 240), subtitle = c.subtitle?.let { clean(it, 120) }?.takeIf { it.isNotBlank() })
    }
}
