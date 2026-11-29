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
	"net"
	"strings"
	"syscall"
	"time"

	"golang.getoutline.org/sdk/transport"
	"golang.org/x/net/route"
	"golang.org/x/sys/unix"
)

// PhysicalDialer returns a TCP dialer bound (IP_BOUND_IF) to the interface of the IPv4 default
// route, skipping VPN tunnel interfaces (utun, ipsec, ppp), so gateway upstream connections never
// loop through a system VPN.
func PhysicalDialer() (transport.StreamDialer, string, error) {
	iface, err := defaultRouteInterface()
	if err != nil {
		return nil, "", err
	}
	idx := iface.Index
	d := &transport.TCPDialer{Dialer: net.Dialer{
		Timeout: 10 * time.Second,
		Control: func(network, address string, c syscall.RawConn) error {
			if isLoopbackAddress(address) {
				return nil // a local test server: the loopback interface, not the physical one
			}
			var serr error
			err := c.Control(func(fd uintptr) {
				serr = unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_BOUND_IF, idx)
			})
			return errors.Join(err, serr)
		},
	}}
	return d, iface.Name, nil
}

func isTunnelInterface(name string) bool {
	for _, p := range []string{"utun", "ipsec", "ppp", "tun", "tap", "gif", "stf"} {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

func defaultRouteInterface() (*net.Interface, error) {
	rib, err := route.FetchRIB(unix.AF_INET, route.RIBTypeRoute, 0)
	if err != nil {
		return nil, err
	}
	msgs, err := route.ParseRIB(route.RIBTypeRoute, rib)
	if err != nil {
		return nil, err
	}
	for _, m := range msgs {
		rm, ok := m.(*route.RouteMessage)
		if !ok || len(rm.Addrs) <= unix.RTAX_NETMASK || rm.Flags&unix.RTF_GATEWAY == 0 {
			continue
		}
		dst, ok := rm.Addrs[unix.RTAX_DST].(*route.Inet4Addr)
		if !ok || dst.IP != [4]byte{} {
			continue
		}
		if mask, ok := rm.Addrs[unix.RTAX_NETMASK].(*route.Inet4Addr); ok && mask.IP != [4]byte{} {
			continue
		}
		iface, err := net.InterfaceByIndex(rm.Index)
		if err != nil || isTunnelInterface(iface.Name) {
			continue
		}
		return iface, nil
	}
	return nil, errors.New("no IPv4 default route on a physical interface")
}
