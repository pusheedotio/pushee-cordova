package io.pushee.cordova

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.google.firebase.messaging.FirebaseMessaging
import org.apache.cordova.CallbackContext
import org.apache.cordova.CordovaPlugin
import org.apache.cordova.PluginResult
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import java.util.TimeZone

/**
 * The `Pushee` service of `cordova.exec` on Android. All wire logic (registration, retries, queue)
 * lives in the plugin's JavaScript; this class exposes the FCM token, notification permission and
 * taps, device facts and the Keystore-encrypted store.
 */
class PusheePlugin : CordovaPlugin() {
    private var subscribeCallback: CallbackContext? = null
    private val permissionCallbacks = ArrayList<CallbackContext>()
    private val store by lazy { PusheeSecureStore(cordova.context) }

    override fun pluginInitialize() {
        PusheeMessagingService.ensureChannel(cordova.context)
        // A tap that launched the app (cold start): buffered until JS subscribes.
        handleTap(cordova.activity.intent)
    }

    override fun onNewIntent(intent: Intent?) {
        handleTap(intent)
    }

    override fun onResume(multitasking: Boolean) {
        PusheeHub.emitForeground()
    }

    override fun onDestroy() {
        PusheeHub.detach()
    }

    override fun execute(action: String, args: JSONArray, callbackContext: CallbackContext): Boolean {
        when (action) {
            "subscribe" -> subscribe(callbackContext)
            "takePendingEvents" -> callbackContext.success(JSONArray(PusheeHub.takePending()))
            "getDeviceInfo" -> callbackContext.success(deviceInfo())
            "getPermissionStatus" -> callbackContext.success(permissionStatus())
            "requestPermission" -> requestPermission(callbackContext)
            "getPushToken" -> getPushToken(callbackContext)
            "deletePushToken" -> deletePushToken(callbackContext)
            "secureGet", "secureSet", "secureDelete" -> secure(action, args, callbackContext)
            "openUrl" -> openUrl(args.optString(0, ""), callbackContext)
            else -> return false
        }
        return true
    }

    // Events

    private fun subscribe(callbackContext: CallbackContext) {
        subscribeCallback = callbackContext
        PusheeHub.attach { event, data ->
            val target = subscribeCallback ?: return@attach
            val result = PluginResult(PluginResult.Status.OK, JSONObject().put("event", event).put("data", data))
            result.keepCallback = true
            target.sendPluginResult(result)
        }
        val pending = PluginResult(PluginResult.Status.NO_RESULT)
        pending.keepCallback = true
        callbackContext.sendPluginResult(pending)
    }

    private fun handleTap(intent: Intent?) {
        val tag = intent?.getStringExtra(PusheeHub.EXTRA_NOTIFICATION_TAG)
        if (PusheeHub.handleIntent(intent) && tag != null) {
            // Action buttons do not auto-cancel the notification they belong to.
            NotificationManagerCompat.from(cordova.context).cancel(tag, tag.hashCode())
            intent?.removeExtra(PusheeHub.EXTRA_NOTIFICATION_TAG)
        }
    }

    // Launch URL

    /**
     * Hands a notification's launch URL to the OS: `http(s)` opens the browser or the app link
     * handler, any other scheme is a deep link. JS already filtered it; checked again here.
     */
    private fun openUrl(url: String, callbackContext: CallbackContext) {
        if (!PusheeHub.isOpenableUrl(url)) return fail(callbackContext, "invalid_argument")
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            .addCategory(Intent.CATEGORY_BROWSABLE)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        cordova.activity.runOnUiThread {
            try {
                cordova.activity.startActivity(intent)
                callbackContext.success()
            } catch (e: ActivityNotFoundException) {
                fail(callbackContext, "no_handler")
            } catch (e: SecurityException) {
                fail(callbackContext, "no_handler")
            }
        }
    }

    // Device and permission

