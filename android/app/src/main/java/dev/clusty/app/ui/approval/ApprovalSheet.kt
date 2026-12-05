package dev.clusty.app.ui.approval

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.clusty.app.AppModel
import dev.clusty.app.protocol.ActionNames
import dev.clusty.app.protocol.AgentApproval
import dev.clusty.app.protocol.HiddenChars
import dev.clusty.app.protocol.SignedAction
import dev.clusty.app.protocol.SignedArgs
import dev.clusty.app.protocol.Tree
import dev.clusty.app.protocol.WireJson
import dev.clusty.app.ui.Chip
import dev.clusty.app.ui.Clr
import dev.clusty.app.ui.abbreviatedPath
import dev.clusty.app.ui.mono
import kotlinx.coroutines.delay
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

/** Why Allow is blocked, or null. Same checks and wording as the iOS ApprovalSheet. */
fun approvalBlock(a: AgentApproval, signed: SignedAction?, targetProblem: String?): String? = when {
    signed == null -> "The signed action is unreadable."
    HiddenChars.found(signed) -> "The action contains invisible or control characters, shown as <U+XXXX>."
    SignedArgs.unshown(signed).isNotEmpty() ->
        "The action has signed fields this app can't show (${SignedArgs.unshown(signed).joinToString(", ") { HiddenChars.reveal(it) }})."
    else -> targetProblem
}

