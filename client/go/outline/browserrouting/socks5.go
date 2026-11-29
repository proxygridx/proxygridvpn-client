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
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strconv"
	"strings"
)

// SOCKS5 (RFC 1928) constants used by the gateway. Only CONNECT with "no authentication" is
// supported: no BIND, no UDP ASSOCIATE.
const (
	socksVersion       = 0x05
	methodNoAuth       = 0x00
	methodNoAcceptable = 0xff
	cmdConnect         = 0x01
	atypIPv4           = 0x01
	atypDomain         = 0x03
	atypIPv6           = 0x04

	replySucceeded           = 0x00
	replyGeneralFailure      = 0x01
	replyNotAllowed          = 0x02
	replyHostUnreachable     = 0x04
	replyConnectionRefused   = 0x05
	replyCommandNotSupported = 0x07
	replyAddressNotSupported = 0x08
)

// socksError is a request the gateway refuses, with the SOCKS5 reply code to send.
type socksError struct {
	reply byte
	msg   string
}

func (e *socksError) Error() string { return e.msg }

// readSocksRequest performs the SOCKS5 greeting and reads the CONNECT request. It returns the
// target as host:port. Errors that need a reply are *socksError; others mean the client went
// away or spoke something other than SOCKS5.
func readSocksRequest(rw io.ReadWriter) (string, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(rw, hdr[:]); err != nil {
		return "", err
	}
	if hdr[0] != socksVersion {
		return "", fmt.Errorf("not SOCKS5 (version %d)", hdr[0])
	}
	methods := make([]byte, int(hdr[1]))
	if _, err := io.ReadFull(rw, methods); err != nil {
		return "", err
	}
	noAuth := false
	for _, m := range methods {
		if m == methodNoAuth {
			noAuth = true
		}
	}
	if !noAuth {
		_, _ = rw.Write([]byte{socksVersion, methodNoAcceptable})
		return "", errors.New("client offered no supported authentication method")
	}
	if _, err := rw.Write([]byte{socksVersion, methodNoAuth}); err != nil {
		return "", err
	}

	var req [4]byte
	if _, err := io.ReadFull(rw, req[:]); err != nil {
		return "", err
	}
	if req[0] != socksVersion {
		return "", fmt.Errorf("bad request version %d", req[0])
	}
	var host string
	switch req[3] {
	case atypIPv4:
		var b [4]byte
		if _, err := io.ReadFull(rw, b[:]); err != nil {
			return "", err
		}
		host = netip.AddrFrom4(b).String()
	case atypIPv6:
		var b [16]byte
		if _, err := io.ReadFull(rw, b[:]); err != nil {
			return "", err
		}
		host = netip.AddrFrom16(b).String()
	case atypDomain:
		var n [1]byte
		if _, err := io.ReadFull(rw, n[:]); err != nil {
			return "", err
		}
		b := make([]byte, int(n[0]))
		if _, err := io.ReadFull(rw, b); err != nil {
			return "", err
		}
		host = string(b)
	default:
		return "", &socksError{replyAddressNotSupported, "unsupported address type"}
	}
	var p [2]byte
	if _, err := io.ReadFull(rw, p[:]); err != nil {
		return "", err
	}
	port := int(p[0])<<8 | int(p[1])
	if req[1] != cmdConnect {
		return "", &socksError{replyCommandNotSupported, "only CONNECT is supported"}
	}
	if err := checkTarget(host, port); err != nil {
		return "", err
	}
	return net.JoinHostPort(host, strconv.Itoa(port)), nil
}

// checkTarget refuses targets that must never go through a browser route: the local machine,
// private, link-local or otherwise non-routable addresses (the user's LAN, and the VPN server's
// own network), and IPv6 literals. Domain names are passed on for remote resolution, except
// local-only names.
func checkTarget(host string, port int) error {
	if port == 0 {
		return &socksError{replyNotAllowed, "port 0 is not allowed"}
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		addr = addr.Unmap()
		// IPv6 is not carried in managed sessions until it is proven to go through the tunnel
		// end to end; refusing literals keeps a browser from trying it.
		if addr.Is6() {
			return &socksError{replyAddressNotSupported, "IPv6 is not routed"}
		}
		if !addr.IsGlobalUnicast() || addr.IsPrivate() || isSharedOrReserved(addr) {
			return &socksError{replyNotAllowed, "local and private addresses are not routed"}
		}
		return nil
	}
	name := strings.TrimSuffix(strings.ToLower(host), ".")
	if name == "" || len(name) > 253 {
		return &socksError{replyHostUnreachable, "invalid host name"}
	}
	if name == "localhost" || strings.HasSuffix(name, ".localhost") || strings.HasSuffix(name, ".local") {
		return &socksError{replyNotAllowed, "local names are not routed"}
	}
	return nil
}

var reservedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),  // carrier-grade NAT
	netip.MustParsePrefix("192.0.0.0/24"),   // IETF protocol assignments
	netip.MustParsePrefix("198.18.0.0/15"),  // benchmarking
	netip.MustParsePrefix("240.0.0.0/4"),    // reserved
	netip.MustParsePrefix("64:ff9b:1::/48"), // local-use NAT64
}

func isSharedOrReserved(a netip.Addr) bool {
	for _, p := range reservedPrefixes {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// writeSocksReply sends a reply with the bound address 0.0.0.0:0.
func writeSocksReply(w io.Writer, code byte) error {
	_, err := w.Write([]byte{socksVersion, code, 0x00, atypIPv4, 0, 0, 0, 0, 0, 0})
	return err
}
