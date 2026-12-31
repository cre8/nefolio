package dev.eudiwallet.nefolio.receive

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.util.Log
import androidx.credentials.CreateCredentialResponse
import androidx.credentials.CreateDigitalCredentialRequest
import androidx.credentials.CreateDigitalCredentialResponse
import androidx.credentials.ExperimentalDigitalCredentialApi
import androidx.credentials.exceptions.CreateCredentialCancellationException
import androidx.credentials.exceptions.CreateCredentialException
import androidx.credentials.exceptions.CreateCredentialUnknownException
import androidx.credentials.provider.PendingIntentHandler
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import id.animo.digitalcredentials.DcApiReactHost
import java.lang.ref.WeakReference
import org.json.JSONObject

/** Android starts it over the website when the user picked this wallet. It shows `src/receive-screen.tsx`. */
@OptIn(ExperimentalDigitalCredentialApi::class)
class ReceiveActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // The answer when the user leaves without a credential, in whatever way they do
    setError(CreateCredentialCancellationException("The user declined"))
    current = WeakReference(this)
    super.onCreate(savedInstanceState)
  }

  override fun onDestroy() {
    super.onDestroy()
    if (current?.get() === this) current = null
    // As for presentations, the process ends with the request. A later one would otherwise see the session of before the user
    // signed in again, and the same offer as already handled. Not when a newer request is on the screen
    if (isFinishing && current?.get() == null) {
      Handler(Looper.getMainLooper()).post { Process.killProcess(Process.myPid()) }
    }
  }

  override fun getMainComponentName() = "ReceiveCredential"

  override fun createReactActivityDelegate() =
    object : ReactActivityDelegate(this, mainComponentName) {
      // The bundle of the screen for presentations, which also has this one
      override fun getReactHost() = DcApiReactHost.get(application)

      override fun getLaunchOptions() = Bundle().apply { putString("request", readRequest()) }
    }

  fun setResponse(json: String) {
    val response: CreateCredentialResponse = CreateDigitalCredentialResponse(json)
    setResult(RESULT_OK, Intent().also { PendingIntentHandler.setCreateCredentialResponse(it, response) })
  }

  private fun setError(error: CreateCredentialException) =
    setResult(RESULT_OK, Intent().also { PendingIntentHandler.setCreateCredentialException(it, error) })

  /** The request with the website that Android reports. `null` when it can't be read, or can't say who asks. */
  private fun readRequest(): String? =
    try {
      val request = PendingIntentHandler.retrieveProviderCreateCredentialRequest(intent)
      val offer = request?.callingRequest as? CreateDigitalCredentialRequest
      // From the package for presentations. An app that is not on it, and names a website, is refused with an exception
      val browsers = assets.open("allowedApps.json").use { it.readBytes().decodeToString() }
      offer?.let {
        JSONObject()
          .put("origin", request.callingAppInfo.getOrigin(browsers) ?: JSONObject.NULL)
          .put("request", JSONObject(it.requestJson))
          .toString()
      }
    } catch (error: Exception) {
      Log.e("ReceiveCredentials", "The request could not be read", error)
      setError(CreateCredentialUnknownException("The request could not be read"))
      null
    }

  companion object {
    /** The one on the screen. There is one at a time. */
    var current: WeakReference<ReceiveActivity>? = null

    /** Set while the user signs in at an issuer. */
    var onAuthorizationResponse: ((String) -> Unit)? = null
  }
}
