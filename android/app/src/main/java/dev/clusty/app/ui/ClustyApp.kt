package dev.clusty.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Snackbar
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.clusty.app.AppModel
import dev.clusty.app.Screen
import dev.clusty.app.ui.approval.ApprovalSheet
import dev.clusty.app.ui.home.HomeScreen
import dev.clusty.app.ui.pairing.PairingScreen
import dev.clusty.app.ui.settings.SettingsScreen
import dev.clusty.app.ui.terminal.TerminalScreen
import kotlinx.coroutines.delay

@Composable
fun ClustyApp(model: AppModel) {
    ClustyTheme {
        Surface(Modifier.fillMaxSize(), color = Clr.bg) {
            Box(Modifier.fillMaxSize()) {
                when (val s = model.screen) {
                    Screen.Pairing -> {
                        BackHandler(enabled = model.current != null || model.isDemo) { model.screen = Screen.Home }
                        PairingScreen(model)
                    }
                    Screen.Home -> HomeScreen(model)
                    is Screen.Terminal -> {
                        BackHandler { model.closeTerminal(s.sessionId) }
                        TerminalScreen(model, s.tabId, s.sessionId)
                    }
                    Screen.Settings -> {
                        BackHandler { model.screen = Screen.Home }
                        SettingsScreen(model)
                    }
                }

                // One approval at a time, newest last. Expired ones are skipped (the bridge cancels them too).
                val approval = model.visibleApproval
                if (approval != null && model.screen != Screen.Pairing) {
                    ApprovalSheet(model, approval)
                }

                // A refused tab or group change: the computer's own sentence, never an error code.
                model.alert?.let { msg ->
                    AlertDialog(
                        onDismissRequest = { model.alert = null },
                        title = { Text("Couldn't do that") },
                        text = { Text(msg) },
                        confirmButton = { TextButton(onClick = { model.alert = null }) { Text("OK") } },
                        containerColor = Clr.surfaceHi,
                    )
                }

                model.toast?.let { msg ->
                    LaunchedEffect(msg) {
                        delay(3500)
                        if (model.toast == msg) model.toast = null
                    }
                    Snackbar(
                        Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(16.dp),
                        containerColor = Clr.surfaceHi,
                        contentColor = Clr.text,
                    ) { Text(msg) }
                }
            }
        }
    }
}
