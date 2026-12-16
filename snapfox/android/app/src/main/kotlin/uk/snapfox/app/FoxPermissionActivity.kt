package uk.snapfox.app

import android.app.Activity
import android.content.Intent
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle

// Invisible screen that only shows Android's "SnapFox will capture your screen" dialog, then hands
// the consent to FoxService. Own task affinity (manifest): launched from the bubble over
// TikTok or the browser, it must NOT bring SnapFox to the front, or the capture would show SnapFox.
class FoxPermissionActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val mpm = getSystemService(MediaProjectionManager::class.java)
        // Android 14+: ask for the whole screen directly (no "one app only" choice).
        val ask = if (Build.VERSION.SDK_INT >= 34)
            mpm.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
        else mpm.createScreenCaptureIntent()
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(ask, 1)
        } catch (e: Exception) {
            finish()
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (resultCode == RESULT_OK && data != null) {
            val capture = intent.getBooleanExtra(FoxService.EXTRA_CAPTURE, false)
            val s = Intent(this, FoxService::class.java)
                .setAction(if (capture) FoxService.ACTION_CONSENT else FoxService.ACTION_START)
                .putExtra(FoxService.EXTRA_CODE, resultCode)
                .putExtra(FoxService.EXTRA_DATA, data)
            startForegroundService(s)
        }
        finish()
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
    }
}
