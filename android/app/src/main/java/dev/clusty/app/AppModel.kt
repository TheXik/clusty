package dev.clusty.app

import android.app.Application
import android.os.Build
import android.provider.Settings
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.UserNotAuthenticatedException
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.clusty.app.crypto.Bytes
import dev.clusty.app.mock.MockBridge
import dev.clusty.app.net.AuthSigner
import dev.clusty.app.net.BridgeClient
import dev.clusty.app.net.BridgeException
import dev.clusty.app.net.BridgeService
import dev.clusty.app.net.ConnectionState
import dev.clusty.app.net.DirectPipe
import dev.clusty.app.net.MessagePipe
import dev.clusty.app.net.NeedsUnlockException
import dev.clusty.app.net.Pairer
import dev.clusty.app.net.RelayPipe
import dev.clusty.app.net.RelayTarget
import dev.clusty.app.pairing.PairKeys
import dev.clusty.app.pairing.PairingLink
import dev.clusty.app.protocol.AgentApproval
import dev.clusty.app.protocol.ClientRequest
import dev.clusty.app.protocol.FriendlyErrors
import dev.clusty.app.protocol.MachineInfo
import dev.clusty.app.protocol.ScreenFrame
import dev.clusty.app.protocol.ServerEvent
import dev.clusty.app.protocol.TabGroup
import dev.clusty.app.protocol.TermKey
import dev.clusty.app.protocol.TermTab
import dev.clusty.app.protocol.Tree
import dev.clusty.app.push.PushDecryptor
import dev.clusty.app.push.RoomPushDecryptor
import dev.clusty.app.security.DeviceKeys
import dev.clusty.app.security.KeyRole
import dev.clusty.app.security.SecretBox
import dev.clusty.app.store.MachineStore
import dev.clusty.app.store.PairedMachine
import dev.clusty.app.wire.WireMessage
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import java.security.Signature

sealed interface Screen {
    data object Pairing : Screen
    data object Home : Screen
    data class Terminal(val tabId: String, val sessionId: String) : Screen
    data object Settings : Screen
}

/** What the activity provides for fingerprint, face or screen lock prompts. */
interface BiometricHost {
    /** A plain unlock: makes the 300 s auth key usable. */
    suspend fun unlock(title: String, subtitle: String): Boolean
    /** Unlocks one signature of a per-use key (the approval key). Null when the user cancelled. */
    suspend fun unlockSignature(title: String, subtitle: String, signature: Signature): Signature?
}

class AppModel(app: Application) : AndroidViewModel(app) {
    private val store = MachineStore(SecretBox(app))

    var machines by mutableStateOf(listOf<PairedMachine>()); private set
    var currentSlot by mutableStateOf<String?>(null); private set
    var isDemo by mutableStateOf(false); private set
    var screen by mutableStateOf<Screen>(Screen.Pairing)
    var connection by mutableStateOf<ConnectionState>(ConnectionState.Idle); private set
    var tree by mutableStateOf(Tree.Empty); private set
    var machineInfo by mutableStateOf<MachineInfo?>(null); private set
    val frames = mutableStateMapOf<String, ScreenFrame>()
    val approvals = mutableStateListOf<AgentApproval>()
    /** Approvals whose sheet the user swiped away. They stay under "Needs you" until answered. */
    val dismissedApprovals = mutableStateListOf<String>()
    var toast by mutableStateOf<String?>(null)
    /** A tab or group change the computer refused: its sentence, shown in a dialog until dismissed. */
    var alert by mutableStateOf<String?>(null)

    // Pairing
    var pendingLink by mutableStateOf<PairingLink?>(null)
    var pairingSas by mutableStateOf<String?>(null); private set
    /** When the code appeared. An ok faster than anyone can type 6 digits is refused. */
    private var sasShownAt: Long? = null
    var typedOnMac by mutableStateOf(false); private set
    var pairingBusy by mutableStateOf(false); private set
    var pairingError by mutableStateOf<String?>(null)

    var biometric: BiometricHost? = null
    private var service: BridgeService? = null
    private var collectJobs: List<Job> = emptyList()
    private var pairEvents: Channel<PairEvent>? = null
    private var pairJob: Job? = null

    val current: PairedMachine? get() = machines.firstOrNull { it.slot == currentSlot }

    /** What the UI calls the connected machine. */
    val machineName: String
        get() = if (isDemo) MockBridge.DEMO_NAME else cleanName(machineInfo?.name) ?: current?.name ?: "Computer"

