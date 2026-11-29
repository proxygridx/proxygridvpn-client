# Browser Routing

Browser Routing opens a browser whose traffic goes through a ProxyGrid VPN server, picked by
country and, where the server has several, by exit IP. It is **proxy-level routing of that one
browser**, not a per-app VPN:

- Other apps, and the user's other browser windows, are not affected.
- Only TCP is carried. UDP (WebRTC media, QUIC) is not; managed sessions turn QUIC off and keep
  WebRTC on proxied connections only.
- True per-process VPN (WFP / NetworkExtension per-app rules) is not implemented.

Desktop only (Windows; macOS in CI; Linux best effort).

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

## Countries and exit IPs

The UI asks for a browser, then a country, then an exit IP (or **Auto**). Changing the exit
keeps the country.
- `client/web/app/proxygrid/exits.ts` is the only code that reads the exit list.
- While the backend lists no exits (today), each region has exactly one exit, its server. No
  picker is shown; the IP appears once measured. The client never invents exits.
- With an exit chosen, the key comes from `POST /vpn/keys {region, exit_id}`, which is bound to
  that exit on the server.
- For Auto or a single exit, the region's existing key is reused, the same one the system VPN
  uses. No key is created per launch.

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
  `client/electron/browser_routing/test/routing_network_test.mjs`. That test uses real browsers
  and real packets:
  - Chrome, Edge, Firefox and a fourth Chromium session start at the same time, each on its own
    gateway and simulated exit (local Shadowsocks servers sending from 127.0.0.11 onwards).
  - Exit consistency: every request leaves from its exit, matching the gateway's measurement.
  - Remote DNS: the test name exists only at the servers.
  - Killing one exit blocks only that browser; stopping one session leaves the others running.
  - Leak checks:
    - Chromium net-log: no local DNS, QUIC or direct UDP;
    - Firefox: DNS log;
    - WebRTC: candidates.
  - Refusal of a non-browser process and of the LAN address.
  - Gateway memory and CPU use.
  - A real `outline-ss-server` exit, compared with the runner's public IP.
- Live tests against ProxyGrid servers need a test account and are run separately.
