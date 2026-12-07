package io.pushee.cordova

import android.content.Intent
import android.os.Bundle
import org.json.JSONObject

/**
 * Process-wide bridge between the Firebase service, notification taps and the plugin: the plugin
 * attaches a sink when JS subscribes; until then notification events are buffered for
 * `takePendingEvents` (cold start from a tap, a push that arrived before the WebView loaded).
 */
object PusheeHub {
    private const val MAX_BUFFERED = 50

    /** Intent extras added to the PendingIntent of a notification the SDK built itself. */
    const val EXTRA_OPENED = "pushee_opened"
    const val EXTRA_ACTION_ID = "pushee_action_id"
    const val EXTRA_TITLE = "pushee_title"
    const val EXTRA_BODY = "pushee_body"
    const val EXTRA_NOTIFICATION_TAG = "pushee_notification_tag"
    private val MARKERS = setOf(EXTRA_OPENED, EXTRA_ACTION_ID, EXTRA_TITLE, EXTRA_BODY, EXTRA_NOTIFICATION_TAG)

    private val lock = Any()
    private var sink: ((String, JSONObject) -> Unit)? = null
    private val buffer = ArrayList<JSONObject>()

    fun attach(target: (String, JSONObject) -> Unit) {
        synchronized(lock) { sink = target }
    }

    fun detach() {
        synchronized(lock) { sink = null }
    }

    fun takePending(): List<JSONObject> = synchronized(lock) {
        val pending = ArrayList(buffer)
        buffer.clear()
        pending
    }

    fun emitToken(token: String) {
        emit("onPushToken", JSONObject().put("token", token), null)
    }

    fun emitForeground() {
        emit("onForeground", JSONObject(), null)
    }

    fun emitReceived(data: Map<String, String>, title: String?, body: String?) {
        emit("onNotificationReceived", event(data, title, body, null), "received")
    }

    /**
     * A tap on a Pushee notification: the SDK's own notification (marker extra) or one FCM showed
     * itself in the background (its `data` map arrives as intent extras). Returns false for other intents.
     * The Pushee extras are removed so a recreated activity does not report the tap twice.
     */
    fun handleIntent(intent: Intent?): Boolean {
        val extras: Bundle = intent?.extras ?: return false
        val id = extras.get("pushee_id")?.toString()
        if (id.isNullOrEmpty()) return false
        val data = LinkedHashMap<String, String>()
        for (key in extras.keySet()) {
            if (key in MARKERS) continue
            val value = extras.get(key) ?: continue
            data[key] = value.toString()
        }
        val actionId = extras.getString(EXTRA_ACTION_ID)
        val title = extras.getString(EXTRA_TITLE)
        val body = extras.getString(EXTRA_BODY)
        intent.removeExtra("pushee_id")
        intent.removeExtra(EXTRA_OPENED)
        emit("onNotificationOpened", event(data, title, body, actionId), "opened")
        return true
    }

    private val UNSAFE_SCHEMES = setOf("javascript", "data", "file", "vbscript", "blob", "about", "content", "intent")

    /**
     * Whether a launch URL may be handed to the OS (`Intent.ACTION_VIEW`): a scheme that is not
     * unsafe, no whitespace or control characters, and a host for `http(s)`. Same rule as `safeLaunchUrl`
     * in www/payload.js.
     */
    fun isOpenableUrl(url: String?): Boolean {
        if (url.isNullOrEmpty() || url.length > 2048 || url.any { it <= ' ' || it == '\u007f' }) return false
        val scheme = Regex("^([A-Za-z][A-Za-z0-9+.-]*):").find(url)?.groupValues?.get(1)?.lowercase() ?: return false
        if (scheme in UNSAFE_SCHEMES) return false
        val uri = try {
            java.net.URI(url)
        } catch (e: Exception) {
            return false
        }
        if (uri.rawUserInfo != null) return false
        if ((scheme == "http" || scheme == "https") && uri.host.isNullOrEmpty()) return false
        return true
    }

    private fun event(data: Map<String, String>, title: String?, body: String?, actionId: String?): JSONObject {
        val payload = JSONObject()
        for ((key, value) in data) payload.put(key, value)
        return JSONObject()
            .put("payload", payload)
            .put("title", title ?: JSONObject.NULL)
            .put("body", body ?: JSONObject.NULL)
            .put("actionId", if (actionId.isNullOrEmpty()) JSONObject.NULL else actionId)
    }

    private fun emit(name: String, data: JSONObject, kind: String?) {
        val target: ((String, JSONObject) -> Unit)?
        synchronized(lock) {
            target = sink
            if (target == null && kind != null) {
                buffer.add(JSONObject(data.toString()).put("kind", kind))
                while (buffer.size > MAX_BUFFERED) buffer.removeAt(0)
            }
        }
        target?.invoke(name, data)
    }
}
