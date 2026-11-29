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

//go:build !windows && !darwin

package browserrouting

import (
	"net"
	"time"

	"golang.getoutline.org/sdk/transport"
)

// PhysicalDialer on Linux is a plain dialer: binding to a device (SO_BINDTODEVICE) or setting a
// routing mark needs privileges the gateway does not have. Running the system VPN and Browser
// Routing together on Linux is not supported.
func PhysicalDialer() (transport.StreamDialer, string, error) {
	return &transport.TCPDialer{Dialer: net.Dialer{Timeout: 10 * time.Second}}, "", nil
}
