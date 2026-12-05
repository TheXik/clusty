package dev.clusty.app.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.background
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.clusty.app.protocol.ClaudeStatus

/** The iOS app's colors (ios/Pajama/Design/Theme.swift): night background, sky blue accent. */
object Clr {
    val bg = Color(0xFF090A0E)
    val surface = Color(0xFF13151C)
    val surfaceHi = Color(0xFF1C1F29)
    val hairline = Color.White.copy(alpha = 0.08f)
    val text = Color(0xFFEBEDF5)
    val dim = Color(0xFF8F96AD)
    /** The sky blue of the Clusty icon. */
    val sky = Color(0xFF8DC3FA)
    val terminalBg = Color(0xFF090A0E)
    val terminalFg = Color(0xFFDBE0EB)
    val danger = Color(0xFFFF6B73)
    val warn = Color(0xFFFFB840)
    val ok = Color(0xFF59D98C)
    val working = Color(0xFF61ADFF)

    fun status(s: ClaudeStatus): Color = when (s) {
        ClaudeStatus.Working -> working
        ClaudeStatus.Idle -> dim
        ClaudeStatus.Done -> ok
        ClaudeStatus.Waiting -> warn
        ClaudeStatus.Error -> danger
    }

    /** Parses `#rrggbb`. Falls back to gray. */
    fun hex(s: String?): Color {
        val h = s?.trim()?.removePrefix("#") ?: return Color(0xFF8E8E93)
        val v = h.takeIf { it.length == 6 }?.toLongOrNull(16) ?: return Color(0xFF8E8E93)
        return Color(0xFF000000 or v)
    }
}

fun mono(size: TextUnit = 14.sp, weight: FontWeight = FontWeight.Normal) = TextStyle(fontFamily = FontFamily.Monospace, fontSize = size, fontWeight = weight)

@Composable
fun ClustyTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = darkColorScheme(
            primary = Clr.sky,
            onPrimary = Color.Black,
            secondary = Clr.sky,
            background = Clr.bg,
            onBackground = Clr.text,
            surface = Clr.surface,
            onSurface = Clr.text,
            surfaceVariant = Clr.surfaceHi,
            onSurfaceVariant = Clr.dim,
            surfaceContainer = Clr.surface,
            surfaceContainerHigh = Clr.surfaceHi,
            surfaceContainerLow = Clr.surface,
            outline = Clr.hairline,
            error = Clr.danger,
        ),
        content = content,
    )
}

/** Small colored capsule, used for statuses and risk labels. */
@Composable
fun Chip(text: String, color: Color, modifier: Modifier = Modifier, bold: Boolean = true) {
    Box(
        modifier
            .clip(RoundedCornerShape(50))
            .background(color.copy(alpha = 0.14f))
            .padding(horizontal = 8.dp, vertical = 3.dp),
    ) {
        Text(text, color = color, fontSize = 12.sp, fontWeight = if (bold) FontWeight.Bold else FontWeight.Medium, maxLines = 1)
    }
}

/** `/Users/x/code/foo` becomes `~/code/foo`. */
fun String.abbreviatedPath(): String = replace(Regex("^/(Users|home)/[^/]+"), "~")
