package dev.clusty.app.ui.settings

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.clusty.app.AppModel
import dev.clusty.app.Screen
import dev.clusty.app.security.DeviceKeys
import dev.clusty.app.security.KeyRole
import dev.clusty.app.store.PairedMachine
import dev.clusty.app.ui.Chip
import dev.clusty.app.ui.Clr
import dev.clusty.app.ui.ClustyLinks
import dev.clusty.app.ui.ClustyMascot
import dev.clusty.app.ui.Mood
import dev.clusty.app.ui.mono

@Composable
fun SettingsScreen(model: AppModel) {
    val ctx = LocalContext.current
    var forget by remember { mutableStateOf<PairedMachine?>(null) }
    val version = remember {
        runCatching { ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName }.getOrNull() ?: "?"
    }
    Column(Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = { model.screen = Screen.Home }) { Text("‹ Back", color = Clr.sky) }
            Text("Settings", color = Clr.text, fontSize = 22.sp, fontWeight = FontWeight.Bold)
        }

        Label("MACHINES")
        Group {
            if (model.isDemo) {
                Row(Modifier.fillMaxWidth().padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("Demo machine", color = Clr.text, fontWeight = FontWeight.Medium)
                        Text("Sample data, nothing leaves this phone.", color = Clr.dim, fontSize = 13.sp)
                    }
                    TextButton(onClick = model::leaveDemo) { Text("Leave the demo", color = Clr.sky) }
                }
            }
            for (m in model.machines) {
                val selected = !model.isDemo && m.slot == model.currentSlot
                Row(
                    Modifier.fillMaxWidth().clickable { model.select(m.slot) }.padding(14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(m.name, color = Clr.text, fontWeight = FontWeight.Medium)
                            Spacer(Modifier.padding(4.dp))
                            if (selected) Chip("In use", Clr.ok)
                        }
                        Text(
                            (if (m.isRelay) "Relay · " else "Direct · ") + m.endpoint,
                            color = Clr.dim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        )
                        val strong = remember(m.slot) { DeviceKeys.isStrongBox(ctx, KeyRole.Approval, m.slot) }
                        Text(if (strong) "Keys in StrongBox" else "Keys in the Android Keystore", color = Clr.dim, fontSize = 12.sp)
                    }
                    TextButton(onClick = { forget = m }) { Text("Unpair", color = Clr.danger) }
                }
            }
            Row(Modifier.fillMaxWidth().clickable(onClick = model::addMachine).padding(14.dp)) {
                Text("+ Pair another computer", color = Clr.sky, fontWeight = FontWeight.SemiBold)
            }
        }

        Label("ABOUT")
        Group {
            LinkRow("How to install the bridge") { ClustyLinks.open(ctx, ClustyLinks.INSTALL) }
            LinkRow("Documentation") { ClustyLinks.open(ctx, ClustyLinks.DOCS) }
            LinkRow("Privacy") { ClustyLinks.open(ctx, ClustyLinks.PRIVACY) }
            LinkRow("Email support") {
                runCatching {
                    ctx.startActivity(Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:" + ClustyLinks.SUPPORT_EMAIL)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
            }
        }
        Spacer(Modifier.height(24.dp))
        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
            ClustyMascot(Mood.Happy, 80.dp, float = false)
            Text("Clusty $version", color = Clr.dim, style = mono(12.sp))
        }
    }

    forget?.let { m ->
        AlertDialog(
            onDismissRequest = { forget = null },
            title = { Text("Unpair ${m.name}?") },
            text = { Text("This phone forgets the computer and deletes its keys. To remove the phone on the computer too, run `clusty devices rm <id>` there.") },
            confirmButton = { TextButton(onClick = { forget = null; model.forget(m.slot) }) { Text("Unpair", color = Clr.danger) } },
            dismissButton = { TextButton(onClick = { forget = null }) { Text("Cancel") } },
            containerColor = Clr.surfaceHi,
        )
    }
}

@Composable
private fun Label(t: String) {
    Text(t, color = Clr.dim, fontSize = 12.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 20.dp, bottom = 6.dp, start = 4.dp))
}

@Composable
private fun Group(content: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(Clr.surface).border(1.dp, Clr.hairline, RoundedCornerShape(18.dp)),
    ) { content() }
}

@Composable
private fun LinkRow(title: String, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(14.dp)) {
        Text(title, color = Clr.text, modifier = Modifier.weight(1f))
        Text("›", color = Clr.dim)
    }
}
