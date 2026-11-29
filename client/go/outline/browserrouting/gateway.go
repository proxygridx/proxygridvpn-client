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

// Package browserrouting implements Browser Routing gateways: for each managed browser session,
// a local SOCKS5 server on 127.0.0.1 whose connections go through that session's own Shadowsocks
// upstream. It is proxy-level routing of one browser's traffic, not a per-process VPN: UDP is not
// carried, only TCP CONNECT.
//
// Every gateway fails closed. A connection is accepted only from a process in the managed
// browser's process tree, targets on the local machine or private networks are refused, and if
// the upstream cannot be reached the browser gets a SOCKS5 failure; nothing is ever dialled
// directly.
package browserrouting

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.getoutline.org/sdk/transport"
)

// Status is a session's routing state, as the app shows it.
type Status string

const (
	StatusStarting     Status = "starting"
	StatusConnected    Status = "connected"
	StatusUpstreamDown Status = "upstream_down"
	StatusStopped      Status = "stopped"
)

const (
	handshakeTimeout = 10 * time.Second
	dialTimeout      = 15 * time.Second
)

// Stats are a session's counters.
type Stats struct {
	Session    string `json:"session"`
	Status     Status `json:"status"`
	Port       int    `json:"port"`
	BytesUp    int64  `json:"bytesUp"`
	BytesDown  int64  `json:"bytesDown"`
	Conns      int64  `json:"conns"`
	ActiveConn int64  `json:"activeConns"`
	Refused    int64  `json:"refused"`
	DialErrors int64  `json:"dialErrors"`
}

// Gateway is one session's SOCKS5 server and upstream.
type Gateway struct {
	id       string
	ln       net.Listener
	upstream transport.StreamDialer
	peers    *PeerFilter
	onStatus func(id string, s Status)

	status     atomic.Value // Status
	bytesUp    atomic.Int64
	bytesDown  atomic.Int64
	conns      atomic.Int64
	active     atomic.Int64
	refused    atomic.Int64
	dialErrors atomic.Int64

	mu     sync.Mutex
	open   map[net.Conn]struct{}
	closed bool
	wg     sync.WaitGroup
}

// NewGateway listens on 127.0.0.1 (a random port) and serves SOCKS5 for one session. peers decides
// which local processes may connect; until it allows a process tree, every connection is refused.
func NewGateway(id string, upstream transport.StreamDialer, peers *PeerFilter, onStatus func(string, Status)) (*Gateway, error) {
	if upstream == nil {
		return nil, errors.New("no upstream")
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	g := &Gateway{id: id, ln: ln, upstream: upstream, peers: peers, onStatus: onStatus, open: map[net.Conn]struct{}{}}
	g.status.Store(StatusStarting)
	g.wg.Add(1)
	go g.serve()
	return g, nil
}

// Port is the gateway's listening port on 127.0.0.1.
func (g *Gateway) Port() int { return g.ln.Addr().(*net.TCPAddr).Port }

// Upstream is the session's Shadowsocks dialer (used for the exit IP check).
func (g *Gateway) Upstream() transport.StreamDialer { return g.upstream }

// Status is the session's current state.
func (g *Gateway) Status() Status { return g.status.Load().(Status) }

func (g *Gateway) setStatus(s Status) {
	if old := g.status.Swap(s); old != s && g.onStatus != nil {
		g.onStatus(g.id, s)
	}
}

// Stats returns the session's counters.
func (g *Gateway) Stats() Stats {
	return Stats{
		Session:    g.id,
		Status:     g.Status(),
		Port:       g.Port(),
		BytesUp:    g.bytesUp.Load(),
		BytesDown:  g.bytesDown.Load(),
		Conns:      g.conns.Load(),
		ActiveConn: g.active.Load(),
		Refused:    g.refused.Load(),
		DialErrors: g.dialErrors.Load(),
	}
}

// ReportUpstream lets an out-of-band check (the exit IP measurement) update the status.
func (g *Gateway) ReportUpstream(ok bool) {
	if g.Status() == StatusStopped {
		return
	}
	if ok {
		g.setStatus(StatusConnected)
	} else {
		g.setStatus(StatusUpstreamDown)
	}
}

// Close stops the listener and drops every open connection, so the browser loses its route
// immediately (and fails closed) instead of keeping old connections.
func (g *Gateway) Close() {
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return
	}
	g.closed = true
	_ = g.ln.Close()
	for c := range g.open {
		_ = c.Close()
	}
	g.mu.Unlock()
	g.setStatus(StatusStopped)
	g.wg.Wait()
}

