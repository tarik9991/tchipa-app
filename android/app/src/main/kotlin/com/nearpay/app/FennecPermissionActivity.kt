package com.nearpay.app

import android.app.Activity
import android.content.Intent
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import androidx.annotation.RequiresApi

// Invisible screen that only shows Android's "Tchipa va capturer votre écran" dialog, then hands
// the consent to FennecService. Own task affinity (manifest): launched from the bubble over
// Instagram, it must NOT bring Tchipa's screen to the front, or the capture would show Tchipa.
@RequiresApi(Build.VERSION_CODES.O)
class FennecPermissionActivity : Activity() {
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
            val capture = intent.getBooleanExtra(FennecService.EXTRA_CAPTURE, false)
            val s = Intent(this, FennecService::class.java)
                .setAction(if (capture) FennecService.ACTION_CONSENT else FennecService.ACTION_START)
                .putExtra(FennecService.EXTRA_CODE, resultCode)
                .putExtra(FennecService.EXTRA_DATA, data)
            startForegroundService(s)
        }
        finish()
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
    }
}
