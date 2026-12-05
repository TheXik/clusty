package dev.clusty.app

import android.app.Application
import dev.clusty.app.push.Notifier

class ClustyApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        Notifier.ensureChannels(this)
    }
}
