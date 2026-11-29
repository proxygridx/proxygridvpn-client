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
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"syscall"
	"time"
	"unsafe"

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

// defaultRouteInterface returns the interface of the lowest-metric IPv4 default route. It uses
// the legacy GetIpForwardTable: its rows are fourteen DWORDs, so the layout is the same on every
// architecture. (MIB_IPFORWARD_ROW2 has 64-bit fields whose alignment differs between Go and C
// on 386, which made the ia32 build misread the table and find no default route.)
func defaultRouteInterface() (uint32, error) {
	size := uint32(0)
	buf := []byte(nil)
	for attempt := 0; attempt < 4; attempt++ {
		var p *byte
		if len(buf) > 0 {
			p = &buf[0]
		}
		r, _, _ := procGetIpForwardTable.Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&size)), 0)
		if r == uintptr(windows.ERROR_INSUFFICIENT_BUFFER) {
			buf = make([]byte, size)
			continue
		}
		if r != 0 {
			return 0, fmt.Errorf("GetIpForwardTable: %w", syscall.Errno(r))
		}
		return bestDefaultRoute(buf)
	}
	return 0, errors.New("GetIpForwardTable: the route table kept growing")
}

var procGetIpForwardTable = windows.NewLazySystemDLL("iphlpapi.dll").NewProc("GetIpForwardTable")

// bestDefaultRoute parses a MIB_IPFORWARDTABLE (DWORD count, then MIB_IPFORWARDROW rows of 14
// DWORDs: dest, mask, policy, nextHop, ifIndex, type, proto, age, nextHopAS, metric1..5).
func bestDefaultRoute(buf []byte) (uint32, error) {
	const rowSize = 14 * 4
	if len(buf) < 4 {
		return 0, errors.New("no IPv4 default route")
	}
	n := int(binary.LittleEndian.Uint32(buf))
	best, bestMetric := uint32(0), ^uint32(0)
	for i := 0; i < n && 4+(i+1)*rowSize <= len(buf); i++ {
		row := buf[4+i*rowSize:]
		dword := func(k int) uint32 { return binary.LittleEndian.Uint32(row[k*4:]) }
		if dword(0) != 0 || dword(1) != 0 { // 0.0.0.0/0 only
			continue
		}
		if m := dword(9); m < bestMetric {
			best, bestMetric = dword(4), m
		}
	}
	if best == 0 {
		return 0, errors.New("no IPv4 default route")
	}
	return best, nil
}
