// Copyright 2026 ProxyGrid
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package browserrouting

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/goccy/go-yaml"
	"golang.getoutline.org/sdk/transport"

	"localhost/client/go/outline/configregistry"
)

// maxDynamicKeySize bounds the response of a dynamic key (ssconf://) fetch.
const maxDynamicKeySize = 64 << 10

// NewUpstreamDialer returns the Shadowsocks stream dialer for one browser session.
//
// accessKey is an access key as the app stores it: an ss:// link, a dynamic key
// (ssconf://host/path, fetched over HTTPS), or the YAML/JSON a dynamic key returns. base is the
// direct dialer used to reach the VPN server (and the dynamic key URL); it is bound to the
// physical network interface so the gateway never loops through the system VPN.
//
// The result is never a direct dialer: a config that would dial targets directly is rejected,
// so a session can only fail closed, never leak.
//
// expectServer, when set, is the only server address this session may dial: the IPv4 of the exit
// the key is bound to. A key (for example a dynamic key) that now points anywhere else is
// rejected, and every later dial to another address fails, so a session can never silently
// change exits.
func NewUpstreamDialer(ctx context.Context, accessKey string, base transport.StreamDialer, expectServer string) (transport.StreamDialer, error) {
	accessKey = strings.TrimSpace(accessKey)
	if accessKey == "" {
		return nil, errors.New("empty access key")
	}
	if strings.HasPrefix(strings.ToLower(accessKey), "ssconf://") {
		text, err := fetchDynamicKey(ctx, accessKey, base)
		if err != nil {
			return nil, err
		}
		accessKey = text
	}
	transportConfig, err := transportConfigFromKey(accessKey)
	if err != nil {
		return nil, err
	}
	// Every session is pinned to one server address: the one it starts on, or expectServer. A
	// later change (for example a dynamic key that now points elsewhere) fails closed.
	var upstreamBase transport.StreamDialer = &pinnedDialer{base: base}
	if expectServer != "" {
		want, err := netip.ParseAddr(expectServer)
		if err != nil || !want.Is4() {
			return nil, errors.New("invalid exit address")
		}
		upstreamBase = &lockedDialer{base: base, want: want}
	}
	// UDP is never carried by a gateway: the packet side gets a dialer and a listener that always
	// fail, so no config can send UDP directly from this process.
	parser := configregistry.NewDefaultTransportProvider(upstreamBase, noPacketDialer{}, noPacketListener{})
	pair, err := parser.Parse(ctx, transportConfig)
	if err != nil {
		return nil, fmt.Errorf("invalid access key: %w", err)
	}
	if pair.StreamDialer == nil || pair.StreamDialer.ConnType != configregistry.ConnTypeTunneled {
		return nil, errors.New("access key does not tunnel TCP through a VPN server")
	}
	if expectServer != "" {
		if host := keyServerHost(transportConfig); host != "" && host != expectServer {
			if ip, err := netip.ParseAddr(host); err == nil && ip.Unmap().String() != expectServer {
				return nil, ErrEndpointChanged
			}
		}
	}
	return pair, nil
}

// ErrEndpointChanged means the key no longer points at the exit the session is bound to.
var ErrEndpointChanged = errors.New("exit verification failed: the VPN server address changed during this session")

// lockedDialer dials only the assigned exit's address. Host names are resolved and must resolve
// to that address; the connection then goes to the address itself.
type lockedDialer struct {
	base transport.StreamDialer
	want netip.Addr
}

func (d *lockedDialer) DialStream(ctx context.Context, addr string) (transport.StreamConn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Unmap() != d.want {
			return nil, ErrEndpointChanged
		}
		return d.base.DialStream(ctx, addr)
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip4", host)
	if err != nil {
		return nil, err
	}
	for _, ip := range ips {
		if ip.Unmap() == d.want {
			return d.base.DialStream(ctx, net.JoinHostPort(d.want.String(), port))
		}
	}
	return nil, ErrEndpointChanged
}

// pinnedDialer resolves the server on first use and then only ever dials that address.
type pinnedDialer struct {
	base transport.StreamDialer
	mu   sync.Mutex
	addr netip.Addr
}

