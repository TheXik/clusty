package dev.clusty.app.ui.pairing

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import dev.clusty.app.AppModel
import dev.clusty.app.pairing.PairingLink
import dev.clusty.app.ui.Clr
import dev.clusty.app.ui.ClustyLinks
import dev.clusty.app.ui.ClustyMascot
import dev.clusty.app.ui.Mood
import dev.clusty.app.ui.mono

@Composable
fun PairingScreen(model: AppModel) {
    val link = model.pendingLink
    if (link != null) {
        PairConfirm(model, link)
        return
    }
    var scanning by rememberSaveable { mutableStateOf(false) }
    if (scanning) {
        ScanView(onClose = { scanning = false }, onCode = { code ->
            scanning = false
            model.offerLink(code)
        })
        return
    }
    PairingHome(model, onScan = { scanning = true })
}

@Composable
private fun PairingHome(model: AppModel, onScan: () -> Unit) {
    val ctx = LocalContext.current
    var paste by rememberSaveable { mutableStateOf("") }
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(horizontal = 22.dp, vertical = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        ClustyMascot(Mood.Happy, 132.dp)
        Text("Clusty", fontSize = 34.sp, fontWeight = FontWeight.Bold, color = Clr.text)
        Text(
            "Your terminals and agents, on your phone.",
            color = Clr.dim, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 4.dp, bottom = 20.dp),
        )

        Card {
            Text("What you need", fontWeight = FontWeight.SemiBold, color = Clr.text, fontSize = 17.sp)
            Spacer(Modifier.height(10.dp))
            Requirement(
                "The Clusty bridge on your computer",
                "Mac, Linux or Windows, where your agents run.",
                "Install guide",
            ) { ClustyLinks.open(ctx, ClustyLinks.INSTALL) }
            Spacer(Modifier.height(12.dp))
            Requirement(
                "Tailscale, only for direct mode",
                "Not needed when your bridge connects through the Clusty relay. For direct mode, sign in to the same Tailscale account on both devices.",
                "Get Tailscale",
            ) { ClustyLinks.open(ctx, ClustyLinks.TAILSCALE_PLAY) }
        }
        Spacer(Modifier.height(14.dp))
        Card {
            Step(1, "On your computer, run", ClustyLinks.PAIR_COMMAND)
            Spacer(Modifier.height(10.dp))
            Step(2, "Scan the code it shows", null)
            Spacer(Modifier.height(10.dp))
            Step(3, "Type the 6-digit code from this phone into your computer", null)
        }
        Spacer(Modifier.height(18.dp))
        PrimaryButton("Scan pairing code", onClick = onScan)

        model.pairingError?.let { ErrorLine(it) }

        Spacer(Modifier.height(18.dp))
        OutlinedTextField(
            value = paste,
            onValueChange = { paste = it },
            label = { Text("Or paste a pairing link") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        if (paste.isNotBlank()) {
            TextButton(onClick = { model.offerLink(paste) }) { Text("Use this link", color = Clr.sky) }
        }

        Spacer(Modifier.height(26.dp))
        Text("No computer at hand?", color = Clr.dim)
        TextButton(onClick = model::startDemo) { Text("Try the demo", color = Clr.sky, fontWeight = FontWeight.SemiBold) }
        Spacer(Modifier.height(24.dp))
    }
}

@Composable
private fun ScanView(onClose: () -> Unit, onCode: (String) -> Unit) {
    val ctx = LocalContext.current
    val hasCamera = remember { ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) }
    var granted by remember {
        mutableStateOf(ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
    }
    var asked by rememberSaveable { mutableStateOf(false) }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        granted = it
        asked = true
    }
    Box(Modifier.fillMaxSize().background(Clr.bg)) {
        when {
            !hasCamera -> Blocked("This device has no camera to scan the pairing code with. Paste the pairing link instead.", null)
            granted -> {
                QrScanner(onCode, Modifier.fillMaxSize())
                Box(
                    Modifier.align(Alignment.Center).size(250.dp)
                        .border(3.dp, Clr.sky, RoundedCornerShape(28.dp)),
                )
                Text(
                    "Point at the code your computer shows",
                    color = Clr.text,
                    modifier = Modifier.align(Alignment.BottomCenter).safeDrawingPadding().padding(bottom = 90.dp)
                        .clip(RoundedCornerShape(50)).background(Clr.bg.copy(alpha = 0.7f)).padding(horizontal = 14.dp, vertical = 8.dp),
                )
            }
            !asked -> {
                Column(
                    Modifier.fillMaxSize().safeDrawingPadding().padding(32.dp),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    ClustyMascot(Mood.Surprised, 110.dp)
                    Text("Clusty needs the camera", color = Clr.text, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
                    Text(
                        "Only to read the pairing code your computer shows.",
                        color = Clr.dim, textAlign = TextAlign.Center, modifier = Modifier.padding(vertical = 10.dp),
                    )
                    PrimaryButton("Allow camera") { launcher.launch(Manifest.permission.CAMERA) }
                }
            }
            else -> Blocked(
                "Allow camera access for Clusty in Settings to scan the pairing code. It is used only for the code.",
            ) {
                ctx.startActivity(
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", ctx.packageName, null))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
        }
        TextButton(onClick = onClose, modifier = Modifier.align(Alignment.TopEnd).safeDrawingPadding().padding(8.dp)) {
            Text("Close", color = Clr.text, fontWeight = FontWeight.SemiBold)
        }
    }
}

@Composable
private fun Blocked(text: String, openSettings: (() -> Unit)?) {
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        ClustyMascot(Mood.Sleepy, 110.dp)
        Text("Clusty can't use the camera", color = Clr.text, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
        Text(text, color = Clr.dim, textAlign = TextAlign.Center, modifier = Modifier.padding(vertical = 10.dp))
        if (openSettings != null) PrimaryButton("Open Settings", onClick = openSettings)
    }
}

@Composable
private fun PairConfirm(model: AppModel, link: PairingLink) {
    val sas = model.pairingSas
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        ClustyMascot(if (sas != null) Mood.Thinking else Mood.Calm, 110.dp)
        Spacer(Modifier.height(8.dp))
        if (sas != null) {
            Text("Type this code into your computer", color = Clr.text, fontSize = 20.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
            Text(
                sas.take(3) + " " + sas.takeLast(3),
                style = mono(52.sp, FontWeight.Bold),
                color = Clr.sky,
                modifier = Modifier.padding(vertical = 14.dp).semantics { contentDescription = sas.toList().joinToString(" ") },
            )
            Text("`${ClustyLinks.PAIR_COMMAND}` is asking for it in the terminal.", color = Clr.dim, textAlign = TextAlign.Center)
            if (model.typedOnMac) {
                Row(Modifier.padding(top = 18.dp), verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(Modifier.size(18.dp), color = Clr.sky, strokeWidth = 2.dp)
                    Spacer(Modifier.width(10.dp))
                    Text("Waiting for your computer…", color = Clr.dim)
                }
            }
        } else {
            Text("Pair with this computer?", color = Clr.text, fontSize = 24.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
            Text(link.target, style = mono(15.sp, FontWeight.SemiBold), color = Clr.sky, modifier = Modifier.padding(vertical = 8.dp), textAlign = TextAlign.Center)
            Text("This phone will be able to type into every terminal on it.", color = Clr.dim, textAlign = TextAlign.Center)
            Spacer(Modifier.height(16.dp))
            Card {
                when (link) {
                    is PairingLink.Direct -> {
                        Detail("Connection", "Direct, over Tailscale")
                        link.offer.ip?.let { Detail("Tailnet IP", it) }
                        Detail("Certificate", link.offer.shortFingerprint + " …")
                    }
                    is PairingLink.Relay -> {
                        Detail("Connection", "Through the Clusty relay, end to end encrypted")
                        Detail("Relay", link.qr.relayHost)
                    }
                }
            }
        }
        model.pairingError?.let { ErrorLine(it) }
        Spacer(Modifier.height(24.dp))
        when {
            sas != null && !model.typedOnMac -> PrimaryButton("I typed it on my computer", onClick = model::confirmTypedOnMac)
            sas == null -> {
                PrimaryButton(if (model.pairingBusy) "Pairing…" else "Pair", enabled = !model.pairingBusy, onClick = model::pair)
            }
        }
        TextButton(onClick = model::cancelPairing) { Text("Cancel", color = Clr.dim) }
    }
}

@Composable
fun Card(content: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(20.dp)).background(Clr.surface)
            .border(1.dp, Clr.hairline, RoundedCornerShape(20.dp)).padding(16.dp),
    ) { content() }
}

@Composable
private fun Requirement(title: String, detail: String, linkText: String, onLink: () -> Unit) {
    Row {
        Box(Modifier.padding(top = 6.dp).size(8.dp).clip(CircleShape).background(Clr.sky))
        Spacer(Modifier.width(12.dp))
        Column {
            Text(title, color = Clr.text, fontWeight = FontWeight.Medium)
            Text(detail, color = Clr.dim, fontSize = 14.sp)
            Text(linkText, color = Clr.sky, fontWeight = FontWeight.SemiBold, fontSize = 14.sp,
                modifier = Modifier.padding(top = 2.dp).clip(RoundedCornerShape(6.dp)).clickable(onClick = onLink))
        }
    }
}

@Composable
private fun Step(n: Int, text: String, code: String?) {
    Row(verticalAlignment = Alignment.Top) {
        Box(Modifier.size(24.dp).clip(CircleShape).background(Clr.sky.copy(alpha = 0.18f)), contentAlignment = Alignment.Center) {
            Text("$n", color = Clr.sky, fontWeight = FontWeight.Bold, fontSize = 13.sp)
        }
        Spacer(Modifier.width(12.dp))
        Column {
            Text(text, color = Clr.text)
            if (code != null) {
                Text(
                    code, style = mono(15.sp, FontWeight.SemiBold), color = Clr.sky,
                    modifier = Modifier.padding(top = 6.dp).clip(RoundedCornerShape(8.dp)).background(Clr.bg).padding(horizontal = 10.dp, vertical = 6.dp),
                )
            }
        }
    }
}

@Composable
private fun Detail(k: String, v: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
        Text(k, color = Clr.dim, modifier = Modifier.width(104.dp), fontSize = 14.sp)
        Text(v, color = Clr.text, style = mono(13.sp))
    }
}

@Composable
fun ErrorLine(text: String) {
    Text("⚠ $text", color = Clr.warn, fontSize = 14.sp, textAlign = TextAlign.Center, modifier = Modifier.padding(top = 12.dp))
}

@Composable
fun PrimaryButton(text: String, enabled: Boolean = true, onClick: () -> Unit) {
    Button(
        onClick = onClick,
        enabled = enabled,
        modifier = Modifier.fillMaxWidth().height(52.dp),
        shape = RoundedCornerShape(50),
        colors = ButtonDefaults.buttonColors(containerColor = Clr.sky, contentColor = androidx.compose.ui.graphics.Color.Black),
    ) { Text(text, fontWeight = FontWeight.SemiBold, fontSize = 16.sp) }
}