/** The terminal is resolved from `sessionId` (what the bridge types into), never from `summary`. */
fun resolveTarget(signed: SignedAction?, tree: Tree): Pair<String?, String?> {
    signed ?: return null to null
    return when (signed.tool) {
        "send_to_terminal" -> {
            val sid = signed.string("sessionId")
            val tab = tree.tabs.firstOrNull { t -> t.sessions.any { it.id == sid } }
                ?: return null to "The target terminal is not open on that machine."
            val tid = signed.string("tabId")
            if (tid != null && tid != tab.id) tab.title to "The session and tab in this action don't match." else tab.title to null
        }
        "close_tab" -> {
            val tab = tree.tabs.firstOrNull { it.id == signed.string("tabId") } ?: return null to "That tab is not open on that machine."
            tab.title to null
        }
        else -> null to null
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Suppress("DEPRECATION")
@Composable
fun ApprovalSheet(model: AppModel, approval: AgentApproval) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val signed = remember(approval) { approval.signedAction }
    val (title, problem) = resolveTarget(signed, model.tree)
    val block = approvalBlock(approval, signed, problem)
    val tier = approval.effectiveTier

    ModalBottomSheet(
        onDismissRequest = { model.dismissApproval(approval) },
        sheetState = sheet,
        containerColor = Clr.bg,
        contentColor = Clr.text,
    ) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 22.dp).padding(bottom = 16.dp)) {
            Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                TierBadge(tier)
                Spacer(Modifier.width(10.dp))
                Text(ActionNames.plain(signed?.tool ?: approval.tool ?: "action"), color = Clr.sky, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                approval.expiresAt?.let { Countdown(it.toLong()) }
            }
            Text("On ${model.machineName}", color = Clr.sky, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 8.dp))
            Text("Clusty wants to…", color = Clr.dim, fontSize = 14.sp, modifier = Modifier.padding(top = 12.dp))
            Text(approval.summary, color = Clr.text, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)

            Column(
                Modifier.fillMaxWidth().heightIn(max = 420.dp).verticalScroll(rememberScrollState()).padding(top = 14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (block != null) Text("⛔ $block Deny it.", color = Clr.danger, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                if (signed != null) ActionArgs(signed, title)
                for (w in approval.warnings.orEmpty()) Text("⚠ $w", color = Clr.warn, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                if (approval.influencedByTerminalOutput == true) {
                    Text("👁 Based partly on terminal output. Check it is what you asked for.", color = Clr.warn, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                }
                approval.utterance?.takeIf { it.isNotEmpty() }?.let {
                    Column {
                        Text("You said", color = Clr.dim, fontSize = 12.sp)
                        Text("“$it”", color = Clr.text, fontSize = 15.sp)
                    }
                }
            }

            Spacer(Modifier.height(16.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedButton(onClick = { model.decide(approval, false) }, modifier = Modifier.weight(1f).height(50.dp), shape = RoundedCornerShape(50)) {
                    Text("Deny", color = Clr.text, fontWeight = FontWeight.SemiBold)
                }
                Button(
                    onClick = { model.decide(approval, true) },
                    enabled = block == null,
                    modifier = Modifier.weight(1f).height(50.dp),
                    shape = RoundedCornerShape(50),
                    colors = ButtonDefaults.buttonColors(containerColor = Clr.sky, contentColor = Color.Black),
                ) { Text("Allow", fontWeight = FontWeight.SemiBold) }
            }
        }
    }
}

@Composable
fun TierBadge(tier: Int) {
    val color = when {
        tier >= 3 -> Clr.danger
        tier == 2 -> Clr.warn
        else -> Clr.dim
    }
    Chip(ActionNames.tierLabel(tier), color)
}

@Composable
private fun Countdown(expiresAtMs: Long) {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(expiresAtMs) {
        while (true) {
            now = System.currentTimeMillis()
            delay(500)
        }
    }
    val left = ((expiresAtMs - now) / 1000).coerceAtLeast(0)
    Text("%d:%02d".format(left / 60, left % 60), style = mono(12.sp), color = Clr.dim)
}

/** Renders send_to_terminal, spawn_worker and close_tab args. Anything else falls back to raw JSON. */
@Composable
private fun ActionArgs(a: SignedAction, tabTitle: String?) {
    fun str(k: String): String? = a.string(k)?.let { HiddenChars.reveal(it, SignedArgs.allowsNewlines(a.tool, k)) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SignedArgs.task(a)?.let { Field("Task", HiddenChars.reveal(it)) }
        if (a.tool == "send_to_terminal" || a.tool == "spawn_worker") {
            for ((key, label) in SignedArgs.briefKeys) {
                val v = str(key) ?: continue
                if (v.isEmpty()) continue
                if (v.contains('\n')) Code("$label · ${v.split('\n').size} lines", HiddenChars.collapseBlankRuns(v)) else Field(label, v)
            }
        }
        when (a.tool) {
            "send_to_terminal" -> {
                Field("Terminal", tabTitle?.let { HiddenChars.reveal(it) } ?: "unknown")
                str("sessionId")?.let { Field("Session", it) }
                str("job")?.let { Field("Running", it) }
                TargetState(a.string("kind"), a.flag("waiting"), a.flag("statusOk"))
                str("text")?.takeIf { it.isNotEmpty() }?.let { Code("Text", it) }
                str("key")?.takeIf { it.isNotEmpty() }?.let { Field("Key", it) }
            }
            "spawn_worker" -> {
                str("group")?.let { Field("Group", it) }
                str("title")?.let { Field("Title", it) }
                str("cwd")?.let { Field("Folder", it.abbreviatedPath()) }
                val prompt = str("prompt") ?: ""
                Code("Prompt · ${prompt.split('\n').size} lines", HiddenChars.collapseBlankRuns(prompt))
            }
            "close_tab" -> {
                Field("Tab", tabTitle?.let { HiddenChars.reveal(it) } ?: "unknown")
                str("jobs")?.let { Field("Running", it) }
            }
            else -> Code("Args", HiddenChars.reveal(prettyJson.encodeToString(JsonObject.serializer(), JsonObject(a.args.toSortedMap())), allowNewlines = true))
        }
    }
}

private val prettyJson = Json(from = WireJson) { prettyPrint = true }

/** What the target program is and whether input would answer a prompt. */
@Composable
private fun TargetState(kind: String?, waiting: Boolean?, statusOk: Boolean?) {
    val program = when (kind) {
        "claude" -> "Claude Code, verified" to Clr.ok
        "shell" -> "Shell: text runs as a command" to Clr.danger
        "other" -> "Other program, not Claude Code" to Clr.danger
        else -> "Unknown program" to Clr.danger
    }
    Text("● ${program.first}", color = program.second, fontSize = 13.sp, fontWeight = FontWeight.Medium)
    val state: Triple<String, String?, Color>? = when {
        waiting == true -> Triple(
            "Waiting for an answer",
            if (kind == "claude") "This input answers Claude's own permission prompt or menu." else "A prompt or menu is on screen. This input answers it.",
            Clr.warn,
        )
        kind != "claude" -> null
        statusOk == true -> Triple("Not waiting, status read", null, Clr.dim)
        else -> Triple("Status unknown", "Clusty could not read whether Claude is idle, working or done.", Clr.danger)
    }
    state?.let { (label, detail, color) ->
        Column {
            Text("● $label", color = color, fontSize = 13.sp, fontWeight = FontWeight.Medium)
            detail?.let { Text(it, color = Clr.dim, fontSize = 12.sp) }
        }
    }
}

@Composable
private fun Field(k: String, v: String) {
    Row {
        Text(k, color = Clr.dim, fontSize = 14.sp, modifier = Modifier.width(78.dp))
        SelectionContainer { Text(v, style = mono(14.sp, FontWeight.Medium), color = Clr.text) }
    }
}

@Composable
private fun Code(k: String, v: String) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(k, color = Clr.dim, fontSize = 14.sp)
        SelectionContainer {
            Text(
                v, style = mono(13.sp), color = Clr.text,
                modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(Clr.terminalBg)
                    .border(1.dp, Clr.hairline, RoundedCornerShape(12.dp)).padding(12.dp),
            )
        }
    }
}
