package dev.clusty.app.ui

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.blur
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.clusty.app.R

enum class Mood(val res: Int) {
    Calm(R.drawable.clusty_calm),
    Happy(R.drawable.clusty_happy),
    Thinking(R.drawable.clusty_thinking),
    Sleepy(R.drawable.clusty_sleepy),
    Angry(R.drawable.clusty_angry),
    Surprised(R.drawable.clusty_surprised),
}

/** The Clusty cloud, the same mascot as the app icon, floating gently on a soft sky glow. */
@Composable
fun ClustyMascot(mood: Mood = Mood.Calm, size: Dp = 120.dp, modifier: Modifier = Modifier, float: Boolean = true) {
    val t = rememberInfiniteTransition(label = "float")
    val dy by t.animateFloat(-1f, 1f, infiniteRepeatable(tween(2800), RepeatMode.Reverse), label = "dy")
    Box(modifier.size(size), contentAlignment = Alignment.Center) {
        Box(Modifier.size(size * 0.6f).blur(size * 0.18f).background(Clr.sky.copy(alpha = 0.18f), CircleShape))
        Image(
            painterResource(mood.res),
            contentDescription = null,
            modifier = Modifier.size(size).graphicsLayer { translationY = if (float) dy * size.toPx() * 0.03f else 0f },
        )
    }
}
