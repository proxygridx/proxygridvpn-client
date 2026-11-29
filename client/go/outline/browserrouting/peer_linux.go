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
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// socketInTrees finds the inode of the client socket in /proc/net/tcp and looks for it among the
// open files of the trusted trees. Best effort: processes that make themselves non-dumpable (for
// example sandboxed Chromium helpers) hide their files, and their connections are refused.
func socketInTrees(peer, server netip.AddrPort, roots []Root) (bool, error) {
	inode, err := tcpInode(peer, server)
	if err != nil {
		return false, err
	}
	t, err := loadProcTable()
	if err != nil {
		return false, err
	}
	target := fmt.Sprintf("socket:[%d]", inode)
	for _, pid := range treePIDs(t, roots) {
		dir := filepath.Join("/proc", strconv.Itoa(pid), "fd")
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if l, err := os.Readlink(filepath.Join(dir, e.Name())); err == nil && l == target {
				return true, nil
			}
		}
	}
	return false, nil
}

func tcpInode(local, remote netip.AddrPort) (uint64, error) {
	hexAddr := func(a netip.AddrPort) string {
		b := a.Addr().Unmap().As4()
		return fmt.Sprintf("%02X%02X%02X%02X:%04X", b[3], b[2], b[1], b[0], a.Port())
	}
	want := hexAddr(local) + " " + hexAddr(remote)
	f, err := os.Open("/proc/net/tcp")
	if err != nil {
		return 0, err
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	for s.Scan() {
		fields := strings.Fields(s.Text())
		if len(fields) < 10 || fields[1]+" "+fields[2] != want {
			continue
		}
		return strconv.ParseUint(fields[9], 10, 64)
	}
	return 0, errors.New("socket not found")
}

func loadProcTable() (procTable, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	ppid := map[int]int{}
	starts := map[int]uint64{}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		b, err := os.ReadFile(filepath.Join("/proc", e.Name(), "stat"))
		if err != nil {
			continue
		}
		// The command name may contain spaces and parentheses: parse after the last ')'.
		s := string(b)
		i := strings.LastIndexByte(s, ')')
		if i < 0 {
			continue
		}
		f := strings.Fields(s[i+1:])
		// f[0] is the state, f[1] the parent PID, f[19] the start time (field 22 of stat).
		if len(f) < 20 {
			continue
		}
		pp, _ := strconv.Atoi(f[1])
		st, _ := strconv.ParseUint(f[19], 10, 64)
		ppid[pid] = pp
		starts[pid] = st
	}
	return newListTable(ppid, func(pid int) (uint64, bool) {
		s, ok := starts[pid]
		return s, ok
	}), nil
}
