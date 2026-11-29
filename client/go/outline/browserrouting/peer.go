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
	"net/netip"
	"sync"
)

// Root is a managed browser's root process. The start time guards against PID reuse: a new
// process that gets the same PID after the browser exits is not trusted.
type Root struct {
	PID   int
	Start uint64
}

// procTable is a view of the local processes, as the platform reports them.
type procTable interface {
	// parent returns the parent PID.
	parent(pid int) (int, bool)
	// start returns an opaque start time, comparable between calls.
	start(pid int) (uint64, bool)
	// children returns the direct children of pid.
	children(pid int) []int
}

// PeerFilter decides whether a local TCP connection to a gateway comes from the managed
// browser's process tree. Chrome does not support SOCKS5 authentication, so the owning process
// of the client socket is the only usable credential. Anything that cannot be verified is
// refused.
type PeerFilter struct {
	mu    sync.Mutex
	roots []Root
}

// NewPeerFilter returns a filter that refuses everything until a tree is allowed.
func NewPeerFilter() *PeerFilter { return &PeerFilter{} }

// AllowTree trusts the process tree rooted at pid (the browser process the app launched).
func (f *PeerFilter) AllowTree(pid int) error {
	if pid <= 0 {
		return errors.New("invalid process id")
	}
	t, err := loadProcTable()
	if err != nil {
		return err
	}
	start, ok := t.start(pid)
	if !ok {
		return errors.New("process not found")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, r := range f.roots {
		if r.PID == pid && r.Start == start {
			return nil
		}
	}
	f.roots = append(f.roots, Root{PID: pid, Start: start})
	return nil
}

// Roots returns the trusted roots.
func (f *PeerFilter) Roots() []Root {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Root(nil), f.roots...)
}

// Allowed reports whether the client socket peer (connected to server) is owned by a process in
// a trusted tree.
func (f *PeerFilter) Allowed(peer, server netip.AddrPort) bool {
	if !peer.Addr().Unmap().IsLoopback() || !server.Addr().Unmap().IsLoopback() {
		return false
	}
	roots := f.Roots()
	if len(roots) == 0 {
		return false
	}
	ok, err := socketInTrees(peer, server, roots)
	return err == nil && ok
}

// liveRoots returns the roots whose process still exists with the recorded start time.
func liveRoots(t procTable, roots []Root) []int {
	var out []int
	for _, r := range roots {
		if s, ok := t.start(r.PID); ok && s == r.Start {
			out = append(out, r.PID)
		}
	}
	return out
}

// inTrees reports whether pid is one of the live roots or descends from one.
func inTrees(t procTable, pid int, roots []Root) bool {
	live := liveRoots(t, roots)
	cur := pid
	for range 64 {
		for _, r := range live {
			if cur == r {
				return true
			}
		}
		p, ok := t.parent(cur)
		if !ok || p <= 0 || p == cur {
			return false
		}
		// A recorded parent that started after the child is a reused PID, not the real parent
		// (which has exited): stop there.
		if cs, ok := t.start(cur); ok {
			if ps, ok := t.start(p); !ok || ps > cs {
				return false
			}
		}
		cur = p
	}
	return false
}

// treePIDs returns the live roots and all their descendants.
func treePIDs(t procTable, roots []Root) []int {
	var out []int
	seen := map[int]bool{}
	queue := liveRoots(t, roots)
	for len(queue) > 0 && len(out) < 4096 {
		p := queue[0]
		queue = queue[1:]
		if seen[p] {
			continue
		}
		seen[p] = true
		out = append(out, p)
		queue = append(queue, t.children(p)...)
	}
	return out
}

// listTable is a procTable built from a full process listing (PID to parent PID), with start
// times read on demand.
type listTable struct {
	ppid    map[int]int
	kids    map[int][]int
	startFn func(pid int) (uint64, bool)
}

func newListTable(ppid map[int]int, startFn func(int) (uint64, bool)) *listTable {
	kids := make(map[int][]int, len(ppid))
	for pid, parent := range ppid {
		if parent != pid {
			kids[parent] = append(kids[parent], pid)
		}
	}
	return &listTable{ppid: ppid, kids: kids, startFn: startFn}
}

func (t *listTable) parent(pid int) (int, bool) {
	p, ok := t.ppid[pid]
	return p, ok
}

func (t *listTable) start(pid int) (uint64, bool) {
	if _, ok := t.ppid[pid]; !ok {
		return 0, false
	}
	return t.startFn(pid)
}

func (t *listTable) children(pid int) []int { return t.kids[pid] }
