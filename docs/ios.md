# iOS builds

## What CI does

- [`ios-simulator.yml`](../.github/workflows/ios-simulator.yml), on every relevant pull request:
  - **simulator**: builds the app unsigned for the iOS Simulator, checks the bundle ID and the
    packaged ProxyGrid account configuration, installs and launches it on a simulator, and uploads a
    screenshot.
  - **archive-check**: the App Store configuration (Release, `iphoneos`) archived without signing.
    It checks the app and its packet-tunnel extension (bundle IDs, matching version and build
    number, extension point), the account configuration and the Vietnamese strings.
- [`ios-release.yml`](../.github/workflows/ios-release.yml) (manual only, environment `app-store`)
  archives with the Apple Distribution certificate and the App Store profiles, exports a signed
  IPA (kept as a workflow artifact), and uploads it to App Store Connect / TestFlight only when
  the `upload` input is checked. It checks that each profile is an App Store profile for the right
  bundle ID with the Network Extension and app group entitlements, and prints the signing identity
  and entitlements of the result. Signing material is deleted at the end of the job.

The Simulator cannot run the packet tunnel, so the VPN itself is only testable on a device
(TestFlight). Simulator runs never happen on a developer Mac; they run on GitHub's macOS runners.

## Versions

The App Store accepts only numeric versions (`1.0.0`), not `1.0.0-beta.4`. TestFlight builds are
`1.0.0` with a growing build number (default: the workflow run number + 100). The app and the
extension always get the same version and build number.

## App Store rules the app follows

- **No purchase links** (guideline 3.1.1): on App Store builds (and Google Play builds, see
  [android.md](android.md)) the app hides the Upgrade, Billing
  and Manage plan links, and any server link to pricing goes to the website's VPN page instead.
  Plans bought on proxygrid.net still work in the app (3.1.3(b), multiplatform services).
- **Browser Routing** is desktop-only; the iOS app says so on the ProxyGrid tab.
- **ProxyGrid API requests go through native HTTP on iOS.** The app's page runs at
  `app://localhost`, which API Gateway cannot allow in its CORS rules (it accepts only http(s)
  origins). So `ProxyGridApi` uses the plugin's `apiRequest` (URLSession, cookie-less, only
  `https://api.proxygrid.net`). Sign-in (Cognito) and everything else use the page as before. The
  simulator job proves it: the app, launched with `-pgSelfTest`, reports `/public/pricing` = 200 and
  an unauthenticated `/vpn/status` = 401 through the native path.
- **Account deletion** (5.1.1(v)): accounts can be created through the app's sign-up link, so the
  app must let users start account deletion. The account row (next to Sign out) links **Delete
  account** to `https://proxygrid.net/dashboard/account#delete` (`/vi/...` in Vietnamese), on every
  platform. The page must be live on proxygrid.net before App Review.

## Signing team

The Xcode projects use the **Phu Duc** team (`797NU6L392`) for the app (`net.proxygrid.vpn.ios`,
Mac Catalyst `net.proxygrid.vpn.macos`) and its packet tunnel extensions (`.VpnExtension`), with
the app group `group.net.proxygrid.vpn`. Development provisioning profiles with Network Extension
(packet-tunnel-provider) and App Groups exist, so a development-signed device build works from Xcode.

## Owner checklist: TestFlight and the App Store

All files go to `/Volumes/DATA/Working/outline/.security-work/ios/` (not a git repository). Never
commit or paste them anywhere.

**Status (owner decision): get an Organization developer account.** Apple accepts VPN apps only
from organizations (guideline 5.4), and the Phu Duc membership is an individual one. Until the
organization account exists, `ios-release.yml` can still produce a signed build, and **internal**
TestFlight testing on the owner's own devices is possible once a distribution certificate exists.
App Store submission and external TestFlight wait for the organization account.

1. **Organization enrollment** (do this first): <https://developer.apple.com/programs/enroll/>
   - A **legal entity** (company or organization) that can sign contracts with Apple. Sole
     proprietorships and trade names don't qualify.
   - A **D-U-N-S number** for that entity. Look it up or request one free at
     <https://developer.apple.com/enroll/duns-lookup/>; it can take up to a few weeks.
   - A **public website** on the organization's domain (proxygrid.net), and an Apple Account email
     on that domain is recommended.
   - The enrolling person must have legal authority to bind the organization.
   - Either **convert the existing Phu Duc membership** to an organization, by asking Apple through
     <https://developer.apple.com/contact/> (Membership and Account). This keeps the team ID
     `797NU6L392`, the registered bundle IDs and profiles, so nothing changes in the project.
   - Or **enroll a new organization account**. The new team ID must then go into the Xcode
     projects (`DEVELOPMENT_TEAM`) and `ios-release.yml` (`TEAM_ID`), and the bundle IDs
     `net.proxygrid.vpn.ios*` and the app group must be moved to the new team (or new IDs chosen).
   - Converting is simpler for this project.
2. **App IDs**: at <https://developer.apple.com/account/resources/identifiers/list> confirm that
   `net.proxygrid.vpn.ios` and `net.proxygrid.vpn.ios.VpnExtension` have **Network Extensions** and
   **App Groups** (`group.net.proxygrid.vpn`) enabled. They already do for the development profiles.