    /** `hello.machine.features` of the connected computer. */
    val features: Set<String> get() = machineInfo?.features?.toSet() ?: emptySet()

    /** For the FCM data message handler once Firebase is configured (README "Push"). */
    val pushDecryptor: PushDecryptor = RoomPushDecryptor { store.load().mapNotNull { it.pushRoom() } }

    init {
        machines = store.load()
        currentSlot = machines.firstOrNull()?.slot
        if (current != null) {
            screen = Screen.Home
            connect()
        }
    }

    // MARK: Connection

    private fun connect() {
        disconnect()
        val m = current ?: return
        val client = BridgeClient(viewModelScope, m.deviceId, opener(m), authSigner(m.slot), m.name)
        attach(client)
    }

    private fun attach(s: BridgeService) {
        service = s
        collectJobs = listOf(
            viewModelScope.launch { s.state.collect { connection = it } },
            viewModelScope.launch { s.events.collect(::handle) },
        )
        s.start()
    }

    private fun disconnect() {
        collectJobs.forEach { it.cancel() }
        collectJobs = emptyList()
        service?.stop()
        service = null
        tree = Tree.Empty
        machineInfo = null
        frames.clear()
        approvals.clear()
        connection = ConnectionState.Idle
    }

    private fun opener(m: PairedMachine): suspend () -> MessagePipe = if (m.isRelay) {
        {
            val keys = m.roomKeys()!!
            RelayPipe.connect(RelayTarget(m.relayUrl!!, Bytes.fromB64(m.rs!!), Bytes.fromB64(m.pid!!), m.phoneStatic(), keys.phoneAdmit))
        }
    } else {
        var i = 0
        {
            // MagicDNS name first, the tailnet IP second, then round again.
            val hosts = m.hosts
            val host = hosts[i % hosts.size]
            i++
            DirectPipe.open(host, m.port ?: 7878, m.fingerprint!!)
        }
    }

    private fun authSigner(slot: String) = AuthSigner { message ->
        try {
            val sig = DeviceKeys.signature(KeyRole.Auth, slot)
            sig.update(Bytes.utf8(message))
            sig.sign()
        } catch (e: UserNotAuthenticatedException) {
            throw NeedsUnlockException()
        } catch (e: KeyPermanentlyInvalidatedException) {
            throw BridgeException("This phone's key was reset by a screen lock change. Pair again.")
        }
    }

    /** Runs the unlock prompt, then reconnects. Called from the lock card and on app resume. */
    fun unlockAndConnect() {
        viewModelScope.launch {
            val ok = biometric?.unlock("Unlock Clusty", "Connect to $machineName") ?: false
            if (ok) service?.retryNow()
        }
    }

    fun onResume() {
        when (connection) {
            is ConnectionState.Offline -> service?.retryNow()
            else -> {}
        }
    }

    private fun handle(ev: ServerEvent) {
        when (ev) {
            is ServerEvent.HelloEvent -> {
                machineInfo = ev.hello.machine
                val name = cleanName(ev.hello.machine?.name)
                val m = current
                if (!isDemo && m != null && name != null && name != m.name) {
                    val updated = m.copy(name = name)
                    runCatching { store.upsert(updated) }
                    machines = machines.map { if (it.slot == m.slot) updated else it }
                }
            }
            is ServerEvent.TreeEvent -> tree = ev.tree
            is ServerEvent.FrameEvent -> frames[ev.frame.sessionId] = ev.frame
            is ServerEvent.NoticeEvent -> toast = ev.notice.text
            is ServerEvent.Approval -> {
                approvals.removeAll { it.approvalId == ev.approval.approvalId }
                approvals.add(ev.approval)
            }
            is ServerEvent.ApprovalCancelled -> approvals.removeAll { it.approvalId == ev.cancel.approvalId }
            is ServerEvent.Err -> toast = FriendlyErrors.text(ev.message, ev.code)
            else -> {}
        }
    }

    // MARK: Terminal actions

    fun openTab(tab: TermTab) {
        val s = tab.primary ?: return
        screen = Screen.Terminal(tab.id, s.id)
        service?.send(ClientRequest.Subscribe(s.id))
    }

    fun closeTerminal(sessionId: String) {
        service?.send(ClientRequest.Unsubscribe(sessionId))
        screen = Screen.Home
    }

