# Browser Routing

Browser Routing opens a browser whose traffic goes through a ProxyGrid VPN server, picked by
country and, where the server has several, by exit IP. It is **proxy-level routing of that one
browser**, not a per-app VPN:

- Other apps, and the user's other browser windows, are not affected.
- Only TCP is carried. UDP (WebRTC media, QUIC) is not; managed sessions turn QUIC off and keep
  WebRTC on proxied connections only.
- True per-process VPN (WFP / NetworkExtension per-app rules) is not implemented.

Desktop only:
- **Windows:** Browser Routing and the system VPN, together or separately.
- **macOS:** a separate Electron desktop app (`npm run action client/electron/build mac -- --arch
  arm64`) with **Browser Routing only**. The system VPN isn't available in Electron on macOS (the
  macOS system VPN is the Mac Catalyst app). It's built unsigned and launch-tested in CI, and isn't
  shipped until a Developer ID Application certificate exists for signing and notarization.
- **Linux:** best effort.

## How it works

```
managed browser ──SOCKS5──▶ pg-gateway (127.0.0.1:random) ──Shadowsocks──▶ ProxyGrid VPN server ──▶ site
  (new profile)              one gateway per session          bound to the physical interface
```

- **`pg-gateway`** (`client/go/outline/cmd/pg-gateway`, package
  `client/go/outline/browserrouting`) is an unprivileged helper started by the app. It is
  controlled over stdin/stdout with JSON lines. Access keys travel only over that pipe: never on
  the command line, and never logged.
- **One gateway per session.** Each has its own SOCKS5 listener and its own Shadowsocks dialer,
  made from that session's access key. Stopping or failing one never touches another.
- **SOCKS5 CONNECT only.** No BIND and no UDP ASSOCIATE. Domain names are passed to the server
  (remote DNS).
  - Targets on the local machine or private networks are refused: loopback, RFC 1918,
    link-local, CGNAT, `localhost`, `*.local`.
- **Peer-process check.** Chrome does not support SOCKS5 authentication, so the gateway accepts a
  connection only from a process in the launched browser's process tree:
  - **Windows:** `GetExtendedTcpTable` gives the owner of the socket, then the parent chain is
    walked.
  - **macOS:** libproc, looking at the file descriptors of the tree.
  - **Linux:** best effort, using `/proc`.
  - The browser's root process is identified by PID and start time, so a reused PID is not
    trusted.
  - Anything that cannot be verified is refused, and only counted.
- **Fail closed.** If the server cannot be reached, the browser gets a SOCKS5 failure and the
  page fails to load. Nothing is ever dialled directly.
  - A key whose config would dial directly is rejected.
  - Stopping a session closes its listener and every open connection.
- **Upstream bound to the physical interface**, so Browser Routing and the system VPN can run at
  the same time without looping:
  - **Windows:** `IP_UNICAST_IF` on the interface of the `0.0.0.0/0` route. The system VPN uses
    `0/1` and `128/1`.
  - **macOS:** `IP_BOUND_IF` on the default route's non-tunnel interface.
  - **Linux:** not bound (that would need privileges), so the system VPN and Browser Routing
    together are not supported there.
- **Exit IP.** Each session's public exit IP is measured by the gateway itself, through that
  session's own dialer (`api.ipify.org`). It is checked before the browser starts and shown with
  the session's status.
- **Counters.** Per-session byte counters come from the gateway. The data allowance is the
  account's, shared by every session and the system VPN.

## Managed browsers

A session always starts a **new browser instance with a new, empty profile** under the app's data
folder. The profile is deleted when the session ends. Existing profiles and running windows are
never touched.

| Browser | How |
|---|---|
| Chrome, Edge, Brave, Vivaldi, Chromium | Flags. See `chromiumArgs` in `client/electron/browser_routing/browsers.ts`. |
| Firefox | `-no-remote -new-instance -profile <dir>`, plus `user.js`. See `firefoxPrefs`. |
| ProxyGrid Browser | Not launched with flags. The app opens `proxygrid-browser://launch?region=<region>` and the browser uses its own native VPN route. It never uses these gateways. |

Chromium flags:
- `--proxy-server=socks5://127.0.0.1:<port>`, plus `--proxy-bypass-list=<-loopback>` so even
  loopback goes to the gateway, which refuses it.
- `--host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"`, so nothing resolves locally.
- `--disable-quic` and WebRTC `disable_non_proxied_udp`.
- Prediction, DNS prefetch, DoH and async DNS off.
- No pings, crash upload or domain reliability.

Firefox prefs:
- SOCKS5 with `socks_remote_dns`.
- `trr.mode=5`.
- `failover_direct=false`.
- `allow_hijacking_localhost=true`.
- HTTP/3 off, no prefetch or predictor.
- WebRTC ICE limited to proxied, default-address, no-host candidates.

## Country lock

The user selects **one country**. Every managed browser gets an exit in that country only, a
different exit per browser while enough healthy exits exist, then shared fairly (KR-01, 02, 03,
01, 02...). Never another country, never direct. See
`specs/proxygridvpn-browser-routing-country-lock-2026-11-29.md`.

- **Catalog:** `GET /vpn/locations` (exit pools API v1), parsed in
  `client/web/app/proxygrid/exits.ts`. While that endpoint returns 404 (not deployed), the
  catalog has one exit per region from `GET /vpn/plans` and uses the legacy region key. Exits are
  never invented.
