package dev.clusty.app.ui.terminal

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration

/**
 * Fallback renderer for the bridge's ScreenFrame when the native terminal emulator can't load:
 * rows joined by CRLF with SGR colors (16, 256 and true color, bold, dim, italic, underline, inverse).
 * Cursor moves and clears are dropped, which is fine for a full repaint.
 */
object AnsiText {
    private val base16 = longArrayOf(
        0xFF000000, 0xFFCD3131, 0xFF0DBC79, 0xFFE5E510, 0xFF2472C8, 0xFFBC3FBC, 0xFF11A8CD, 0xFFE5E5E5,
        0xFF666666, 0xFFF14C4C, 0xFF23D18B, 0xFFF5F543, 0xFF3B8EEA, 0xFFD670D6, 0xFF29B8DB, 0xFFFFFFFF,
    )

    fun color256(n: Int): Color = when {
        n < 16 -> Color(base16[n])
        n < 232 -> {
            val i = n - 16
            fun c(v: Int) = if (v == 0) 0 else 55 + v * 40
            Color(c(i / 36), c((i / 6) % 6), c(i % 6))
        }
        else -> (8 + (n - 232) * 10).let { Color(it, it, it) }
    }

    private class Style(
        var fg: Color? = null, var bg: Color? = null, var bold: Boolean = false, var dim: Boolean = false,
        var italic: Boolean = false, var underline: Boolean = false, var inverse: Boolean = false,
    ) {
        fun span(defaultFg: Color, defaultBg: Color): SpanStyle {
            var f = fg ?: defaultFg
            var b = bg
            if (inverse) { val t = f; f = b ?: defaultBg; b = t }
            return SpanStyle(
                color = if (dim) f.copy(alpha = 0.6f) else f,
                background = b ?: Color.Unspecified,
                fontWeight = if (bold) FontWeight.Bold else null,
                fontStyle = if (italic) androidx.compose.ui.text.font.FontStyle.Italic else null,
                textDecoration = if (underline) TextDecoration.Underline else null,
            )
        }
    }

    fun render(ansi: String, defaultFg: Color, defaultBg: Color): AnnotatedString = buildAnnotatedString {
        val st = Style()
        val run = StringBuilder()
        fun flush() {
            if (run.isEmpty()) return
            pushStyle(st.span(defaultFg, defaultBg))
            append(run.toString())
            pop()
            run.clear()
        }
        var i = 0
        val s = ansi
        while (i < s.length) {
            val c = s[i]
            if (c == '\u001b' && i + 1 < s.length && s[i + 1] == '[') {
                var j = i + 2
                while (j < s.length && s[j].code !in 0x40..0x7e) j++
                if (j >= s.length) break
                val final = s[j]
                val params = s.substring(i + 2, j)
                if (final == 'm') {
                    flush()
                    applySgr(st, params)
                }
                i = j + 1
                continue
            }
            if (c != '\r') run.append(c)
            i++
        }
        flush()
    }

    private fun applySgr(st: Style, params: String) {
        val p = if (params.isEmpty()) listOf(0) else params.split(';', ':').map { it.toIntOrNull() ?: 0 }
        var k = 0
        while (k < p.size) {
            when (val n = p[k]) {
                0 -> { st.fg = null; st.bg = null; st.bold = false; st.dim = false; st.italic = false; st.underline = false; st.inverse = false }
                1 -> st.bold = true
                2 -> st.dim = true
                3 -> st.italic = true
                4 -> st.underline = true
                7 -> st.inverse = true
                22 -> { st.bold = false; st.dim = false }
                23 -> st.italic = false
                24 -> st.underline = false
                27 -> st.inverse = false
                in 30..37 -> st.fg = Color(base16[n - 30])
                39 -> st.fg = null
                in 40..47 -> st.bg = Color(base16[n - 40])
                49 -> st.bg = null
                in 90..97 -> st.fg = Color(base16[n - 90 + 8])
                in 100..107 -> st.bg = Color(base16[n - 100 + 8])
                38, 48 -> {
                    val target: (Color) -> Unit = if (n == 38) { c -> st.fg = c } else { c -> st.bg = c }
                    if (p.getOrNull(k + 1) == 5 && k + 2 < p.size) {
                        target(color256(p[k + 2].coerceIn(0, 255))); k += 2
                    } else if (p.getOrNull(k + 1) == 2 && k + 4 < p.size) {
                        target(Color(p[k + 2].coerceIn(0, 255), p[k + 3].coerceIn(0, 255), p[k + 4].coerceIn(0, 255))); k += 4
                    }
                }
            }
            k++
        }
    }
}
