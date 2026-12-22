package com.personal.murmur

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.content.ContextCompat

/** Keeps a playlist or an album downloading with the screen off, with one quiet notification. */
class DownloadService : Service() {
    companion object {
        private const val CHANNEL = "murmur_downloads"
        private const val ID = 4302
        @Volatile private var running = false
        @Volatile private var wanted = false
        /** The first call comes from a tap; later ones only change the text. Never fails the download itself. */
        fun show(context: Context, title: String, done: Int, total: Int) {
            wanted = true
            runCatching {
                if (running) context.getSystemService(NotificationManager::class.java).notify(ID, notification(context, title, done, total))
                else ContextCompat.startForegroundService(context, Intent(context, DownloadService::class.java)
                    .putExtra("title", title).putExtra("done", done).putExtra("total", total))
            }
        }
        /** Stopped before it even started, Android would close MURMUR: it then ends by itself in onStartCommand. */
        fun stop(context: Context) { wanted = false; if (running) runCatching { context.stopService(Intent(context, DownloadService::class.java)) } }
        private fun notification(context: Context, title: String, done: Int, total: Int): Notification {
            context.getSystemService(NotificationManager::class.java)
                .createNotificationChannel(NotificationChannel(CHANNEL, "Descargas", NotificationManager.IMPORTANCE_LOW))
            val open = context.packageManager.getLaunchIntentForPackage(context.packageName)
                ?.let { PendingIntent.getActivity(context, ID, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT) }
            return Notification.Builder(context, CHANNEL).setSmallIcon(R.drawable.ic_stat_sound)
                .setContentTitle(if (total > 1) "Descargando ${minOf(done + 1, total)} de $total" else "Descargando")
                .setContentText(title).setProgress(total, done, total <= 1).setOnlyAlertOnce(true).setOngoing(true)
                .setContentIntent(open).build()
        }
    }
    private var awake: PowerManager.WakeLock? = null
    override fun onBind(intent: Intent?): IBinder? = null
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val shown = notification(this, intent?.getStringExtra("title") ?: "Tu música sin conexión", intent?.getIntExtra("done", 0) ?: 0, intent?.getIntExtra("total", 1) ?: 1)
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(ID, shown, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) else startForeground(ID, shown)
            running = true
        } catch (_: Exception) { stopSelf(); return START_NOT_STICKY }
        if (!wanted) { stopSelf(); return START_NOT_STICKY }
        if (awake == null) awake = runCatching {
            getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "murmur:descargas")
                .apply { setReferenceCounted(false); acquire(60 * 60_000L) }
        }.getOrNull()
        return START_NOT_STICKY
    }
    /** Android 15 ends this kind of service after six hours; the queue goes on when MURMUR is open. */
    override fun onTimeout(startId: Int, fgsType: Int) { stopSelf() }
    override fun onDestroy() { running = false; runCatching { awake?.release() }; awake = null; super.onDestroy() }
}