func (g *Gateway) track(c net.Conn) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed {
		return false
	}
	g.open[c] = struct{}{}
	return true
}

func (g *Gateway) untrack(c net.Conn) {
	g.mu.Lock()
	delete(g.open, c)
	g.mu.Unlock()
}

func (g *Gateway) serve() {
	defer g.wg.Done()
	for {
		c, err := g.ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			slog.Warn("gateway accept failed", "session", g.id, "err", err)
			time.Sleep(50 * time.Millisecond)
			continue
		}
		g.wg.Add(1)
		go func() {
			defer g.wg.Done()
			g.handle(c)
		}()
	}
}

func addrPort(a net.Addr) netip.AddrPort {
	if t, ok := a.(*net.TCPAddr); ok {
		return t.AddrPort()
	}
	return netip.AddrPort{}
}

func (g *Gateway) handle(c net.Conn) {
	defer c.Close()
	if !g.track(c) {
		return
	}
	defer g.untrack(c)

	// Only the managed browser's processes may use this route. Refused connections are counted,
	// never logged with details.
	if g.peers == nil || !g.peers.Allowed(addrPort(c.RemoteAddr()), addrPort(c.LocalAddr())) {
		g.refused.Add(1)
		return
	}

	_ = c.SetDeadline(time.Now().Add(handshakeTimeout))
	target, err := readSocksRequest(c)
	if err != nil {
		var se *socksError
		if errors.As(err, &se) {
			g.refused.Add(1)
			_ = writeSocksReply(c, se.reply)
		}
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), dialTimeout)
	up, err := g.upstream.DialStream(ctx, target)
	cancel()
	if err != nil {
		g.dialErrors.Add(1)
		g.setStatus(StatusUpstreamDown)
		_ = writeSocksReply(c, dialErrorReply(err))
		return
	}
	defer up.Close()
	if !g.track(up) {
		return
	}
	defer g.untrack(up)
	g.setStatus(StatusConnected)
	if err := writeSocksReply(c, replySucceeded); err != nil {
		return
	}
	_ = c.SetDeadline(time.Time{})

	g.conns.Add(1)
	g.active.Add(1)
	defer g.active.Add(-1)
	relay(c, up, &g.bytesUp, &g.bytesDown)
}

func dialErrorReply(err error) byte {
	var ne net.Error
	switch {
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &ne) && ne.Timeout():
		return replyHostUnreachable
	case isConnRefused(err):
		return replyConnectionRefused
	default:
		return replyGeneralFailure
	}
}

// relay copies both directions until both are done, counting bytes. A half close in one
// direction is passed on, so protocols that rely on it keep working.
func relay(client net.Conn, up transport.StreamConn, upCount, downCount *atomic.Int64) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(countingWriter{up, upCount}, client)
		_ = up.CloseWrite()
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(countingWriter{client, downCount}, up)
		if tc, ok := client.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		} else {
			_ = client.Close()
		}
	}()
	wg.Wait()
}

// countingWriter counts bytes as they are written, so counters stay current on long-lived
// connections.
type countingWriter struct {
	w io.Writer
	n *atomic.Int64
}

func (c countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n.Add(int64(n))
	return n, err
}

func isConnRefused(err error) bool {
	if errors.Is(err, syscall.ECONNREFUSED) {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "refused")
}
