package uk.snapfox.app

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.os.Bundle
import android.provider.MediaStore
import android.widget.Toast
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileOutputStream

// 📷 Search a product the user photographs (in a shop, in the street…) or picks from the gallery.
// Invisible screen: opens Android's camera app (no CAMERA permission needed: the camera app takes the
// picture) or the gallery, then hands a small upright JPEG to FoxService, which searches it like a
// screenshot. Own task affinity (manifest), like FoxPermissionActivity: when it finishes, the user is
// back in the app they were in, with the results panel on top.
class PhotoActivity : Activity() {
    companion object {
        const val EXTRA_GALLERY = "gallery"
        private const val REQ = 7
        private const val MAX_SIDE = 1280
    }

    private lateinit var shot: File

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        shot = File(cacheDir, "photos").apply { mkdirs() }.let { File(it, "camera.jpg") }
        if (savedInstanceState != null) return   // recreated while the camera was open: just wait for the result
        val gallery = intent.getBooleanExtra(EXTRA_GALLERY, false)
        val ask = if (gallery) {
            Intent(Intent.ACTION_GET_CONTENT).setType("image/*").addCategory(Intent.CATEGORY_OPENABLE)
        } else {
            shot.delete()
            val uri = FileProvider.getUriForFile(this, "$packageName.photos", shot)
            Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, uri)
                .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                .also { it.clipData = ClipData.newRawUri("", uri) }
        }
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(ask, REQ)
        } catch (e: Exception) {
            Toast.makeText(this, if (gallery) "No gallery app found" else "No camera app found", Toast.LENGTH_SHORT).show()
            finish()
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ && resultCode == RESULT_OK) {
            val src: Uri? = data?.data ?: Uri.fromFile(shot).takeIf { shot.length() > 0 }
            val out = src?.let { runCatching { prepare(it) }.getOrNull() }
            if (out == null) {
                Toast.makeText(this, "Couldn't read the photo, try again", Toast.LENGTH_SHORT).show()
            } else {
                startService(Intent(this, FoxService::class.java)
                    .setAction(FoxService.ACTION_PHOTO).putExtra(FoxService.EXTRA_PATH, out.absolutePath))
            }
        }
        shot.delete()
        finish()
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
    }

    // Decoded small (≤ MAX_SIDE), turned upright from the EXIF orientation, saved as JPEG.
    private fun prepare(uri: Uri): File? {
        val open = { if (uri.scheme == "file") File(uri.path!!).inputStream() else contentResolver.openInputStream(uri)!! }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        open().use { BitmapFactory.decodeStream(it, null, bounds) }
        if (bounds.outWidth <= 0) return null
        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= MAX_SIDE) sample *= 2
        var bmp = open().use { BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sample }) }
            ?: return null
        val degrees = runCatching {
            open().use {
                when (ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
                    ExifInterface.ORIENTATION_ROTATE_90 -> 90f
                    ExifInterface.ORIENTATION_ROTATE_180 -> 180f
                    ExifInterface.ORIENTATION_ROTATE_270 -> 270f
                    else -> 0f
                }
            }
        }.getOrDefault(0f)
        if (degrees != 0f) bmp = Bitmap.createBitmap(bmp, 0, 0, bmp.width, bmp.height, Matrix().apply { postRotate(degrees) }, true)
        val k = minOf(1f, MAX_SIDE.toFloat() / maxOf(bmp.width, bmp.height))
        if (k < 1f) bmp = Bitmap.createScaledBitmap(bmp, (bmp.width * k).toInt(), (bmp.height * k).toInt(), true)
        val f = File(cacheDir, "photos/query.jpg")
        FileOutputStream(f).use { bmp.compress(Bitmap.CompressFormat.JPEG, 85, it) }
        return f
    }
}