    fun sendText(sessionId: String, text: String, submit: Boolean) {
        if (text.isNotEmpty()) service?.send(ClientRequest.Input(sessionId, text))
        if (submit) service?.send(ClientRequest.Key(sessionId, TermKey.Enter))
    }

    fun sendKey(sessionId: String, key: TermKey) = service?.send(ClientRequest.Key(sessionId, key))

    fun newTab(claude: Boolean, groupId: String? = null) = launchRequest(if (claude) "Starting Claude…" else null) {
        val r = it.request(ClientRequest.TabCreate(groupId = groupId, claude = claude))
        if (claude && r["trusted"]?.toString() == "false") toast = "Answer Claude's trust prompt in the terminal"
    }

    fun startClaude(sessionId: String) = launchRequest("Starting Claude…") {
        it.request(ClientRequest.ClaudeStart(sessionId))
    }

    fun closeTab(tabId: String) = launchRequest(null) { it.request(ClientRequest.TabClose(tabId)) }

    // MARK: Tabs and groups (the iOS HomeView menus)

    fun renameTab(tabId: String, title: String) {
        val t = title.trim()
        if (t.isNotEmpty()) perform(ClientRequest.TabRename(tabId, t))
    }

    /** `groupId` null = ungroup. */
    fun moveTab(tabId: String, groupId: String?) = perform(ClientRequest.TabMove(tabId, groupId))

    /** Raises the tab in its terminal on the computer. */
    fun showOnComputer(tab: TermTab) = perform(ClientRequest.TabFocus(tab.id), done = "Shown on $machineName")

    /** `tabIds` null or empty: an iTerm2 bridge opens a fresh tab for the group. */
    fun createGroup(name: String, color: String, tabIds: List<String>? = null) {
        val n = name.trim()
        if (n.isNotEmpty()) perform(ClientRequest.GroupCreate(n, color, tabIds?.takeIf { it.isNotEmpty() }))
    }

    /** Sends only what changed: a rename, a recolor, or both in that order. */
    fun editGroup(group: TabGroup, name: String, color: String) {
        val n = name.trim()
        val reqs = listOfNotNull(
            ClientRequest.GroupRename(group.id, n).takeIf { n.isNotEmpty() && n != group.name },
            ClientRequest.GroupColor(group.id, color).takeIf { !color.equals(group.safeColor, ignoreCase = true) },
        )
        if (reqs.isNotEmpty()) perform(*reqs.toTypedArray())
    }

    /** Its tabs stay open and become ungrouped. */
    fun deleteGroup(groupId: String) = perform(ClientRequest.GroupDelete(groupId))

    /** Nest in a top-level group, or `parentId` null = make top-level. */
    fun nestGroup(groupId: String, parentId: String?) = perform(ClientRequest.GroupParent(groupId, parentId))

    /**
     * Sends the requests in order and stops at the first refusal. A refusal shows the bridge's own
     * sentence in a dialog (FriendlyErrors), never a code. `done` is a short confirmation toast.
     */
    private fun perform(vararg reqs: ClientRequest, done: String? = null) {
        val s = service ?: run { alert = "Not connected to your computer."; return }
        viewModelScope.launch {
            try {
                for (r in reqs) s.request(r)
                done?.let { toast = it }
            } catch (e: BridgeException) {
                alert = FriendlyErrors.text(e.message, e.code)
            }
        }
    }

    private fun launchRequest(progress: String?, block: suspend (BridgeService) -> Unit) {
        val s = service ?: return
        viewModelScope.launch {
            progress?.let { toast = it }
            try {
                block(s)
            } catch (e: BridgeException) {
                toast = FriendlyErrors.text(e.message, e.code)
            }
        }
    }

    // MARK: Approvals

    /** The approval the sheet shows: the oldest one that is neither expired nor swiped away. */
    val visibleApproval: AgentApproval?
        get() = approvals.firstOrNull { !it.isExpired() && it.approvalId !in dismissedApprovals }

    fun dismissApproval(a: AgentApproval) {
        if (a.approvalId !in dismissedApprovals) dismissedApprovals.add(a.approvalId)
    }

    fun reviewApproval(a: AgentApproval) {
        dismissedApprovals.remove(a.approvalId)
    }

