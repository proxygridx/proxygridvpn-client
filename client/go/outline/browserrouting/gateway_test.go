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
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"golang.getoutline.org/sdk/transport"
	"golang.getoutline.org/sdk/transport/shadowsocks"
)

const testCipher = "chacha20-ietf-poly1305"

// ssServer is a minimal Shadowsocks TCP server for tests. Names in hosts resolve to local
// addresses, so the gateway sees a domain name (as a browser using remote DNS sends it) and the
// name only exists at the server.
type ssServer struct {
	ln       net.Listener
	key      *shadowsocks.EncryptionKey
	secret   string
	hosts    map[string]string
	sourceIP net.IP
	conns    atomic.Int64
}

func newSSServer(t *testing.T, hosts map[string]string, sourceIP net.IP) *ssServer {
	t.Helper()
	secret := "test-secret-" + strconv.Itoa(int(time.Now().UnixNano()%100000))
	key, err := shadowsocks.NewEncryptionKey(testCipher, secret)
	require.NoError(t, err)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	require.NoError(t, err)
	s := &ssServer{ln: ln, key: key, secret: secret, hosts: hosts, sourceIP: sourceIP}
	go s.serve()
	t.Cleanup(func() { s.ln.Close() })
	return s
}

func (s *ssServer) accessKey() string {
	user := base64.RawURLEncoding.EncodeToString([]byte(testCipher + ":" + s.secret))
	return "ss://" + user + "@" + s.ln.Addr().String()
}

func (s *ssServer) serve() {
	for {
		c, err := s.ln.Accept()
		if err != nil {
			return
		}
		go s.handle(c)
	}
}

func (s *ssServer) handle(c net.Conn) {
	defer c.Close()
	r := shadowsocks.NewReader(c, s.key)
	dst, err := readTestAddr(r)
	if err != nil {
		return
	}
	host, port, _ := net.SplitHostPort(dst)
	if mapped, ok := s.hosts[host]; ok {
		dst = net.JoinHostPort(mapped, port)
	}
	d := net.Dialer{Timeout: 5 * time.Second}
	if s.sourceIP != nil {
		d.LocalAddr = &net.TCPAddr{IP: s.sourceIP}
	}
	tc, err := d.Dial("tcp", dst)
	if err != nil {
		return
	}
	defer tc.Close()
	s.conns.Add(1)
	go func() { _, _ = io.Copy(tc, r); _ = tc.(*net.TCPConn).CloseWrite() }()
	_, _ = io.Copy(shadowsocks.NewWriter(c, s.key), tc)
}

func readTestAddr(r io.Reader) (string, error) {
	var atyp [1]byte
	if _, err := io.ReadFull(r, atyp[:]); err != nil {
		return "", err
	}
	var host string
	switch atyp[0] {
	case 1:
		var b [4]byte
		if _, err := io.ReadFull(r, b[:]); err != nil {
			return "", err
		}
		host = netip.AddrFrom4(b).String()
	case 3:
		var n [1]byte
		if _, err := io.ReadFull(r, n[:]); err != nil {
			return "", err
		}
		b := make([]byte, n[0])
		if _, err := io.ReadFull(r, b); err != nil {
			return "", err
		}
		host = string(b)
	default:
		return "", fmt.Errorf("unsupported ATYP %d", atyp[0])
	}
	var p [2]byte
	if _, err := io.ReadFull(r, p[:]); err != nil {
		return "", err
	}
	return net.JoinHostPort(host, strconv.Itoa(int(binary.BigEndian.Uint16(p[:])))), nil
}

// echoServer echoes each line back with the client address appended.
func echoServer(t *testing.T) (port int, accepts *atomic.Int64) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { ln.Close() })
	accepts = &atomic.Int64{}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			accepts.Add(1)
			go func() {
				defer c.Close()
				sc := bufio.NewScanner(c)
				for sc.Scan() {
					_, _ = fmt.Fprintf(c, "%s from %s\n", sc.Text(), c.RemoteAddr().(*net.TCPAddr).IP)
				}
			}()
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, accepts
}

func directBase() transport.StreamDialer {
	return &transport.TCPDialer{Dialer: net.Dialer{Timeout: 5 * time.Second}}
}