3. **Apple Distribution certificate** (no Xcode needed):

   ```bash
   mkdir -p /Volumes/DATA/Working/outline/.security-work/ios && chmod 700 /Volumes/DATA/Working/outline/.security-work/ios
   ```

   ```bash
   cd /Volumes/DATA/Working/outline/.security-work/ios && openssl genrsa -out apple-distribution.key 2048 && chmod 600 apple-distribution.key && openssl req -new -key apple-distribution.key -out apple-distribution.csr -subj "/emailAddress=contact@proxygrid.net/CN=ProxyGrid Apple Distribution/C=VN"
   ```

   Upload `apple-distribution.csr` at <https://developer.apple.com/account/resources/certificates/add>
   (choose **Apple Distribution**), download the certificate as `distribution.cer` into the same
   folder, then:

   ```bash
   cd /Volumes/DATA/Working/outline/.security-work/ios && openssl x509 -inform DER -in distribution.cer -out apple-distribution.pem && openssl rand -hex 24 > apple-distribution.p12.pass && chmod 600 apple-distribution.p12.pass && openssl pkcs12 -export -inkey apple-distribution.key -in apple-distribution.pem -out apple-distribution.p12 -passout file:apple-distribution.p12.pass && chmod 600 apple-distribution.p12
   ```

   (This uses macOS's built-in `openssl`. With Homebrew OpenSSL 3, add `-legacy` to the
   `pkcs12` command so macOS can import the file.)
4. **App Store provisioning profiles** at <https://developer.apple.com/account/resources/profiles/add>,
   **Distribution > App Store Connect**:
   - App ID `net.proxygrid.vpn.ios`, the certificate from step 3, name e.g. `ProxyGridVPN iOS App Store`;
     download it as `app.mobileprovision`.
   - App ID `net.proxygrid.vpn.ios.VpnExtension`, the same certificate, name e.g.
     `ProxyGridVPN VpnExtension App Store`; download it as `extension.mobileprovision`.
   The workflow reads the names from the files and refuses profiles without the Network Extension
   or app group entitlements.
5. **App Store Connect record** at <https://appstoreconnect.apple.com/apps> > **+** > New App:
   iOS, name **ProxyGridVPN**, primary language English (U.S.), bundle ID `net.proxygrid.vpn.ios`,
   SKU `proxygridvpn-ios`, full access. Then:
   - Privacy policy URL: `https://proxygrid.net/privacy`.
   - **App Privacy** (suggested answers, owner to confirm): Contact Info > Email Address (account;
     App Functionality; linked to the user; not used for tracking). Identifiers > Device ID (the
     random installation ID, used only to prevent abuse of the Free plan; App Functionality;
     linked; not tracking). Usage Data > Other Usage Data (VPN data volume for the plan quota; App
     Functionality; linked; not tracking). No tracking.
   - **Export compliance**: the app uses standard encryption (TLS, Shadowsocks AEAD) only. The app
     declares `ITSAppUsesNonExemptEncryption = false`; confirm that this matches your answer.
   - **Account deletion page** `https://proxygrid.net/dashboard/account#delete` must be deployed
     before submitting for review (the app already links to it).
6. **App Store Connect API key** at <https://appstoreconnect.apple.com/access/integrations/api> >
   Team Keys > **+**: name `ProxyGridVPN CI`, access **App Manager**. Download
   `AuthKey_<KEY_ID>.p8` (it can be downloaded only once) into `.security-work/ios/`, run
   `chmod 600` on it, and note the **Key ID** and the **Issuer ID** shown on that page.
7. **GitHub environment and secrets** (run in `/Volumes/DATA/Working/outline/.security-work/ios`;
   values are read from the files, never typed):

   ```bash
   GH_TOKEN=$(gh auth token --user proxygrid-dev) gh api -X PUT repos/proxygridx/proxygridvpn-client/environments/app-store -F "reviewers[][type]=User" -F "reviewers[][id]=$(GH_TOKEN=$(gh auth token --user proxygrid-dev) gh api users/proxygrid-dev -q .id)" -F prevent_self_review=false
   ```

   ```bash
   base64 -i apple-distribution.p12 | GH_TOKEN=$(gh auth token --user proxygrid-dev) gh secret set IOS_DIST_CERT_P12_BASE64 --env app-store --repo proxygridx/proxygridvpn-client
   ```

   ```bash
   tr -d '\n' < apple-distribution.p12.pass | GH_TOKEN=$(gh auth token --user proxygrid-dev) gh secret set IOS_DIST_CERT_PASSWORD --env app-store --repo proxygridx/proxygridvpn-client
   ```

   ```bash
   base64 -i app.mobileprovision | GH_TOKEN=$(gh auth token --user proxygrid-dev) gh secret set IOS_PROFILE_APP_BASE64 --env app-store --repo proxygridx/proxygridvpn-client
   ```

   ```bash
   base64 -i extension.mobileprovision | GH_TOKEN=$(gh auth token --user proxygrid-dev) gh secret set IOS_PROFILE_EXTENSION_BASE64 --env app-store --repo proxygridx/proxygridvpn-client
   ```

   ```bash
   base64 -i AuthKey_*.p8 | GH_TOKEN=$(gh auth token --user proxygrid-dev) gh secret set ASC_API_KEY_P8_BASE64 --env app-store --repo proxygridx/proxygridvpn-client
   ```

   Replace the two placeholders with the IDs from step 6:

   ```bash
   GH_TOKEN=$(gh auth token --user proxygrid-dev) gh secret set ASC_KEY_ID --env app-store --repo proxygridx/proxygridvpn-client --body "<KEY_ID>"
   ```

   ```bash
   GH_TOKEN=$(gh auth token --user proxygrid-dev) gh secret set ASC_ISSUER_ID --env app-store --repo proxygridx/proxygridvpn-client --body "<ISSUER_ID>"
   ```

8. **First build**: run **ProxyGridVPN / iOS App Store build** with version `1.0.0` and `upload`
   unchecked, and approve the `app-store` deployment. Check the signed IPA. Then run it again with
   `upload` checked. After processing, add internal testers in TestFlight. External testers need a
   short Beta App Review.
