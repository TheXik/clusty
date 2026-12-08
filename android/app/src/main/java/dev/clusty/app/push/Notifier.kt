package dev.clusty.app.push

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import dev.clusty.app.MainActivity
import dev.clusty.app.R

/**
 * Posts the notification for one push. Called by the FCM data message handler once Firebase is set
 * up (android/README.md "Push"), and by local approval alerts.
 */
object Notifier {
    const val CHANNEL_AGENTS = "agents"
    const val CHANNEL_QUIET = "agents_quiet"

    fun ensureChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_AGENTS, ctx.getString(R.string.channel_agents), NotificationManager.IMPORTANCE_HIGH)
                .apply { description = ctx.getString(R.string.channel_agents_desc) },
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_QUIET, "Quiet updates", NotificationManager.IMPORTANCE_LOW),
        )
    }

    fun canPost(ctx: Context): Boolean =
        Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    fun post(ctx: Context, push: DecryptedPush, tag: String? = null) {
        if (!canPost(ctx)) return
        ensureChannels(ctx)
        val (title, body, quiet, ids) = when (push) {
            is DecryptedPush.Opened -> Quad(push.content.title, push.content.body, push.content.quiet == true, push.content.ids.orEmpty())
            DecryptedPush.Generic -> Quad(DecryptedPush.GENERIC_TITLE, DecryptedPush.GENERIC_BODY, false, emptyMap())
        }
        val open = Intent(ctx, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            ids["tabId"]?.let { putExtra(EXTRA_TAB_ID, it) }
            ids["sessionId"]?.let { putExtra(EXTRA_SESSION_ID, it) }
        }
        val pi = PendingIntent.getActivity(ctx, (tag ?: title).hashCode(), open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n = NotificationCompat.Builder(ctx, if (quiet) CHANNEL_QUIET else CHANNEL_AGENTS)
            .setSmallIcon(R.drawable.ic_stat_clusty)
            .setContentTitle(title)
            .setContentText(body)
            .setSubText((push as? DecryptedPush.Opened)?.content?.subtitle)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(
                NotificationCompat.Builder(ctx, CHANNEL_AGENTS).setSmallIcon(R.drawable.ic_stat_clusty)
                    .setContentTitle(DecryptedPush.GENERIC_TITLE).setContentText(DecryptedPush.GENERIC_BODY).build(),
            )
            .build()
        try {
            NotificationManagerCompat.from(ctx).notify(tag, 1, n)
        } catch (_: SecurityException) {
            // Permission revoked between the check and the post.
        }
    }

    private data class Quad(val a: String, val b: String, val c: Boolean, val d: Map<String, String>)

    const val EXTRA_TAB_ID = "clusty.tabId"
    const val EXTRA_SESSION_ID = "clusty.sessionId"
}
