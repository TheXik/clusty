package dev.clusty.app.ui

import android.content.Context
import android.content.Intent
import android.net.Uri

/** Public links (same as the iOS ClustyLinks). */
object ClustyLinks {
    const val INSTALL = "https://clusty.lukashellesch.com/install"
    const val DOCS = "https://clusty.lukashellesch.com/docs"
    const val PRIVACY = "https://clusty.lukashellesch.com/privacy"
    const val SUPPORT_EMAIL = "clusty@lukashellesch.com"
    /** Tailscale for Android on Google Play (package com.tailscale.ipn). */
    const val TAILSCALE_PLAY = "https://play.google.com/store/apps/details?id=com.tailscale.ipn"
    /** What the user runs on the computer to pair. It prints the QR code and asks for the 6-digit code. */
    const val PAIR_COMMAND = "clusty pair"

    fun open(ctx: Context, url: String) {
        runCatching { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }
}
