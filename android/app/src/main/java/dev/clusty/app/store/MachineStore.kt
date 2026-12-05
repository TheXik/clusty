package dev.clusty.app.store

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto
import dev.clusty.app.push.PushRoom
import dev.clusty.app.relay.RelayKeys
import dev.clusty.app.security.SecretBox
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/** One paired computer. Direct mode keeps the endpoint and the pinned certificate, relay mode the room secrets. */
@Serializable
data class PairedMachine(
    /** 8 hex chars, names this machine's three Keystore keys. */
    val slot: String,
    val mode: String,
    val deviceId: String,
    val pairedAtMs: Long,
    val name: String,
    // direct (v1)
    val host: String? = null,
    val ip: String? = null,
    val port: Int? = null,
    val fingerprint: String? = null,
    // relay (v2)
    val relayUrl: String? = null,
    val rs: String? = null,
    val pid: String? = null,
    val phoneStaticSecret: String? = null,
    val roomSecret: String? = null,
) {
    val isRelay: Boolean get() = mode == MODE_RELAY
    val hosts: List<String> get() = listOfNotNull(host, ip)

    val roomId: ByteArray? get() = if (isRelay) RelayKeys.roomId(Bytes.fromB64(rs!!), Bytes.fromB64(pid!!)) else null

    fun roomKeys(): RelayKeys.RoomKeys? = roomId?.let { RelayKeys.roomKeys(Bytes.fromB64(roomSecret!!), it) }

    fun phoneStatic(): Crypto.X25519KeyPair = Crypto.x25519FromSecret(Bytes.fromB64(phoneStaticSecret!!))

    fun pushRoom(): PushRoom? = roomKeys()?.let { PushRoom(roomId!!, it.pushEncKey, name) }

    /** Where it connects, for settings. */
    val endpoint: String
        get() = if (isRelay) (relayUrl ?: "") else "${host ?: ""}:${port ?: 7878}"

    companion object {
        const val MODE_DIRECT = "direct"
        const val MODE_RELAY = "relay"
    }
}

/** The paired machines, encrypted at rest in [SecretBox]. */
class MachineStore(private val box: SecretBox) {
    private val json = Json { ignoreUnknownKeys = true }
    private val ser = ListSerializer(PairedMachine.serializer())

    fun load(): List<PairedMachine> = runCatching {
        box.read(FILE)?.let { json.decodeFromString(ser, String(it, Charsets.UTF_8)) }
    }.getOrNull() ?: emptyList()

    fun save(list: List<PairedMachine>) = box.write(FILE, json.encodeToString(ser, list).toByteArray(Charsets.UTF_8))

    fun upsert(m: PairedMachine) = save(load().filter { it.slot != m.slot } + m)

    fun remove(slot: String) = save(load().filter { it.slot != slot })

    companion object {
        private const val FILE = "machines.json.enc"

        fun newSlot(existing: Collection<String>): String {
            while (true) {
                val s = Bytes.hex(Bytes.random(4))
                if (s !in existing) return s
            }
        }
    }
}