func newTestGateway(t *testing.T, ss *ssServer) (*Gateway, *PeerFilter) {
	t.Helper()
	up, err := NewUpstreamDialer(context.Background(), ss.accessKey(), directBase(), "")
	require.NoError(t, err)
	peers := NewPeerFilter()
	g, err := NewGateway("s1", up, peers, nil)
	require.NoError(t, err)
	t.Cleanup(g.Close)
	return g, peers
}

// socksConnect performs a SOCKS5 CONNECT to host:port and returns the connection and reply code.
func socksConnect(t *testing.T, gwPort int, host string, port int) (net.Conn, byte, error) {
	t.Helper()
	c, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(gwPort)), 5*time.Second)
	require.NoError(t, err)
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := c.Write([]byte{5, 1, 0}); err != nil {
		return c, 0, err
	}
	var m [2]byte
	if _, err := io.ReadFull(c, m[:]); err != nil {
		return c, 0, err
	}
	req := []byte{5, 1, 0}
	if ip, err := netip.ParseAddr(host); err == nil && ip.Is4() {
		b := ip.As4()
		req = append(append(req, 1), b[:]...)
	} else {
		req = append(append(req, 3, byte(len(host))), host...)
	}
	req = binary.BigEndian.AppendUint16(req, uint16(port))
	if _, err := c.Write(req); err != nil {
		return c, 0, err
	}
	var rep [10]byte
	if _, err := io.ReadFull(c, rep[:]); err != nil {
		return c, 0, err
	}
	return c, rep[1], nil
}

func TestGatewayRoutesThroughUpstream(t *testing.T) {
	echoPort, _ := echoServer(t)
	ss := newSSServer(t, map[string]string{"echo.test": "127.0.0.1"}, nil)
	g, peers := newTestGateway(t, ss)
	require.NoError(t, peers.AllowTree(os.Getpid()))

	c, code, err := socksConnect(t, g.Port(), "echo.test", echoPort)
	require.NoError(t, err)
	defer c.Close()
	require.Equal(t, byte(replySucceeded), code)
	_, err = c.Write([]byte("hello\n"))
	require.NoError(t, err)
	line, err := bufio.NewReader(c).ReadString('\n')
	require.NoError(t, err)
	require.Equal(t, "hello from 127.0.0.1\n", line)

	require.Equal(t, int64(1), ss.conns.Load(), "the connection went through the Shadowsocks server")
	st := g.Stats()
	require.Equal(t, StatusConnected, st.Status)
	require.Equal(t, int64(6), st.BytesUp)
	require.Equal(t, int64(len(line)), st.BytesDown)
	require.Equal(t, int64(1), st.Conns)
}

func TestGatewayRefusesUntrustedProcesses(t *testing.T) {
	echoPort, accepts := echoServer(t)
	ss := newSSServer(t, map[string]string{"echo.test": "127.0.0.1"}, nil)
	g, peers := newTestGateway(t, ss)

	// Nothing allowed yet: the gateway closes the connection without speaking SOCKS.
	c, _, err := socksConnect(t, g.Port(), "echo.test", echoPort)
	require.Error(t, err)
	c.Close()

	// Trust another process (a child that is not an ancestor of this test): still refused.
	sleeper := sleepCommand(t)
	require.NoError(t, sleeper.Start())
	t.Cleanup(func() { _ = sleeper.Process.Kill(); _ = sleeper.Wait() })
	require.NoError(t, peers.AllowTree(sleeper.Process.Pid))
	c, _, err = socksConnect(t, g.Port(), "echo.test", echoPort)
	require.Error(t, err)
	c.Close()

	require.Equal(t, int64(2), g.Stats().Refused)
	require.Equal(t, int64(0), ss.conns.Load())
	require.Equal(t, int64(0), accepts.Load())
}

func sleepCommand(t *testing.T) *exec.Cmd {
	t.Helper()
	if os.PathSeparator == '\\' {
		return exec.Command("powershell", "-NoProfile", "-Command", "Start-Sleep -Seconds 60")
	}
	return exec.Command("sleep", "60")
}

