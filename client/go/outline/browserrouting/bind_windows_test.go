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
	"testing"

	"github.com/stretchr/testify/require"
)

func forwardTable(rows ...[14]uint32) []byte {
	buf := binary.LittleEndian.AppendUint32(nil, uint32(len(rows)))
	for _, r := range rows {
		for _, v := range r {
			buf = binary.LittleEndian.AppendUint32(buf, v)
		}
	}
	return buf
}

func TestBestDefaultRouteSkipsTheVPNHalves(t *testing.T) {
	half := uint32(0x00000080) // 128.0.0.0 as stored (network order in a little-endian DWORD)
	buf := forwardTable(
		[14]uint32{0, half, 0, 0, 40, 4, 3, 0, 0, 1},    // 0.0.0.0/1 via the VPN adapter
		[14]uint32{half, half, 0, 0, 40, 4, 3, 0, 0, 1}, // 128.0.0.0/1 via the VPN adapter
		[14]uint32{0, 0, 0, 0, 12, 4, 3, 0, 0, 45},      // default route, Wi-Fi
		[14]uint32{0, 0, 0, 0, 7, 4, 3, 0, 0, 25},       // default route, Ethernet (preferred)
	)
	idx, err := bestDefaultRoute(buf)
	require.NoError(t, err)
	require.Equal(t, uint32(7), idx)

	_, err = bestDefaultRoute(forwardTable([14]uint32{0, half, 0, 0, 40, 4, 3, 0, 0, 1}))
	require.Error(t, err)
	_, err = bestDefaultRoute(nil)
	require.Error(t, err)
}

// The runner's real table (also run as a 386 build in CI, the ia32 app's architecture).
func TestDefaultRouteInterfaceOnThisHost(t *testing.T) {
	idx, err := defaultRouteInterface()
	require.NoError(t, err)
	require.NotZero(t, idx)
	_, name, err := PhysicalDialer()
	require.NoError(t, err)
	t.Logf("default route interface %d %q", idx, name)
}
