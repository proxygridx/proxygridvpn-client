# In-app updates (desktop)

ProxyGridVPN for Windows checks for a newer release, tells you, downloads it in the background and
installs it only when you click **Update now**. macOS uses the same code; it ships once the app can
be signed with a Developer ID.

## How it works

1. **Check.** At start (after a minute), every 6 to 12 hours (random), after the computer wakes,
   and on **Settings > Updates > Check for updates**, the app fetches
   `https://proxygrid.net/dl/updates/vpn/<channel>.json` and `<channel>.json.sig`. The request
   carries no account, installation or device identifier.
2. **Verify before trusting anything.** The `.sig` file is an Ed25519 signature over the exact
   bytes of the manifest. The app checks it against the public keys built into it
   (`client/electron/updates/public_keys.json`) before it reads any field. Then:
   - `schema`, `app` and `channel` must match;
   - `expires_at` must be in the future and `issued_at` not more than 10 minutes ahead;
   - `issued_at` must not be older than the last manifest accepted on this channel (replay);
   - the version must be newer than the installed one (semver with prereleases): no downgrades;
   - only the entry for this build's platform is used (`windows-x86` for the Intel/AMD app,
     `windows-aarch64` for Windows on ARM);
   - the download address must be this repository's GitHub releases or `proxygrid.net/dl/`.
   A website page answered instead of a manifest counts as "no update information".
3. **Download.** In the background (on by default), resumable after an interruption, into the
   app's data folder. The file must match the signed size and SHA-256 exactly, or it is deleted and
   never run. It is checked again right before it starts.
4. **Install, only on click.** If the VPN is connected or Browser Routing is running, the app first
   says what installing interrupts ("Installing will disconnect the VPN for about a minute...")
   with **Continue** or **Later**. On Continue it stops Browser Routing, disconnects the VPN,
   and starts the official installer silently (`/S --updated --force-run`). Windows shows its UAC
   prompt. The app closes; the installer replaces it and starts the new version.
   - If the VPN was connected, the new version reconnects the same way it does after a restart.
     Browser Routing routes are never restarted automatically.
   - If UAC is declined, the old version keeps running and says so.
   - If the installer did not finish, the next start shows "The update didn't finish. Your
     previous version is still installed" with **Try again** and **Open installer** (the verified
     installer, in its normal wizard).
   - The new version deletes the downloaded installer. While the finishing installer still holds
     the file, it retries; if the app is closed first, it resumes on the next start.
5. **Nothing is lost.** Settings, servers and keys, the account session, the installation ID and
   Browser Routing settings live in the app's data folder, `%APPDATA%\Outline` (a name kept from
   the open-source Outline client), which the installer keeps. The
   upgrade keeps the TAP adapter and reinstalls the routing service.

`critical: true` or an installed version below `minimum_supported_version` makes the notice
prominent (and the second cannot be snoozed). Neither ever installs, disconnects or closes anything
by itself. **Remind me later** hides a version's notice for 24 hours.

## Releasing

1. Push the release tag. The Windows release workflow builds, tests and drafts the release, then
   the `update-manifest` job (environment `release-signing`, which requires approval) signs
   `beta.json` (and `stable.json` for a stable release) and attaches them to the draft.
   If that job was skipped (tag runs up to `proxygridvpn-v1.0.0-beta.5` skipped it whenever
   SignPath signing was skipped), run the **Sign update manifest** workflow with `reissue` for
   the tag instead; no re-tag is needed.
2. Verify and publish the GitHub release.
3. Run, locally, with your own AWS credentials:

   ```bash
   scripts/updates/publish-manifest.sh proxygridvpn-v1.0.0-beta.5
   ```

   It verifies the signature and re-downloads every installer from the published release to check
   size and SHA-256 before uploading to `s3://proxygrid-frontend-prod/dl/updates/vpn/`, then reads
   the files back from proxygrid.net and verifies them again. No AWS credentials are in this repo or
   its CI.
4. Manifests expire after 30 days. Before that, run the **Sign update manifest** workflow
   (`refresh`) and publish again. An expired manifest only means no update is offered.

**Never publish a `latest.yml` under `proxygrid.net/vpn/download/windows/`.** Version
1.0.0-beta.3 still contains electron-updater, which polls that address; it would download such a
file's installer and install it on quit with no signature check.

**1.0.0-beta.5 is the first version with in-app updates.** Users of 1.0.0-beta.3 and earlier
install it manually once (there is no Windows 1.0.0-beta.4; that number was used only for an
Android build).

## Signing key

The private key exists only as the `PG_UPDATE_SIGNING_KEY` secret in the `release-signing`
environment (and in the owner's offline copy). Its public key is in
`client/electron/updates/public_keys.json`. A second key can be added there before rotating; old
apps accept any key they were built with. A build without public keys has in-app updates turned off.

To confirm the secret matches the built-in public key without signing anything, run the **Sign
update manifest** workflow with mode `check-key` (it prints only whether it matches). The release
workflow's signing job makes the same check before every signature.

## Tests

- `node client/electron/updates/test.action.mjs`: manifest verification, replay, expiry,
  downgrade, platform and URL rules, semver.
- `client/web/app/updates.spec.ts`: which notice is shown, and the install warning.
- `.github/workflows/update-upgrade-test.yml` (Windows): installs N and updates it to N+1 with a
  throwaway test key, covering a bad signature, a replayed manifest, the wrong architecture,
  Remind me later, a corrupted download, an interrupted and resumed download, the install
  confirmation, the install itself, data survival, the service and TAP adapter, and an unfinished
  update. Production keys are never used in tests.
