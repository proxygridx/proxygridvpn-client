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
	"net/netip"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	iphlpapi                = windows.NewLazySystemDLL("iphlpapi.dll")
	procGetExtendedTcpTable = iphlpapi.NewProc("GetExtendedTcpTable")
)

const (
	tcpTableOwnerPIDAll = 5
	afInet              = 2
)

// mibTCPRowOwnerPID is MIB_TCPROW_OWNER_PID.
type mibTCPRowOwnerPID struct {
	State      uint32
	LocalAddr  uint32
	LocalPort  uint32
	RemoteAddr uint32
	RemotePort uint32
	OwningPID  uint32
}

// socketInTrees finds the owner of the client socket in the IPv4 TCP table, then checks that
// the owner descends from a trusted root.
func socketInTrees(peer, server netip.AddrPort, roots []Root) (bool, error) {
	pid, err := tcpOwner(peer, server)
	if err != nil {
		return false, err
	}
	t, err := loadProcTable()
	if err != nil {
		return false, err
	}
	return inTrees(t, pid, roots), nil
}

func tcpOwner(local, remote netip.AddrPort) (int, error) {
	if !local.Addr().Unmap().Is4() || !remote.Addr().Unmap().Is4() {
		return 0, errors.New("only IPv4 loopback is supported")
	}
	var size uint32
	buf := make([]byte, 64<<10)
	for range 4 {
		size = uint32(len(buf))
		r, _, _ := procGetExtendedTcpTable.Call(
			uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)), 0,
			afInet, tcpTableOwnerPIDAll, 0)
		if r == 0 {
			break
		}
		if windows.Errno(r) != windows.ERROR_INSUFFICIENT_BUFFER {
			return 0, windows.Errno(r)
		}
		buf = make([]byte, size+4096)
		size = 0
	}
	if size == 0 || len(buf) < 4 {
		return 0, errors.New("TCP table unavailable")
	}
	n := binary.LittleEndian.Uint32(buf[:4])
	rowSize := uint32(unsafe.Sizeof(mibTCPRowOwnerPID{}))
	if 4+n*rowSize > uint32(len(buf)) {
		return 0, errors.New("TCP table truncated")
	}
	la, ra := local.Addr().Unmap().As4(), remote.Addr().Unmap().As4()
	want := func(a [4]byte) uint32 { return binary.LittleEndian.Uint32(a[:]) }
	port := func(p uint16) uint32 { return uint32(p>>8 | p<<8) } // network byte order in the low word
	for i := uint32(0); i < n; i++ {
		row := (*mibTCPRowOwnerPID)(unsafe.Pointer(&buf[4+i*rowSize]))
		if row.LocalAddr == want(la) && row.LocalPort&0xffff == port(local.Port()) &&
			row.RemoteAddr == want(ra) && row.RemotePort&0xffff == port(remote.Port()) {
			return int(row.OwningPID), nil
		}
	}
	return 0, errors.New("socket owner not found")
}

func loadProcTable() (procTable, error) {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(snap)
	ppid := map[int]int{}
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		ppid[int(e.ProcessID)] = int(e.ParentProcessID)
	}
	return newListTable(ppid, processStart), nil
}

func processStart(pid int) (uint64, bool) {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return 0, false
	}
	defer windows.CloseHandle(h)
	var c, x, k, u windows.Filetime
	if err := windows.GetProcessTimes(h, &c, &x, &k, &u); err != nil {
		return 0, false
	}
	return uint64(c.HighDateTime)<<32 | uint64(c.LowDateTime), true
}
