package com.nearpay.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import io.flutter.embedding.android.FlutterFragmentActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

// Product links from the website / shares: tchipa://produit/<id>.
// The link is kept in `pending` until Flutter asks for it ("initial"), so it is
// not lost while the splash / lock screen is still showing.
class MainActivity : FlutterFragmentActivity() {
    private var channel: MethodChannel? = null
    private var pending: String? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        pending = linkOf(intent)
        // 🦊 Fennec bubble on/off from the shop (FennecService.kt).
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "tchipa/fennec").setMethodCallHandler { call, result ->
            when (call.method) {
                "status" -> result.success(mapOf(
                    "supported" to (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O),
                    "running" to (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && FennecService.running)))
                // Polled by the setup screen when the client comes back from Android's settings.
                "canOverlay" -> result.success(
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && Settings.canDrawOverlays(this))
                "start" -> when {
                    Build.VERSION.SDK_INT < Build.VERSION_CODES.O -> result.success("unsupported")
                    !Settings.canDrawOverlays(this) -> {
                        startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
                        result.success("overlay")
                    }
                    else -> {
                        startActivity(Intent(this, FennecPermissionActivity::class.java))
                        result.success("ok")
                    }
                }
                // App info page: Android 13+ "Autoriser les paramètres restreints" lives in its ⋮ menu (sideloaded APK).
                "appSettings" -> {
                    startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
                    result.success(null)
                }
                // LensScreen got its results: the bubble fox uncovers its eyes (grin when found).
                "searchDone" -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && FennecService.running) {
                        runCatching {
                            startService(Intent(this, FennecService::class.java)
                                .setAction(FennecService.ACTION_SEARCH_DONE)
                                .putExtra(FennecService.EXTRA_FOUND, call.arguments == true))
                        }
                    }
                    result.success(null)
                }
                "stop" -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) stopService(Intent(this, FennecService::class.java))
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
        channel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "tchipa/deeplink").apply {
            setMethodCallHandler { call, result ->
                if (call.method == "initial") {
                    result.success(pending)
                    pending = null
                } else {
                    result.notImplemented()
                }
            }
        }
    }

    // tchipa://produit/<id>, or "lens:<file>" = a capture made by the fennec bubble.
    private fun linkOf(i: Intent?): String? =
        i?.dataString ?: i?.getStringExtra(FennecService.LENS_EXTRA)?.let { "lens:$it" }

    // App already running (launchMode singleTop): store the link and tell Flutter.
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val link = linkOf(intent) ?: return
        pending = link
        channel?.invokeMethod("ping", null)
    }
}
