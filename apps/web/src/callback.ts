const KEY = 'signing-in-at-issuer'

/** Called before this tab goes to an issuer, to tell on `/callback` that the user left from here. */
export const rememberSignIn = () => sessionStorage.setItem(KEY, 'yes')

/**
 * Whether an issuer returned the user to the browser although they may have left from the Android app. Android only opens
 * `/callback` in the app for the server that it was built for.
 */
export const startedInApp = () => /Android/i.test(navigator.userAgent) && !sessionStorage.getItem(KEY)