func TestGatewayRefusesLocalAndPrivateTargets(t *testing.T) {
	ss := newSSServer(t, nil, nil)
	g, peers := newTestGateway(t, ss)
	require.NoError(t, peers.AllowTree(os.Getpid()))
	for _, host := range []string{"127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.1.1", "100.64.0.1", "localhost", "printer.local", "x.localhost"} {
		c, code, err := socksConnect(t, g.Port(), host, 80)
		require.NoError(t, err, host)
		require.Equal(t, byte(replyNotAllowed), code, host)
		c.Close()
	}
	// IPv6 literals (here a public address) are refused too.
	c, err := net.Dial("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(g.Port())))
	require.NoError(t, err)
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = c.Write([]byte{5, 1, 0})
	var m [2]byte
	_, err = io.ReadFull(c, m[:])
	require.NoError(t, err)
	v6 := netip.MustParseAddr("2001:4860:4860::8888").As16()
	_, _ = c.Write(append(append([]byte{5, 1, 0, 4}, v6[:]...), 0, 80))
	var rep [10]byte
	_, err = io.ReadFull(c, rep[:])
	require.NoError(t, err)
	require.Equal(t, byte(replyAddressNotSupported), rep[1])
	c.Close()
	require.Equal(t, int64(0), ss.conns.Load())
}

func TestGatewayOnlyConnect(t *testing.T) {
	ss := newSSServer(t, nil, nil)
	g, peers := newTestGateway(t, ss)
	require.NoError(t, peers.AllowTree(os.Getpid()))
	for _, cmd := range []byte{2, 3} { // BIND, UDP ASSOCIATE
		c, err := net.Dial("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(g.Port())))
		require.NoError(t, err)
		_ = c.SetDeadline(time.Now().Add(5 * time.Second))
		_, _ = c.Write([]byte{5, 1, 0})
		var m [2]byte
		_, err = io.ReadFull(c, m[:])
		require.NoError(t, err)
		_, _ = c.Write([]byte{5, cmd, 0, 1, 8, 8, 8, 8, 0, 53})
		var rep [10]byte
		_, err = io.ReadFull(c, rep[:])
		require.NoError(t, err)
		require.Equal(t, byte(replyCommandNotSupported), rep[1])
		c.Close()
	}
}

func TestGatewayFailsClosedWhenUpstreamIsDown(t *testing.T) {
	echoPort, accepts := echoServer(t)
	ss := newSSServer(t, map[string]string{"echo.test": "127.0.0.1"}, nil)
	g, peers := newTestGateway(t, ss)
	require.NoError(t, peers.AllowTree(os.Getpid()))
	ss.ln.Close()

	c, code, err := socksConnect(t, g.Port(), "echo.test", echoPort)
	require.NoError(t, err)
	c.Close()
	require.NotEqual(t, byte(replySucceeded), code)
	require.Equal(t, StatusUpstreamDown, g.Status())
	require.Equal(t, int64(0), accepts.Load(), "nothing was dialled directly")
}

func TestGatewayListensOnLoopbackOnly(t *testing.T) {
	ss := newSSServer(t, nil, nil)
	g, _ := newTestGateway(t, ss)
	require.True(t, g.ln.Addr().(*net.TCPAddr).IP.IsLoopback())
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		ipn, ok := a.(*net.IPNet)
		if !ok || ipn.IP.IsLoopback() || ipn.IP.To4() == nil {
			continue
		}
		c, err := net.DialTimeout("tcp", net.JoinHostPort(ipn.IP.String(), strconv.Itoa(g.Port())), 2*time.Second)
		if err == nil {
			c.Close()
			t.Fatalf("gateway reachable on %s", ipn.IP)
		}
	}
}

func TestSessionsAreIndependent(t *testing.T) {
	echoPort, _ := echoServer(t)
	ssA := newSSServer(t, map[string]string{"echo.test": "127.0.0.1"}, nil)
	ssB := newSSServer(t, map[string]string{"echo.test": "127.0.0.1"}, nil)
	gA, pA := newTestGateway(t, ssA)
	gB, pB := newTestGateway(t, ssB)
	require.NoError(t, pA.AllowTree(os.Getpid()))
	require.NoError(t, pB.AllowTree(os.Getpid()))

	// Session B keeps a connection open while A's upstream dies and A is stopped.
	cB, code, err := socksConnect(t, gB.Port(), "echo.test", echoPort)
	require.NoError(t, err)
	require.Equal(t, byte(replySucceeded), code)
	defer cB.Close()
	ssA.ln.Close()
	cA, code, _ := socksConnect(t, gA.Port(), "echo.test", echoPort)
	cA.Close()
	require.NotEqual(t, byte(replySucceeded), code)
	gA.Close()

	r := bufio.NewReader(cB)
	_, err = cB.Write([]byte("still\n"))
	require.NoError(t, err)
	line, err := r.ReadString('\n')
	require.NoError(t, err)
	require.True(t, strings.HasPrefix(line, "still from"))
	require.Equal(t, StatusConnected, gB.Status())
}

func TestStopDropsOpenConnections(t *testing.T) {
	echoPort, _ := echoServer(t)
	ss := newSSServer(t, map[string]string{"echo.test": "127.0.0.1"}, nil)
	g, peers := newTestGateway(t, ss)
	require.NoError(t, peers.AllowTree(os.Getpid()))
	c, code, err := socksConnect(t, g.Port(), "echo.test", echoPort)
	require.NoError(t, err)
	require.Equal(t, byte(replySucceeded), code)
	g.Close()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, err = c.Read(make([]byte, 1))
	require.Error(t, err)
	require.Equal(t, StatusStopped, g.Status())
}

func TestMeasureExitIPUsesTheSessionUpstream(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	require.NoError(t, err)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, _ := net.SplitHostPort(r.RemoteAddr)
		_, _ = io.WriteString(w, host)
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { srv.Close() })

	source := net.ParseIP("127.0.0.2")
	if l, err := net.Listen("tcp4", "127.0.0.2:0"); err != nil {
		source = nil // macOS has only 127.0.0.1 unless aliased
	} else {
		l.Close()
	}
	ss := newSSServer(t, map[string]string{"ip.test": "127.0.0.1"}, source)
	up, err := NewUpstreamDialer(context.Background(), ss.accessKey(), directBase(), "")
	require.NoError(t, err)
	ip, err := MeasureExitIP(context.Background(), up, fmt.Sprintf("http://ip.test:%d/", ln.Addr().(*net.TCPAddr).Port))
	require.NoError(t, err)
	want := "127.0.0.1"
	if source != nil {
		want = source.String()
	}
	require.Equal(t, want, ip.String())
}