func (d *pinnedDialer) DialStream(ctx context.Context, addr string) (transport.StreamConn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	var ips []netip.Addr
	if ip, err := netip.ParseAddr(host); err == nil {
		ips = []netip.Addr{ip.Unmap()}
	} else if ips, err = net.DefaultResolver.LookupNetIP(ctx, "ip4", host); err != nil {
		return nil, err
	}
	d.mu.Lock()
	pinned := d.addr
	if !pinned.IsValid() && len(ips) > 0 {
		d.addr = ips[0].Unmap()
		pinned = d.addr
	}
	d.mu.Unlock()
	for _, ip := range ips {
		if ip.Unmap() == pinned {
			return d.base.DialStream(ctx, net.JoinHostPort(pinned.String(), port))
		}
	}
	return nil, ErrEndpointChanged
}

// keyServerHost returns the server host of a simple Shadowsocks key (ss:// link or legacy JSON),
// or "" for other config shapes (which the locked dialer still enforces on every dial).
func keyServerHost(cfg any) string {
	switch v := cfg.(type) {
	case string:
		if u, err := url.Parse(strings.TrimSpace(v)); err == nil && u.Scheme == "ss" {
			return u.Hostname()
		}
	case map[string]any:
		if s, ok := v["server"].(string); ok {
			return s
		}
	}
	return ""
}

type noPacketDialer struct{}

func (noPacketDialer) DialPacket(context.Context, string) (net.Conn, error) {
	return nil, errors.New("UDP is not carried by Browser Routing")
}

type noPacketListener struct{}

func (noPacketListener) ListenPacket(context.Context) (net.PacketConn, error) {
	return nil, errors.New("UDP is not carried by Browser Routing")
}

// transportConfigFromKey returns the transport part of an access key. It accepts the same
// formats as the app's tunnel config parser: an ss:// link, legacy Shadowsocks JSON, or the
// YAML/JSON provider format with a "transport" field (and an optional "error").
func transportConfigFromKey(text string) (any, error) {
	var s string
	if err := yaml.Unmarshal([]byte(text), &s); err == nil {
		return s, nil
	}
	var m map[string]any
	if err := yaml.Unmarshal([]byte(text), &m); err != nil {
		return nil, fmt.Errorf("access key is not a valid link or config: %w", err)
	}
	if e, ok := m["error"]; ok {
		msg := "the VPN provider returned an error"
		if em, ok := e.(map[string]any); ok {
			if s, ok := em["message"].(string); ok && s != "" {
				msg = s
			}
		}
		return nil, errors.New(msg)
	}
	if t, ok := m["transport"]; ok {
		// Round-trip through JSON so the parser sees plain maps, as the app does.
		b, err := json.Marshal(t)
		if err != nil {
			return nil, err
		}
		var out any
		if err := json.Unmarshal(b, &out); err != nil {
			return nil, err
		}
		return out, nil
	}
	// Legacy Shadowsocks JSON: the whole object is the transport.
	b, err := json.Marshal(m)
	if err != nil {
		return nil, err
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// fetchDynamicKey fetches a dynamic key over HTTPS through the base (direct, interface-bound)
// dialer.
func fetchDynamicKey(ctx context.Context, ssconf string, base transport.StreamDialer) (string, error) {
	url := "https://" + ssconf[len("ssconf://"):]
	client := &http.Client{
		Timeout: 20 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				return base.DialStream(ctx, addr)
			},
			Proxy:               nil,
			ForceAttemptHTTP2:   false,
			TLSHandshakeTimeout: 10 * time.Second,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if req.URL.Scheme != "https" {
				return errors.New("dynamic key redirected to a non-HTTPS URL")
			}
			if len(via) >= 3 {
				return errors.New("too many redirects")
			}
			return nil
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", errors.New("invalid dynamic key URL")
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("could not fetch the dynamic key: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxDynamicKeySize+1))
	if err != nil {
		return "", fmt.Errorf("could not read the dynamic key: %w", err)
	}
	if len(body) > maxDynamicKeySize {
		return "", errors.New("dynamic key response is too large")
	}
	if resp.StatusCode != http.StatusOK {
		// The server explains unavailable or removed exits and quota limits in the body, for
		// example {"error": {"message": "This exit is unavailable right now. ..."}}.
		var e struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(body, &e) == nil && e.Error.Message != "" && len(e.Error.Message) <= 300 {
			return "", errors.New(e.Error.Message)
		}
		return "", fmt.Errorf("dynamic key fetch failed: HTTP %d", resp.StatusCode)
	}
	return string(body), nil
}

// isLoopbackAddress reports whether a dial address (host:port) is a loopback IP.
func isLoopbackAddress(address string) bool {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}
