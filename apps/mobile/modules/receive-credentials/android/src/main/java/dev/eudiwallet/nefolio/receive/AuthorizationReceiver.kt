package dev.eudiwallet.nefolio.receive

import android.app.Activity.RESULT_OK
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Gets the response of an issuer from the process of the app, when the screen is waiting for one. */
class AuthorizationReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val url = intent.getStringExtra(URL) ?: return
    val activity = ReceiveActivity.current?.get() ?: return
    val deliver = ReceiveActivity.onAuthorizationResponse ?: return
    // Shows it again, and closes the browser that is on top of it
    activity.startActivity(
      Intent(activity, ReceiveActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    )
    deliver(url)
    resultCode = RESULT_OK
  }

  companion object {
    const val URL = "url"
  }
}
