package uk.snapfox.app

import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.provider.Settings
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.ByteArrayOutputStream

// Flutter side of the fox (lib/main.dart, class Fox): setup screen, country picker, on/off.
class MainActivity : FlutterActivity() {
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "snapfox/fox").setMethodCallHandler { call, result ->
            when (call.method) {
                "status" -> result.success(mapOf("running" to FoxService.running))
                // Polled by the setup screen when the user comes back from Android's settings.
                "canOverlay" -> result.success(Settings.canDrawOverlays(this))
                "start" -> if (!Settings.canDrawOverlays(this)) {
                    startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
                    result.success("overlay")
                } else {
                    startActivity(Intent(this, FoxPermissionActivity::class.java))
                    result.success("ok")
                }
                // Android 13+ « Allow restricted settings » (APK installed outside the Play Store) is in this page's ⋮ menu.
                "appSettings" -> {
                    startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
                    result.success(null)
                }
                // 📷 Search a photographed product (the fox must be out: results show in its panel).
                "photo" -> {
                    startActivity(Intent(this, PhotoActivity::class.java)
                        .putExtra(PhotoActivity.EXTRA_GALLERY, call.arguments == true))
                    result.success(null)
                }
                "stop" -> {
                    stopService(Intent(this, FoxService::class.java))
                    result.success(null)
                }
                // { current, detected, currency, countries: [...] }
                "country" -> {
                    val cur = FoxSkin.country(this)
                    result.success(mapOf("current" to cur, "detected" to FoxSkin.detectCountry(this),
                        "currency" to FoxSkin.currency(cur), "countries" to FoxSkin.FLAGS.keys.toList()))
                }
                // null = back to the detected country
                "setCountry" -> {
                    FoxSkin.setCountry(this, call.arguments as String?)
                    if (FoxService.running) startService(Intent(this, FoxService::class.java).setAction(FoxService.ACTION_RESKIN))
                    result.success(FoxSkin.country(this))
                }
                // The still fox in a country's colours (PNG), for the app's screens.
                "foxPng" -> {
                    val iso = (call.arguments as String?) ?: FoxSkin.country(this)
                    val out = ByteArrayOutputStream()
                    FoxSkin.still(this, iso).compress(Bitmap.CompressFormat.PNG, 100, out)
                    result.success(out.toByteArray())
                }
                else -> result.notImplemented()
            }
        }
    }
}
