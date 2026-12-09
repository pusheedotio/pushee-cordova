package io.pushee.cordova

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.os.Build
import androidx.core.content.ContextCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONArray
import java.net.HttpURLConnection
import java.net.URL

/**
 * FCM entry point. In the background a message with a `notification` block is shown by the system
 * without calling `onMessageReceived` and without action buttons; its `data` map reaches the app as
 * intent extras of the tap (handled by the plugin). In the foreground this service builds the
 * notification itself (title, body, `pushee_actions` buttons, `pushee_large_icon`, `pushee_group` with
 * a `pushee_group_summary` summary, channel `pushee_default`) and reports `received` (contract,
 * "Android (FCM HTTP v1)" and "Push options in the payload"; Firebase behaviour unverified here).
 */
class PusheeMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        PusheeHub.emitToken(token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val data = message.data
        if (data["pushee_id"].isNullOrEmpty()) return
        val title = message.notification?.title
        val body = message.notification?.body
        PusheeHub.emitReceived(data, title, body)
        // A silent push (`pushee_silent`, no `notification` block) must show nothing; its data still
        // reaches the app through `received` (contract, "Push options in the payload").
        if (data["pushee_silent"] == "true" || (title == null && body == null)) return
        show(this, data, title, body, message.notification?.channelId)
    }

    companion object {
        const val DEFAULT_CHANNEL = "pushee_default"
        private const val MAX_ACTIONS = 3
        private const val ICON_TIMEOUT_MS = 5000
        private const val MAX_ICON_BYTES = 1024 * 1024

        /** Creates the default channel (Android 8+); also declared as FCM's default in the manifest. */
        fun ensureChannel(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (manager.getNotificationChannel(DEFAULT_CHANNEL) == null) {
                manager.createNotificationChannel(
                    NotificationChannel(DEFAULT_CHANNEL, "Notifications", NotificationManager.IMPORTANCE_HIGH),
                )
            }
        }

        fun show(context: Context, data: Map<String, String>, title: String?, body: String?, channelId: String?) {
            if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
            ensureChannel(context)
            val tag = data["pushee_id"] ?: return
            val notificationId = tag.hashCode()
            val channel = channelId?.takeIf { it.isNotEmpty() && channelExists(context, it) } ?: DEFAULT_CHANNEL
            val builder = NotificationCompat.Builder(context, channel)
                .setSmallIcon(smallIcon(context))
                .setContentTitle(title)
                .setContentText(body)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(tapIntent(context, data, title, body, null, tag, 0))
            parseActions(data["pushee_actions"]).forEachIndexed { index, (id, label) ->
                builder.addAction(0, label, tapIntent(context, data, title, body, id, tag, index + 1))
            }
            // Runs on FCM's worker thread (onMessageReceived), so a short blocking download is fine.
            largeIcon(context, data["pushee_large_icon"])?.let { builder.setLargeIcon(it) }
            val group = data["pushee_group"]?.takeIf { it.isNotEmpty() }
            if (group != null) builder.setGroup(group)
            try {
                NotificationManagerCompat.from(context).notify(tag, notificationId, builder.build())
                if (group != null) showGroupSummary(context, channel, group, data["pushee_group_summary"])
            } catch (e: SecurityException) {
                // POST_NOTIFICATIONS was revoked between the check and the call.
            }
        }

        /** Stable per group, so a later push of the same group updates the summary instead of adding one. */
        fun groupSummaryTag(group: String): String = "pushee_group:$group"

        /**
         * Posts the group's summary notification once the group has more than one active notification
         * (NotificationManager.getActiveNotifications, API 23+). Its text is `pushee_group_summary`.
         */
        private fun showGroupSummary(context: Context, channel: String, group: String, summary: String?) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val summaryTag = groupSummaryTag(group)
            val active = manager.activeNotifications.count { sbn ->
                sbn.packageName == context.packageName &&
                    sbn.notification.group == group &&
                    (sbn.notification.flags and android.app.Notification.FLAG_GROUP_SUMMARY) == 0
            }
            if (active < 2) return
            val text = summary?.takeIf { it.isNotEmpty() }
            val style = NotificationCompat.InboxStyle()
            if (text != null) style.setSummaryText(text)
            val builder = NotificationCompat.Builder(context, channel)
                .setSmallIcon(smallIcon(context))
                .setContentText(text)
                .setStyle(style)
                .setGroup(group)
                .setGroupSummary(true)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
            NotificationManagerCompat.from(context).notify(summaryTag, summaryTag.hashCode(), builder.build())
        }

        /**
         * `pushee_large_icon`: an https URL (downloaded with a short timeout) or a drawable resource name
         * (resources.getIdentifier). Any failure means no large icon.
         */
        private fun largeIcon(context: Context, value: String?): Bitmap? {
            if (value.isNullOrEmpty()) return null
            return try {
                if (value.startsWith("https://", ignoreCase = true)) downloadBitmap(value) else drawableBitmap(context, value)
            } catch (e: Exception) {
                null
            } catch (e: OutOfMemoryError) {
                null
            }
        }

        private fun drawableBitmap(context: Context, name: String): Bitmap? {
            val id = context.resources.getIdentifier(name, "drawable", context.packageName)
            if (id == 0) return null
            BitmapFactory.decodeResource(context.resources, id)?.let { return it }
            // A vector or shape drawable: draw it into a bitmap.
            val drawable = ContextCompat.getDrawable(context, id) ?: return null
            val width = drawable.intrinsicWidth.takeIf { it > 0 } ?: 256
            val height = drawable.intrinsicHeight.takeIf { it > 0 } ?: 256
            val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bitmap)
            drawable.setBounds(0, 0, canvas.width, canvas.height)
            drawable.draw(canvas)
            return bitmap
        }

        private fun downloadBitmap(url: String): Bitmap? {
            val connection = URL(url).openConnection() as HttpURLConnection
            return try {
                connection.connectTimeout = ICON_TIMEOUT_MS
                connection.readTimeout = ICON_TIMEOUT_MS
                connection.instanceFollowRedirects = true
                if (connection.responseCode != HttpURLConnection.HTTP_OK) return null
                val length = connection.contentLengthLong
                if (length > MAX_ICON_BYTES) return null
                val bytes = connection.inputStream.use { input ->
                    val out = java.io.ByteArrayOutputStream()
                    val chunk = ByteArray(16 * 1024)
                    while (true) {
                        val read = input.read(chunk)
                        if (read < 0) break
                        out.write(chunk, 0, read)
                        if (out.size() > MAX_ICON_BYTES) return null
                    }
                    out.toByteArray()
                }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            } finally {
                connection.disconnect()
            }
        }

        private fun tapIntent(
            context: Context,
            data: Map<String, String>,
            title: String?,
            body: String?,
            actionId: String?,
            tag: String,
            index: Int,
        ): PendingIntent {
            val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: Intent().setPackage(context.packageName)
            launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            for ((key, value) in data) launch.putExtra(key, value)
            launch.putExtra(PusheeHub.EXTRA_OPENED, "1")
            launch.putExtra(PusheeHub.EXTRA_NOTIFICATION_TAG, tag)
            if (title != null) launch.putExtra(PusheeHub.EXTRA_TITLE, title)
            if (body != null) launch.putExtra(PusheeHub.EXTRA_BODY, body)
            if (actionId != null) launch.putExtra(PusheeHub.EXTRA_ACTION_ID, actionId)
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            return PendingIntent.getActivity(context, tag.hashCode() * 31 + index, launch, flags)
        }

        /** `pushee_actions` is a JSON string `[{"id","title"}]`, at most 3. */
        private fun parseActions(raw: String?): List<Pair<String, String>> {
            if (raw.isNullOrEmpty()) return emptyList()
            return try {
                val list = JSONArray(raw)
                val out = ArrayList<Pair<String, String>>()
                for (i in 0 until list.length()) {
                    val item = list.optJSONObject(i) ?: continue
                    val id = item.optString("id")
                    val label = item.optString("title")
                    if (id.isNotEmpty() && label.isNotEmpty()) out.add(id to label)
                    if (out.size == MAX_ACTIONS) break
                }
                out
            } catch (e: Exception) {
                emptyList()
            }
        }

        private fun channelExists(context: Context, id: String): Boolean {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            return manager.getNotificationChannel(id) != null
        }

        /** The manifest's `com.google.firebase.messaging.default_notification_icon`, else the app icon. */
        private fun smallIcon(context: Context): Int {
            return try {
                val info = context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
                val icon = info.metaData?.getInt("com.google.firebase.messaging.default_notification_icon", 0) ?: 0
                if (icon != 0) icon else info.icon
            } catch (e: PackageManager.NameNotFoundException) {
                android.R.drawable.ic_dialog_info
            }
        }
    }
}