    /**
     * Signs `"pajama-approve-v1|" + approvalId + "|" + hex(sha256(actionBytes)) + "|" + allow` with the
     * approval key, one BiometricPrompt per decision (the key is per-use), then sends `agent.approve`.
     */
    fun decide(approval: AgentApproval, allow: Boolean) {
        val s = service ?: return
        viewModelScope.launch {
            if (isDemo) {
                approvals.removeAll { it.approvalId == approval.approvalId }
                runCatching { s.request(ClientRequest.AgentApprove(approval.approvalId, allow, "", "approval")) }
                return@launch
            }
            val bytes = approval.actionBytes ?: run { toast = "The signed action is unreadable."; return@launch }
            val slot = currentSlot ?: return@launch
            try {
                val sig = DeviceKeys.signature(KeyRole.Approval, slot)
                val unlocked = biometric?.unlockSignature(
                    if (allow) "Allow this action" else "Deny this action",
                    "On $machineName",
                    sig,
                ) ?: return@launch
                unlocked.update(Bytes.utf8(WireMessage.approve(approval.approvalId, bytes, allow)))
                val der = unlocked.sign()
                approvals.removeAll { it.approvalId == approval.approvalId }
                s.request(ClientRequest.AgentApprove(approval.approvalId, allow, Bytes.b64(der), "approval"))
            } catch (e: KeyPermanentlyInvalidatedException) {
                toast = "Your fingerprints or face changed, so the approval key was reset. Pair again."
            } catch (e: BridgeException) {
                toast = e.message
            } catch (e: Exception) {
                toast = e.message ?: "Could not sign."
            }
        }
    }

    // MARK: Pairing

    private sealed interface PairEvent {
        data object Typed : PairEvent
        class Result(val r: kotlin.Result<String>) : PairEvent
    }

    fun confirmTypedOnMac() {
        typedOnMac = true
        pairEvents?.trySend(PairEvent.Typed)
    }

    fun cancelPairing() {
        pairJob?.cancel()
        pairJob = null
        pendingLink = null
        pairingSas = null
        sasShownAt = null
        pairingBusy = false
    }

    fun offerLink(text: String) {
        pairingError = null
        try {
            pendingLink = PairingLink.parse(text)
        } catch (e: Exception) {
            pairingError = e.message
        }
    }

    /**
     * Pairs a computer: three new Keystore keys in a fresh slot, the SAS on screen, and the pairing is
     * saved only after BOTH the user's "I typed it" tap and the bridge's ok, in either order. Typing the
     * code on the computer usually answers before the tap, so an early ok is held until the tap. Only an
     * ok faster than anyone can type (under 3 s after the code appeared) is refused (same rule as iOS).
     */
    fun pair() {
        val link = pendingLink ?: return
        val ctx = getApplication<Application>()
        pairingBusy = true
        pairingError = null
        pairJob = viewModelScope.launch {
            val slot = MachineStore.newSlot(machines.map { it.slot })
            try {
                if (ctx.getSystemService(android.app.KeyguardManager::class.java)?.isDeviceSecure != true) {
                    throw BridgeException("Set a screen lock (PIN, pattern or password) first. Clusty's keys need it.")
                }
                if (biometric?.unlock("Pair this phone", "With ${link.target}") != true) throw BridgeException("Unlock was cancelled.")
                val keys = try {
                    PairKeys(
                        DeviceKeys.create(ctx, KeyRole.Auth, slot),
                        DeviceKeys.create(ctx, KeyRole.Approval, slot),
                        DeviceKeys.create(ctx, KeyRole.Watch, slot),
                    )
                } catch (e: Exception) {
                    throw BridgeException("Set a screen lock with a fingerprint or face first. Clusty's keys need it.")
                }
                val name = deviceName()
                val record: PairedMachine = when (link) {
                    is PairingLink.Direct -> {
                        val o = link.offer
                        pairingSas = o.sas(keys)
                        sasShownAt = System.currentTimeMillis()
                        val deviceId = awaitTypedThenOk { Pairer.pairDirect(o, name, keys) }
                        PairedMachine(
                            slot = slot, mode = PairedMachine.MODE_DIRECT, deviceId = deviceId, pairedAtMs = System.currentTimeMillis(),
                            name = o.macName, host = o.host, ip = o.ip, port = o.port, fingerprint = o.fingerprint,
                        )
                    }
                    is PairingLink.Relay -> {
                        val q = link.qr
                        val secrets = Pairer.RelaySecrets.generate()
                        val deviceId = awaitTypedThenOk { Pairer.pairRelay(q, name, keys, secrets, onSas = { pairingSas = it; sasShownAt = System.currentTimeMillis() }) }
                        PairedMachine(
                            slot = slot, mode = PairedMachine.MODE_RELAY, deviceId = deviceId, pairedAtMs = System.currentTimeMillis(),
                            name = "Computer", relayUrl = q.relay, rs = Bytes.b64url(q.rs), pid = Bytes.b64url(q.pid),
                            phoneStaticSecret = Bytes.b64url(secrets.phoneStatic.secretKey), roomSecret = Bytes.b64url(secrets.roomSecret),
                        )
                    }
                }
                store.upsert(record)
                machines = store.load()
                leaveDemoSilently()
                currentSlot = slot
                pendingLink = null
                screen = Screen.Home
                connect()
            } catch (e: kotlinx.coroutines.CancellationException) {
                DeviceKeys.deleteAll(slot)
                throw e
            } catch (e: Exception) {
                DeviceKeys.deleteAll(slot)
                pairingError = e.message ?: "Pairing failed."
            } finally {
                pairingSas = null
                sasShownAt = null
                pairingBusy = false
                typedOnMac = false
            }
        }
    }