func TestUpstreamDialerAcceptsAppKeyFormatsOnly(t *testing.T) {
	ss := newSSServer(t, nil, nil)
	base := directBase()
	ctx := context.Background()
	_, err := NewUpstreamDialer(ctx, ss.accessKey(), base, "")
	require.NoError(t, err)
	host, port, _ := net.SplitHostPort(ss.ln.Addr().String())
	legacy := fmt.Sprintf(`{"server":%q,"server_port":%s,"password":%q,"method":%q}`, host, port, ss.secret, testCipher)
	_, err = NewUpstreamDialer(ctx, legacy, base, "")
	require.NoError(t, err)
	_, err = NewUpstreamDialer(ctx, "transport: "+strconv.Quote(ss.accessKey()), base, "")
	require.NoError(t, err)

	_, err = NewUpstreamDialer(ctx, "", base, "")
	require.Error(t, err)
	_, err = NewUpstreamDialer(ctx, `{"error": {"message": "Key disabled"}}`, base, "")
	require.ErrorContains(t, err, "Key disabled")
	// A config with no tunnel would dial directly: refused.
	_, err = NewUpstreamDialer(ctx, `{"transport": {"$type": "tcpudp", "tcp": null, "udp": null}}`, base, "")
	require.Error(t, err)
}

