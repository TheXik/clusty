package dev.clusty.app.ui.terminal

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.clusty.app.AppModel
import dev.clusty.app.net.ConnectionState
import dev.clusty.app.protocol.ScreenFrame
import dev.clusty.app.protocol.TermKey
import dev.clusty.app.ui.Chip
import dev.clusty.app.ui.Clr
import dev.clusty.app.ui.mono
import org.connectbot.terminal.TerminalEmulator
import org.connectbot.terminal.TerminalEmulatorFactory
import org.connectbot.terminal.Terminal as TermView

@Composable
fun TerminalScreen(model: AppModel, tabId: String, sessionId: String) {
    val tab = model.tree.tabs.firstOrNull { it.id == tabId }
    val session = tab?.sessions?.firstOrNull { it.id == sessionId } ?: tab?.primary
    val frame = model.frames[sessionId]
    val status = tab?.claude?.state

    Column(Modifier.fillMaxSize().background(Clr.terminalBg).statusBarsPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = { model.closeTerminal(sessionId) }) { Text("‹ Back", color = Clr.sky) }
            Column(Modifier.weight(1f)) {
                Text(tab?.displayTitle ?: "Terminal", color = Clr.text, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                session?.job?.let { Text(it, color = Clr.dim, fontSize = 12.sp, maxLines = 1) }
            }
            if (status != null) Chip(status.label, Clr.status(status))
            if (session?.kind == "shell") {
                TextButton(onClick = { model.startClaude(session.id) }) { Text("Start Claude", color = Clr.sky, fontSize = 13.sp) }
            }
        }
        if (model.connection != ConnectionState.Online) {
            Text(
                model.connection.label, color = Clr.warn, fontSize = 13.sp,
                modifier = Modifier.fillMaxWidth().background(Clr.warn.copy(alpha = 0.1f)).padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }
        Box(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 4.dp)) {
            if (frame == null) {
                Text("Loading the screen…", color = Clr.dim, modifier = Modifier.align(Alignment.Center))
            } else {
                FrameView(sessionId, frame)
            }
        }
        KeyBar { key -> if (key.first != null) model.sendKey(sessionId, key.first!!) else model.sendText(sessionId, key.second!!, false) }
        InputBar { text -> model.sendText(sessionId, text, submit = true) }
    }
}

/**
 * Feeds the bridge's full-repaint ANSI frames into ConnectBot's terminal emulator (libvterm through
 * termlib) and draws it at the frame's own size. Falls back to a plain styled text view if the native
 * library can't load on this device.
 */
@Composable
private fun FrameView(sessionId: String, frame: ScreenFrame) {
    val emulator: TerminalEmulator? = remember(sessionId) {
        runCatching {
            TerminalEmulatorFactory.create(
                initialRows = frame.rows.coerceIn(1, 500),
                initialCols = frame.cols.coerceIn(1, 1000),
                defaultForeground = Clr.terminalFg,
                defaultBackground = Clr.terminalBg,
            )
        }.getOrNull()
    }
    DisposableEffect(emulator) { onDispose { runCatching { emulator?.close() } } }

    if (emulator == null) {
        FallbackFrame(frame)
        return
    }
    LaunchedEffect(frame) {
        val d = emulator.dimensions
        if (d.rows != frame.rows || d.columns != frame.cols) emulator.resize(frame.rows.coerceIn(1, 500), frame.cols.coerceIn(1, 1000))
        emulator.writeInput(frame.ansi.toByteArray(Charsets.UTF_8))
    }
    TermView(
        terminalEmulator = emulator,
        modifier = Modifier.fillMaxSize().semantics { contentDescription = frame.plainRows.joinToString("\n") { it.trimEnd() } },
        backgroundColor = Clr.terminalBg,
        foregroundColor = Clr.terminalFg,
        keyboardEnabled = false,
        forcedSize = frame.rows to frame.cols,
    )
}

@Composable
private fun FallbackFrame(frame: ScreenFrame) {
    val text = remember(frame.ansi) { AnsiText.render(frame.ansi, Clr.terminalFg, Clr.terminalBg) }
    Text(
        text, style = mono(11.sp), softWrap = false,
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState()),
    )
}

/** The keys a phone keyboard lacks, same set as the iOS KeyBar. Pair: a key, or text to type. */
@Composable
private fun KeyBar(send: (Pair<TermKey?, String?>) -> Unit) {
    val keys: List<Triple<String, String, Pair<TermKey?, String?>>> = listOf(
        Triple("esc", "Escape", TermKey.Esc to null),
        Triple("tab", "Tab", TermKey.Tab to null),
        Triple("⇧tab", "Shift Tab", TermKey.ShiftTab to null),
        Triple("^C", "Control C", TermKey.CtrlC to null),
        Triple("/", "Slash", null to "/"),
        Triple("!", "Exclamation mark", null to "!"),
        Triple("←", "Left arrow", TermKey.Left to null),
        Triple("↑", "Up arrow", TermKey.Up to null),
        Triple("↓", "Down arrow", TermKey.Down to null),
        Triple("→", "Right arrow", TermKey.Right to null),
        Triple("⏎", "Return", TermKey.Enter to null),
    )
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        for ((label, spoken, action) in keys) {
            val accent = label == "^C"
            Box(
                Modifier.widthIn(min = 46.dp).height(42.dp).clip(RoundedCornerShape(50)).background(Clr.surfaceHi)
                    .clickable { send(action) }
                    .semantics { contentDescription = spoken }
                    .padding(horizontal = 12.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(label, style = mono(14.sp, FontWeight.SemiBold), color = if (accent) Color(0xFFFF8080) else Clr.text)
            }
        }
    }
}

@Composable
private fun InputBar(onSend: (String) -> Unit) {
    var text by rememberSaveable { mutableStateOf("") }
    Row(
        Modifier.fillMaxWidth().navigationBarsPadding().padding(start = 10.dp, end = 10.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        OutlinedTextField(
            value = text,
            onValueChange = { text = it },
            placeholder = { Text("Type a message or command") },
            modifier = Modifier.weight(1f),
            maxLines = 4,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
            keyboardActions = KeyboardActions(onSend = { if (text.isNotEmpty()) { onSend(text); text = "" } }),
        )
        Spacer(Modifier.width(8.dp))
        Button(
            onClick = { onSend(text); text = "" },
            shape = RoundedCornerShape(50),
            colors = ButtonDefaults.buttonColors(containerColor = Clr.sky, contentColor = Color.Black),
            modifier = Modifier.size(width = 72.dp, height = 52.dp),
        ) { Text("Send", fontWeight = FontWeight.SemiBold) }
    }
}