- **Auto Assign** picks the healthy exit with the fewest local routes. A manual choice lists only
  the selected country's healthy exits. ProxyGrid Browser handoffs count in the balance.
- **Pinned keys only:** each route uses `POST /vpn/keys {exit_id}` (reused). Routes never use
  `{country}` or `{location}` auto keys, which the server may move to another exit.
- **Verification before "Connected":**
  - the key must be pinned to the chosen exit;
  - the key's exit country must be the selected country;
  - the key's `exit.ipv4` must equal the listed IPv4;
  - the IP measured through the route's own gateway must equal it.
  Any mismatch refuses the route ("Exit verification failed"). A route shows Connected only after
  this check.
- **Endpoint pinning:** each gateway pins the server address its session starts on. If the key
  (for example a dynamic key) later points anywhere else, every dial fails: the route never
  changes exits silently.
- **Country change** stops every route (their browsers fail closed), then reassigns the same
  browsers in the new country. No old-country route survives.
- **Exit failure** stops only that route and shows the error; the browser stays blocked. The
  others keep working. An off-by-default policy ("If an exit fails, switch that browser to another
  exit in the same country") moves it to another exit of the same country, with a notice. If no
  exit is left in the country, routing is blocked.
- **Browsers:** Chrome, Cốc Cốc, Edge, Brave, Vivaldi, Chromium (flags), Firefox (user.js), and
  any executable the user adds. Each route is a new instance with its own new profile, so it never
  attaches to a running personal instance.
- **ProxyGrid Browser** gets `proxygrid-browser://launch?v=1&region=<location>&exit=<exit_id>`,
  with no keys or tokens, and pins that exit on its own native route.
- **Sticky:** a route keeps its exit for its whole life. Restart keeps the exit; moving to another
  exit is an explicit action.

## IPv6

IPv6 is not routed in managed sessions until it is proven to go through the tunnel end to end:
the gateway refuses IPv6 literal targets. Names are resolved by the VPN server, so a browser never
needs a local IPv6 path. The CI test checks that a page cannot reach an IPv6 address.

## Tests

- `go test ./client/go/outline/browserrouting/` covers:
  - SOCKS5 through a Shadowsocks server, with counters;
  - refusal of untrusted processes;
  - refusal of local and private targets;
  - CONNECT-only;
  - fail closed when the upstream is down;
  - loopback-only listening;
  - independent sessions;
  - dropping connections on stop;
  - exit-IP measurement through the session's own dialer;
  - accepted key formats;
  - the control protocol.
- `.github/workflows/browser-routing.yml` (Windows and macOS runners) runs those tests, then
  `client/electron/browser_routing/test/routing_network_test.mjs`. That test drives the real
  country-lock controller against a mock `/vpn/locations`, with real browsers and real packets
  (Korea sel1-3 and Japan tyo1-2 simulated by local servers). It covers tests A to E: Japan, then
  a switch to Korea with no surviving Japanese route; four routes on three Korean exits; one exit
  down (blocked, no move, then same-country failover when enabled). It also checks:
  - Three exits in one country (local Shadowsocks servers sending from 127.0.0.11, .12, .13).
    Chrome on KR #1, Firefox on KR #2, Edge on KR #3 and a fourth Chromium session sharing KR
    #1's key start at the same time, each on its own gateway.
  - A launch whose server-reported exit IP does not match the measured one is refused.
  - Sticky: switching one session to another exit restarts only that browser; the others keep
    their exits.
  - IPv6 targets are not reachable.
  - Exit consistency: every request leaves from its exit, matching the gateway's measurement.
  - Remote DNS: the test name exists only at the servers.
  - Killing one exit blocks only that browser (no move to another exit); the others keep loading.
  - Leak checks:
    - Chromium net-log: no local DNS, no QUIC session or packet, no UDP packet sent (Chrome's
      IPv6 reachability check connects a UDP socket without sending; it is listed, not
      counted);
    - Firefox: DNS log;
    - WebRTC: candidates.
  - Refusal of a non-browser process and of the LAN address.
  - Gateway memory and CPU use.
  - A real `outline-ss-server` exit, compared with the runner's public IP.
- `.github/workflows/live-browser-routing.yml` is the live test on real ProxyGrid exits. It runs
  only by hand (workflow_dispatch), one run at a time, signed in to a dedicated test account
  from the `PG_LIVE_EMAIL` / `PG_LIVE_PASSWORD` repository secrets (masked in logs; pull
  requests never get them). `client/electron/browser_routing/test/live_routing_test.mjs` uses the
  real sign-in, account, pools API, controller, launcher and `pg-gateway`, with Chrome, Cốc Cốc,
  Firefox and Edge driven over their DevTools connections (CDP, WebDriver BiDi):
  - A: South Korea, Auto Assign, four browsers. Each browser's public IPv4, read inside that
    browser by two independent sites (api.ipify.org, checkip.amazonaws.com), must equal its
    exit's registry IPv4; the four must be distinct and in the KR pool. Leak checks on real
    sites: WebRTC (STUN), IPv6 (an IPv6-only site must fail; a dual-stack site must see the exit
    IPv4), and DNS (no local lookups in Chromium's net-log or Firefox's resolver log).
  - D: the test account's own key for one route is revoked. That route must fail and stay
    blocked with no fallback; the other routes keep their exits.
  - B: four browsers pinned to two exits share them 2 + 2, each on its pinned exit.
  - Quota: the account's `used_bytes` grows by the routed traffic (nodes report about every
    60 seconds).
  It needs at least four healthy Korean exits (input `min_kr_exits`).