func TestManagerProtocol(t *testing.T) {
	echoPort, _ := echoServer(t)
	ss := newSSServer(t, map[string]string{"echo.test": "127.0.0.1"}, nil)
	m := NewManager("test")
	m.BaseDialer = func() (transport.StreamDialer, string, error) { return directBase(), "lo", nil }

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan struct{})
	go func() { _ = m.Serve(inR, outW); outW.Close(); close(done) }()
	dec := json.NewDecoder(outR)
	call := func(req Request) Response {
		b, _ := json.Marshal(req)
		_, err := inW.Write(append(b, '\n'))
		require.NoError(t, err)
		for {
			var raw map[string]any
			require.NoError(t, dec.Decode(&raw))
			if _, ok := raw["event"]; ok {
				continue
			}
			b, _ := json.Marshal(raw)
			var r Response
			require.NoError(t, json.Unmarshal(b, &r))
			return r
		}
	}

	r := call(Request{ID: 1, Op: "start", Session: "a", AccessKey: ss.accessKey()})
	require.True(t, r.OK, r.Error)
	port := int(r.Result.(map[string]any)["port"].(float64))
	require.False(t, call(Request{ID: 2, Op: "start", Session: "a", AccessKey: ss.accessKey()}).OK)
	require.False(t, call(Request{ID: 3, Op: "start", Session: "../x", AccessKey: ss.accessKey()}).OK)
	require.True(t, call(Request{ID: 4, Op: "allow", Session: "a", PID: os.Getpid()}).OK)

	c, code, err := socksConnect(t, port, "echo.test", echoPort)
	require.NoError(t, err)
	require.Equal(t, byte(replySucceeded), code)
	_, _ = c.Write([]byte("x\n"))
	_, err = bufio.NewReader(c).ReadString('\n')
	require.NoError(t, err)
	c.Close()

	r = call(Request{ID: 5, Op: "stats"})
	require.True(t, r.OK)
	stats := r.Result.([]any)
	require.Len(t, stats, 1)
	require.Equal(t, "connected", stats[0].(map[string]any)["status"])

	require.True(t, call(Request{ID: 6, Op: "stop", Session: "a"}).OK)
	require.False(t, call(Request{ID: 7, Op: "stop", Session: "a"}).OK)

	// Closing the control pipe stops everything.
	require.True(t, call(Request{ID: 8, Op: "start", Session: "b", AccessKey: ss.accessKey()}).OK)
	inW.Close()
	go func() { _, _ = io.Copy(io.Discard, outR) }() // the "stopped" events still get written
	<-done
	m.mu.Lock()
	require.Empty(t, m.sessions)
	m.mu.Unlock()
}

func TestUpstreamIsLockedToTheAssignedExit(t *testing.T) {
	echoPort, accepts := echoServer(t)
	ss := newSSServer(t, map[string]string{"echo.test": "127.0.0.1"}, nil)
	ctx := context.Background()

	// The key points at 127.0.0.1, the assigned exit is elsewhere: rejected up front.
	_, err := NewUpstreamDialer(ctx, ss.accessKey(), directBase(), "198.51.100.7")
	require.ErrorIs(t, err, ErrEndpointChanged)

	// Matching exit: works.
	up, err := NewUpstreamDialer(ctx, ss.accessKey(), directBase(), "127.0.0.1")
	require.NoError(t, err)
	peers := NewPeerFilter()
	require.NoError(t, peers.AllowTree(os.Getpid()))
	g, err := NewGateway("locked", up, peers, nil)
	require.NoError(t, err)
	defer g.Close()
	c, code, err := socksConnect(t, g.Port(), "echo.test", echoPort)
	require.NoError(t, err)
	require.Equal(t, byte(replySucceeded), code)
	c.Close()

	// The locked dialer refuses any other address, even one a config resolves to later.
	ld := &lockedDialer{base: directBase(), want: netip.MustParseAddr("127.0.0.1")}
	_, err = ld.DialStream(ctx, "127.0.0.2:"+strconv.Itoa(echoPort))
	require.ErrorIs(t, err, ErrEndpointChanged)
	_, err = ld.DialStream(ctx, "localhost:"+strconv.Itoa(echoPort))
	require.NoError(t, err)
	// The echo server counts accepts on its own goroutine.
	require.Eventually(t, func() bool { return accepts.Load() >= 1 }, 5*time.Second, 10*time.Millisecond)
}

func TestUpstreamIsPinnedToItsFirstServer(t *testing.T) {
	ctx := context.Background()
	pd := &pinnedDialer{base: directBase()}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	require.NoError(t, err)
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	port := strconv.Itoa(ln.Addr().(*net.TCPAddr).Port)
	c, err := pd.DialStream(ctx, "127.0.0.1:"+port)
	require.NoError(t, err)
	c.Close()
	c, err = pd.DialStream(ctx, "localhost:"+port) // resolves to the same address
	require.NoError(t, err)
	c.Close()
	_, err = pd.DialStream(ctx, "127.0.0.2:"+port)
	require.ErrorIs(t, err, ErrEndpointChanged)
}
