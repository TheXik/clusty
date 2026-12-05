package dev.clusty.app.relay

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto

/** Room id and every key Clusty v2 derives (docs/relay-protocol.md section 2), port of keys.ts. */
object RelayKeys {
    const val ROOM_LABEL = "clusty-room"
    const val ADMIT_LABEL = "clusty/v2 admit"

    /** roomId = SHA-256(lp("clusty-room") || lp(rs) || lp(pid)), 32 bytes. Sent as lowercase hex in X-Clusty-Room. */
    fun roomId(rs: ByteArray, pid: ByteArray): ByteArray {
        require(rs.size == 32) { "rs must be 32 bytes" }
        require(pid.size == 16) { "pid must be 16 bytes" }
        return Crypto.sha256(Bytes.concat(Bytes.lp(ROOM_LABEL), Bytes.lp(rs), Bytes.lp(pid)))
    }

    fun derive(ikm: ByteArray, salt: ByteArray, info: String, len: Int = 32): ByteArray = Crypto.hkdf(ikm, salt, info, len)

    class AdmitKey(val seed: ByteArray) {
        val publicKey: ByteArray = Crypto.ed25519Public(seed)
    }

    /** The bridge's admission key (here for the reference vectors only). */
    fun bridgeAdmitKey(bridgeStaticSecret: ByteArray, room: ByteArray) = AdmitKey(derive(bridgeStaticSecret, room, "clusty/v2 bridge-admit"))

    /** The one-time pairing admission key, from the QR secret `s`. */
    fun pairAdmitKey(s: ByteArray, room: ByteArray) = AdmitKey(derive(s, room, "clusty/v2 pair-admit"))

    /** Everything derived from the phone's 32-byte roomSecret. */
    class RoomKeys(val phoneAdmit: AdmitKey, val pushEncKey: ByteArray, val collapseKey: ByteArray)

    fun roomKeys(roomSecret: ByteArray, room: ByteArray): RoomKeys {
        require(roomSecret.size == 32) { "roomSecret must be 32 bytes" }
        return RoomKeys(
            phoneAdmit = AdmitKey(derive(roomSecret, room, "clusty/v2 phone-admit")),
            pushEncKey = derive(roomSecret, room, "clusty/v2 push-enc"),
            collapseKey = derive(roomSecret, room, "clusty/v2 push-collapse"),
        )
    }

    /** lp("clusty/v2 admit") || lp(role) || lp(nonce) || lp(roomId). */
    fun admitMessage(role: String, nonce: ByteArray, room: ByteArray): ByteArray =
        Bytes.concat(Bytes.lp(ADMIT_LABEL), Bytes.lp(role), Bytes.lp(nonce), Bytes.lp(room))

    fun signAdmission(key: AdmitKey, role: String, nonce: ByteArray, room: ByteArray): ByteArray =
        Crypto.ed25519Sign(key.seed, admitMessage(role, nonce, room))

    fun verifyAdmission(verifier: ByteArray, role: String, nonce: ByteArray, room: ByteArray, sig: ByteArray): Boolean =
        Crypto.ed25519Verify(verifier, admitMessage(role, nonce, room), sig)
}
