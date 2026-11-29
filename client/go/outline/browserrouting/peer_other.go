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

//go:build !windows && !linux && !(darwin && cgo)

package browserrouting

import (
	"errors"
	"net/netip"
)

var errUnsupported = errors.New("the peer-process check is not available on this platform")

// socketInTrees refuses every connection where the owning process cannot be verified.
func socketInTrees(netip.AddrPort, netip.AddrPort, []Root) (bool, error) {
	return false, errUnsupported
}

func loadProcTable() (procTable, error) { return nil, errUnsupported }
