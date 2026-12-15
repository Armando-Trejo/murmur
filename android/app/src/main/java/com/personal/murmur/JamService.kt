package com.personal.murmur

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Keeps the JAM reachable with the phone locked, even while the music is paused: without it
 * Android puts the processor and the network to sleep and the guests' buttons stop working.
 */
class JamService : Service() {
    private var wake: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    @SuppressLint("WakelockTimeout")
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_END) {
            NativeEvents.emit("onJamEnd")
            return START_NOT_STICKY
        }
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "JAM en vivo", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(this, 11, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val end = PendingIntent.getService(this, 12, Intent(this, JamService::class.java).setAction(ACTION_END), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notification = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_sound).setContentTitle("JAM en vivo")
            .setContentText("Tus invitados pueden poner música aunque bloquees el teléfono.")
            .setOngoing(true).setShowWhen(false).setContentIntent(open).addAction(0, "Terminar JAM", end).build()
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        else startForeground(NOTIFICATION, notification)
        if (wake == null) {
            wake = getSystemService(PowerManager::class.java)?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "murmur:jam")?.apply { setReferenceCounted(false); acquire(MAX_MS) }
            @Suppress("DEPRECATION")
            wifi = (applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager)?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "murmur:jam")?.apply { setReferenceCounted(false); acquire() }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        runCatching { wake?.release() }; runCatching { wifi?.release() }
        wake = null; wifi = null
        super.onDestroy()
    }
    override fun onTaskRemoved(rootIntent: Intent?) { stopSelf(); super.onTaskRemoved(rootIntent) }

    companion object {
        private const val CHANNEL = "jam"
        private const val NOTIFICATION = 8737
        private const val ACTION_END = "murmur.jam.end"
        private const val MAX_MS = 10 * 60 * 60_000L
        fun start(context: Context) = runCatching { ContextCompat.startForegroundService(context, Intent(context, JamService::class.java)) }.isSuccess
        fun stop(context: Context) { context.stopService(Intent(context, JamService::class.java)) }
    }
}