    private fun deviceInfo(): JSONObject {
        val context = cordova.context
        val locale = Locale.getDefault()
        val appVersion = try {
            context.packageManager.getPackageInfo(context.packageName, 0).versionName
        } catch (e: PackageManager.NameNotFoundException) {
            null
        }
        // Sanitised in JS; an invalid value is not sent.
        return JSONObject()
            .put("platform", "android")
            .put("appIdentifier", context.packageName)
            .put("timezone", TimeZone.getDefault().id)
            .put("language", locale.toLanguageTag().takeIf { it.isNotEmpty() && it != "und" } ?: JSONObject.NULL)
            .put("country", locale.country.takeIf { it.length == 2 } ?: JSONObject.NULL)
            .put("apnsEnvironment", JSONObject.NULL)
            .put("appVersion", appVersion ?: JSONObject.NULL)
            .put("osVersion", Build.VERSION.RELEASE ?: JSONObject.NULL)
            .put("deviceModel", Build.MODEL ?: JSONObject.NULL)
    }

    /**
     * Contract rule 13: `areNotificationsEnabled()` covers POST_NOTIFICATIONS on Android 13+ and the
     * user switching notifications off in the system settings.
     */
    private fun permissionStatus(): String =
        if (NotificationManagerCompat.from(cordova.context).areNotificationsEnabled()) "granted" else "denied"

    private fun requestPermission(callbackContext: CallbackContext) {
        val needsRuntime = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(cordova.context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        if (!needsRuntime) {
            callbackContext.success(permissionStatus())
            return
        }
        synchronized(permissionCallbacks) { permissionCallbacks.add(callbackContext) }
        cordova.requestPermission(this, PERMISSION_REQUEST, Manifest.permission.POST_NOTIFICATIONS)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray) {
        if (requestCode != PERMISSION_REQUEST) return
        val waiting = synchronized(permissionCallbacks) {
            val copy = ArrayList(permissionCallbacks)
            permissionCallbacks.clear()
            copy
        }
        val status = permissionStatus()
        waiting.forEach { it.success(status) }
    }

    // Token

    private fun getPushToken(callbackContext: CallbackContext) {
        try {
            FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                val token = if (task.isSuccessful) task.result else null
                if (token.isNullOrEmpty()) {
                    // `null` for JS: registration waits for the onPushToken event.
                    callbackContext.sendPluginResult(PluginResult(PluginResult.Status.OK, null as String?))
                } else {
                    callbackContext.success(token)
                }
            }
        } catch (e: IllegalStateException) {
            // FirebaseApp is not initialised: google-services.json is missing.
            fail(callbackContext, "firebase_not_configured")
        }
    }

    /** 401 recovery (contract, Recovering from 401): drop the token so `getToken()` issues a new one. */
    private fun deletePushToken(callbackContext: CallbackContext) {
        try {
            FirebaseMessaging.getInstance().deleteToken().addOnCompleteListener { task ->
                if (task.isSuccessful) callbackContext.success() else fail(callbackContext, "token_delete_failed")
            }
        } catch (e: IllegalStateException) {
            fail(callbackContext, "firebase_not_configured")
        }
    }

    // Secure storage

    private fun secure(action: String, args: JSONArray, callbackContext: CallbackContext) {
        val key = args.optString(0, "")
        if (key.isEmpty()) return fail(callbackContext, "invalid_argument")
        val value = if (action == "secureSet") args.optString(1, null) else null
        if (action == "secureSet" && value == null) return fail(callbackContext, "invalid_argument")
        cordova.threadPool.execute {
            try {
                when (action) {
                    "secureGet" -> {
                        val stored = store.get(key)
                        if (stored == null) {
                            callbackContext.sendPluginResult(PluginResult(PluginResult.Status.OK, null as String?))
                        } else {
                            callbackContext.success(stored)
                        }
                    }
                    "secureSet" -> {
                        store.set(key, value!!)
                        callbackContext.success()
                    }
                    else -> {
                        store.delete(key)
                        callbackContext.success()
                    }
                }
            } catch (e: Exception) {
                // Never the value, the key material or the exception text.
                fail(callbackContext, "storage_failed")
            }
        }
    }

    private fun fail(callbackContext: CallbackContext, code: String) {
        callbackContext.error(JSONObject().put("code", code).put("message", "Pushee native call failed ($code)."))
    }

    companion object {
        private const val PERMISSION_REQUEST = 7301
    }
}
