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

//go:build darwin && cgo

package browserrouting

/*
#include <stdlib.h>
#include <libproc.h>
#include <sys/proc_info.h>
#include <arpa/inet.h>

// pid_owns_tcp reports whether pid has an open TCP socket with the given local and foreign
// ports (host byte order) on IPv4 loopback.
static int pid_owns_tcp(int pid, int lport, int fport) {
	int size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
	if (size <= 0) return 0;
	struct proc_fdinfo *fds = (struct proc_fdinfo *)malloc(size);
	if (!fds) return 0;
	size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds, size);
	int found = 0;
	int n = size / (int)sizeof(struct proc_fdinfo);
	for (int i = 0; i < n && !found; i++) {
		if (fds[i].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
		struct socket_fdinfo si;
		int r = proc_pidfdinfo(pid, fds[i].proc_fd, PROC_PIDFDSOCKETINFO, &si, sizeof(si));
		if (r != (int)sizeof(si)) continue;
		if (si.psi.soi_kind != SOCKINFO_TCP) continue;
		struct in_sockinfo *in = &si.psi.soi_proto.pri_tcp.tcpsi_ini;
		if (ntohs((uint16_t)in->insi_lport) == lport && ntohs((uint16_t)in->insi_fport) == fport) {
			found = 1;
		}
	}
	free(fds);
	return found;
}
*/
import "C"

import (
	"net/netip"

	"golang.org/x/sys/unix"
)

// socketInTrees looks for the client socket among the open files of the trusted trees only.
// macOS has no system-wide socket-to-PID table without root, but a process may inspect the file
// descriptors of its own user's processes.
func socketInTrees(peer, server netip.AddrPort, roots []Root) (bool, error) {
	t, err := loadProcTable()
	if err != nil {
		return false, err
	}
	for _, pid := range treePIDs(t, roots) {
		if C.pid_owns_tcp(C.int(pid), C.int(peer.Port()), C.int(server.Port())) != 0 {
			return true, nil
		}
	}
	return false, nil
}

func loadProcTable() (procTable, error) {
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, err
	}
	ppid := make(map[int]int, len(procs))
	starts := make(map[int]uint64, len(procs))
	for i := range procs {
		p := &procs[i]
		pid := int(p.Proc.P_pid)
		ppid[pid] = int(p.Eproc.Ppid)
		st := p.Proc.P_starttime
		starts[pid] = uint64(st.Sec)*1_000_000 + uint64(st.Usec)
	}
	return newListTable(ppid, func(pid int) (uint64, bool) {
		s, ok := starts[pid]
		return s, ok
	}), nil
}
