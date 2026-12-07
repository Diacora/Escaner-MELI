package expo.modules.labelscanner

import android.net.Uri
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.TextRecognizer
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

class LabelScannerModule : Module() {
  private val textRecognizer: TextRecognizer by lazy {
    TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
  }

  override fun definition() = ModuleDefinition {
    Name("LabelScanner")

    AsyncFunction("recognizeLabelText") { imageUri: String, deleteAfterRead: Boolean?, promise: Promise ->
      val shouldDelete = deleteAfterRead == true
      val resolved = resolveUriAndFile(imageUri)
      val cleanupTempFile = {
        if (shouldDelete) {
          try {
            val file = resolved.second
            if (file != null && file.exists()) {
              file.delete()
            }
          } catch (_: Throwable) {
            // Ignore cleanup failure
          }
        }
      }

      val context = appContext.reactContext
      if (context == null) {
        cleanupTempFile()
        promise.reject("ERR_OCR_NO_CONTEXT", "React context is unavailable", null)
        return@AsyncFunction
      }

      val inputImage = try {
        InputImage.fromFilePath(context, resolved.first)
      } catch (e: Throwable) {
        cleanupTempFile()
        promise.reject("ERR_OCR_LOAD", e.message ?: "Failed to load image for OCR", e)
        return@AsyncFunction
      }

      val isRotated = inputImage.rotationDegrees == 90 || inputImage.rotationDegrees == 270
      val imageWidth = if (isRotated) inputImage.height else inputImage.width
      val imageHeight = if (isRotated) inputImage.width else inputImage.height

      textRecognizer.process(inputImage)
        .addOnCompleteListener { task ->
          try {
            if (!task.isSuccessful) {
              val error = task.exception
              promise.reject("ERR_OCR_PROCESS", error?.message ?: "ML Kit OCR failed", error)
              return@addOnCompleteListener
            }

            val visionText = task.result
            val blocks = mutableListOf<Map<String, Any>>()

            if (visionText != null) {
              for (textBlock in visionText.textBlocks) {
                val lines = textBlock.lines
                if (lines.isNotEmpty()) {
                  for (line in lines) {
                    val rect = line.boundingBox
                    blocks.add(
                      mapOf(
                        "text" to line.text,
                        "frame" to mapOf(
                          "x" to (rect?.left ?: 0),
                          "y" to (rect?.top ?: 0),
                          "width" to (rect?.width() ?: 0),
                          "height" to (rect?.height() ?: 0)
                        )
                      )
                    )
                  }
                } else if (textBlock.text.isNotBlank()) {
                  val rect = textBlock.boundingBox
                  blocks.add(
                    mapOf(
                      "text" to textBlock.text,
                      "frame" to mapOf(
                        "x" to (rect?.left ?: 0),
                        "y" to (rect?.top ?: 0),
                        "width" to (rect?.width() ?: 0),
                        "height" to (rect?.height() ?: 0)
                      )
                    )
                  )
                }
              }
            }

            promise.resolve(
              mapOf(
                "blocks" to blocks,
                "imageWidth" to imageWidth,
                "imageHeight" to imageHeight
              )
            )
          } catch (e: Throwable) {
            promise.reject("ERR_OCR_RESULT", e.message ?: "Failed to build OCR response", e)
          } finally {
            cleanupTempFile()
          }
        }
    }

    OnDestroy {
      try {
        textRecognizer.close()
      } catch (_: Throwable) {
        // Ignore close errors
      }
    }
  }

  private fun resolveUriAndFile(rawUri: String): Pair<Uri, File?> {
    val trimmed = rawUri.trim()
    return when {
      trimmed.startsWith("file://") -> {
        val parsed = Uri.parse(trimmed)
        val file = parsed.path?.let { File(it) }
        Pair(parsed, file)
      }
      trimmed.startsWith("content://") -> {
        Pair(Uri.parse(trimmed), null)
      }
      else -> {
        val file = File(trimmed)
        Pair(Uri.fromFile(file), file)
      }
    }
  }
}
