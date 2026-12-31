package dev.eudiwallet.nefolio.receive

import android.app.Activity.RESULT_CANCELED
import android.app.Activity.RESULT_OK
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import androidx.core.graphics.drawable.toBitmap
import androidx.credentials.DigitalCredential
import androidx.credentials.ExperimentalDigitalCredentialApi
import androidx.credentials.registry.provider.ClearCreationOptionsRequest
import androidx.credentials.registry.provider.RegisterCreationOptionsRequest
import androidx.credentials.registry.provider.RegistryManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.ByteArrayOutputStream

private const val AUTHORIZATION_RESPONSE = "onAuthorizationResponse"

/** Receives credentials that a website offers with `navigator.credentials.create`. See `src/receive-credentials.ts`. */
@OptIn(ExperimentalDigitalCredentialApi::class)
class ReceiveCredentialsModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("ReceiveCredentials")
    Events(AUTHORIZATION_RESPONSE)

    AsyncFunction("register") Coroutine { title: String, subtitle: String ->
      val icon = ByteArrayOutputStream()
      context.packageManager
        .getApplicationIcon(context.packageName)
        .toBitmap(96, 96)
        .compress(Bitmap.CompressFormat.PNG, 100, icon)
      // What `matcher/matcher.c` reads
      val options = "$title\u0000$subtitle\u0000".toByteArray() + icon.toByteArray()
      val matcher = context.assets.open("receive-matcher.wasm").use { it.readBytes() }
      RegistryManager.create(context)
        .registerCreationOptions(
          object : RegisterCreationOptionsRequest(TYPE, "openid4vci", options, matcher) {}
        )
      return@Coroutine
    }

    // With the type, as there are no functions with and without a parameter to tell apart otherwise
    AsyncFunction("unregister").Coroutine<Unit> {
      RegistryManager.create(context)
        .clearCreationOptions(
          ClearCreationOptionsRequest(ClearCreationOptionsRequest.PerTypeConfig(true, TYPE, emptyList()))
        )
    }

    // The website gets it once the user closes the screen, in whatever way they do
    AsyncFunction("respond") { response: String -> requireScreen().setResponse(response) }

    AsyncFunction("close") { requireScreen().run { runOnUiThread { finish() } } }

    // The screen listens while the user signs in at an issuer
    OnStartObserving {
      ReceiveActivity.onAuthorizationResponse = { url -> sendEvent(AUTHORIZATION_RESPONSE, mapOf("url" to url)) }
    }
    OnStopObserving { ReceiveActivity.onAuthorizationResponse = null }

    // Called by the app, which is what Android opens when the issuer returns the user. Says whether the screen took it
    AsyncFunction("passAuthorizationResponse") { url: String, promise: Promise ->
      val intent = Intent(context, AuthorizationReceiver::class.java).putExtra(AuthorizationReceiver.URL, url)
      val result =
        object : BroadcastReceiver() {
          override fun onReceive(context: Context, intent: Intent) = promise.resolve(resultCode == RESULT_OK)
        }
      context.sendOrderedBroadcast(intent, null, result, null, RESULT_CANCELED, null, null)
    }
  }

  private fun requireScreen() = ReceiveActivity.current?.get() ?: throw Exceptions.MissingActivity()

  private companion object {
    const val TYPE = DigitalCredential.TYPE_DIGITAL_CREDENTIAL
  }
}
