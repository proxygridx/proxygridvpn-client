# ProxyGridVPN privacy policy

This policy covers the ProxyGridVPN client apps built from this repository. The hosted
ProxyGrid service (accounts, billing, VPN servers) is covered by the
[ProxyGrid privacy policy](https://proxygrid.net/privacy).

## What the app sends, and to whom

ProxyGridVPN only connects to systems you choose, plus the update check below.

| When | Destination | What is sent |
|---|---|---|
| You connect to a server | The VPN server in your access key (your own server, or a ProxyGrid server) | Your network traffic, encrypted with Shadowsocks. |
| You add an `ssconf://` dynamic key | The web address in that key | A request for the current server settings. |
| You sign in to a ProxyGrid account (optional) | `cognito-idp.ap-northeast-1.amazonaws.com` (Amazon Cognito, used by ProxyGrid for sign-in) and `api.proxygrid.net` | Your email and a password proof (the password itself never leaves the device), then requests for your plan, usage and access keys. |
| You get a ProxyGrid access key (signed in) | `api.proxygrid.net` | The app's installation ID (see below) in the `X-PG-Installation-Id` header. It is sent only with this request (`POST /vpn/keys`), never with anything else. |
| Windows (and later macOS) desktop app: at start, every 6 to 12 hours, after the computer wakes, and when you choose **Check for updates** | `proxygrid.net` (`/dl/updates/vpn/<channel>.json` and its signature) | A plain request for the signed update information, with the app version and platform in the user agent. No account, installation or device identifier, and no usage data. If an update is available it is downloaded from the ProxyGridVPN GitHub release (or `proxygrid.net/dl/`). |

The app does **not** collect analytics. Crash reporting (Sentry) is compiled in only when a
build sets `SENTRY_DSN`; builds from this repository's public workflow do not set it, so they
send no crash reports.

If you use only your own servers ("My own servers" mode), the app never contacts ProxyGrid,
apart from the update check, which you can turn off.

## What is stored on your device

Access keys and your ProxyGrid session are stored in the operating system's protected storage
(Apple Keychain, Android Keystore, or Electron safeStorage on Windows and Linux). On Android
and iOS, removing the app removes them. On Windows, delete the app's data folders (`%APPDATA%\Outline` and
`%APPDATA%\net.proxygrid.vpn`) after uninstalling ([how](docs/windows.md#uninstall)); on macOS, keychain items can be removed in
Keychain Access.

## Installation ID

On first launch the app creates a random installation ID (a UUID version 4 made from random
numbers). It is not derived from your hardware, network, advertising ID or any other identifier,
and it is the same for every account you sign in with on this installation.

- **What it's for:** only to help ProxyGrid prevent abuse of the Free plan (for example, one
  device creating many free accounts). The server stores only a keyed hash of it, and nothing
  in the app restricts you based on it.
- **Where it is kept:** with your access keys, in the operating system's protected storage.
- **When it is sent:** only as described in the table above, and only when you are signed in to
  ProxyGrid. If you use only your own servers, it is never sent.
- **Resetting it:** on the ProxyGrid tab, choose **Reset installation ID**. The app replaces it
  with a new random ID and keeps no copy of the old one. Reinstalling the app also gives it a new
  ID on Android and iOS.

Any verification for the Free plan (such as confirming your email) happens on the ProxyGrid
website, not in the app.

## Turning things off

- Don't sign in to ProxyGrid, and the app makes no ProxyGrid account requests.
- Remove a server or sign out to delete its key from the device.
- Reset the installation ID at any time (ProxyGrid tab > **Reset installation ID**).
- Turn off automatic update checks under **Settings > Updates > Check for updates
  automatically**. When it is off, the app makes no update requests unless you choose **Check for
  updates**. Updates are never installed without your click, and the app asks before anything
  that would disconnect the VPN.

## Contact

Questions about this policy: contact@proxygrid.net. Security reports: see [SECURITY.md](SECURITY.md).
