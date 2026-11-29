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
	"syscall"
	"time"

	"golang.getoutline.org/sdk/transport"
	"golang.org/x/sys/windows"
)

const ipUnicastIf = 31 // IP_UNICAST_IF: interface index in network byte order

// PhysicalDialer returns a TCP dialer whose sockets are bound to the interface of the IPv4
// default route (0.0.0.0/0). The system VPN adds narrower routes (0/1 and 128/1) through its
// adapter and leaves the default route on the physical interface, so this keeps gateway
// upstream connections out of the system VPN.
func PhysicalDialer() (transport.StreamDialer, string, error) {
	idx, err := defaultRouteInterface()
	if err != nil {
		return nil, "", err
	}
	be := int(idx>>24 | (idx>>8)&0xff00 | (idx<<8)&0xff0000 | idx<<24)
	d := &transport.TCPDialer{Dialer: net.Dialer{
		Timeout: 10 * time.Second,
		Control: func(network, address string, c syscall.RawConn) error {
			if isLoopbackAddress(address) {
				return nil // a local test server: the loopback interface, not the physical one
			}
			var serr error
			err := c.Control(func(fd uintptr) {
				serr = windows.SetsockoptInt(windows.Handle(fd), windows.IPPROTO_IP, ipUnicastIf, be)
			})
			return errors.Join(err, serr)
		},
	}}
	iface, _ := net.InterfaceByIndex(int(idx))
	name := ""
	if iface != nil {
		name = iface.Name
	}
	return d, name, nil
}

func defaultRouteInterface() (uint32, error) {
	var table *windows.MibIpForwardTable2
	if err := windows.GetIpForwardTable2(windows.AF_INET, &table); err != nil {
		return 0, err
	}
	defer windows.FreeMibTable(unsafePointer(table))
	best, bestMetric := uint32(0), ^uint32(0)
	for _, r := range table.Rows() {
		if r.DestinationPrefix.PrefixLength != 0 || r.DestinationPrefix.Prefix.Family != windows.AF_INET {
			continue
		}
		if r.Metric < bestMetric {
			best, bestMetric = r.InterfaceIndex, r.Metric
		}
	}
	if best == 0 {
		return 0, errors.New("no IPv4 default route")
	}
	return best, nil
}
