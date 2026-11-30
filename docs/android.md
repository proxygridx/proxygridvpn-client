# ProxyGridVPN for Android (Google Play)

The Android app is the Cordova app on the shared web UI (`client/web`), built and signed by
[`android-release.yml`](../.github/workflows/android-release.yml) (manual or release tags,
environment `android-release`). Emulators are not run on developer machines; builds and checks run in CI.

## Google Play rules the app follows

- **No steering to web purchases** (Payments policy): on Android, as on the App Store builds, the
  app hides the Upgrade, Billing and Manage plan links, and any server link to pricing, checkout,
  billing or upgrade pages goes to the website's VPN page instead (`client/web/app/store_rules.ts`,
  `isStoreBuild()`). Plans bought on proxygrid.net still work after sign-in.
- **Account deletion**: accounts can be created through the app's sign-up link, so the app offers
  an in-app path to delete the account. The account row (next to Sign out) links **Delete
  account** to `https://proxygrid.net/dashboard/account#delete` (`/vi/...` in Vietnamese). The
  same URL goes in the Play Console's Data safety form as the account deletion link.
- **Browser Routing** is desktop-only; the app says so on the ProxyGrid tab.

## ProxyGrid API access

The page loads from `file://` (`AndroidInsecureFileModeEnabled`), and cordova-android then turns on
`setAllowUniversalAccessFromFileURLs`, so the WebView does not apply CORS to `fetch`, as with the
Electron app. The API's CORS rules also allow the `https://localhost` origin and the
`X-PG-Installation-Id` header, in case the app moves to cordova-android's default origin. Android
uses the page's `fetch`; the native HTTP path is iOS and Mac Catalyst only (see [ios.md](ios.md)).