    private suspend fun awaitTypedThenOk(pair: suspend () -> String): String {
        typedOnMac = false
        val ch = Channel<PairEvent>(Channel.UNLIMITED)
        pairEvents = ch
        val job = viewModelScope.launch { ch.send(PairEvent.Result(runCatching { pair() })) }
        try {
            var typed = false
            var accepted: String? = null
            while (true) {
                when (val ev = ch.receive()) {
                    PairEvent.Typed -> {
                        typed = true
                        accepted?.let { return it }
                    }
                    is PairEvent.Result -> {
                        val id = ev.r.getOrThrow()
                        if (typed) return id
                        val shown = sasShownAt
                        if (shown != null && System.currentTimeMillis() - shown < MIN_TYPING_MS) {
                            throw BridgeException("That computer accepted before you typed the code, so it may not be yours. Nothing was saved.")
                        }
                        accepted = id
                    }
                }
            }
        } finally {
            job.cancel()
            pairEvents = null
        }
    }

    private fun deviceName(): String {
        val ctx = getApplication<Application>()
        val n = runCatching { Settings.Global.getString(ctx.contentResolver, Settings.Global.DEVICE_NAME) }.getOrNull()
            ?.takeIf { it.isNotBlank() } ?: "${Build.MANUFACTURER} ${Build.MODEL}"
        var out = n.trim()
        while (out.toByteArray(Charsets.UTF_8).size > 100) out = out.dropLast(1)
        return out.ifEmpty { "Android phone" }
    }

    // MARK: Machines and demo

    fun startDemo() {
        disconnect()
        isDemo = true
        screen = Screen.Home
        attach(MockBridge(viewModelScope))
    }

    fun leaveDemo() {
        leaveDemoSilently()
        if (current != null) {
            screen = Screen.Home
            connect()
        } else {
            screen = Screen.Pairing
        }
    }

    private fun leaveDemoSilently() {
        if (!isDemo) return
        disconnect()
        isDemo = false
    }

    fun select(slot: String) {
        leaveDemoSilently()
        currentSlot = slot
        screen = Screen.Home
        connect()
    }

    /** Unpairs one machine: its record and its three keys. Other machines stay paired. */
    fun forget(slot: String) {
        if (slot == currentSlot) disconnect()
        runCatching { store.remove(slot) }
        DeviceKeys.deleteAll(slot)
        machines = store.load()
        if (slot == currentSlot) {
            currentSlot = machines.firstOrNull()?.slot
            if (current != null) connect() else screen = Screen.Pairing
        }
    }

    fun addMachine() {
        pendingLink = null
        pairingError = null
        screen = Screen.Pairing
    }

    override fun onCleared() {
        disconnect()
        super.onCleared()
    }

    companion object {
        /** Nobody types 6 digits and Return faster than this after the code appears. */
        const val MIN_TYPING_MS = 3_000L
        /** Machine names reach the UI: plain and short, like the bridge's machineLabel. */
        fun cleanName(s: String?): String? {
            val kept = s?.filter { (it.isLetterOrDigit() && it.code < 128) || it in " ._-" }?.trim() ?: return null
            return kept.ifEmpty { null }?.take(20)
        }
    }
}
