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

// Command bind-probe is a CI-only check (not shipped) for running the system VPN and Browser
// Routing together. It opens TCP connections to a public address either through the Browser
// Routing physical-interface dialer (browserrouting.PhysicalDialer, the same one pg-gateway uses
// for its server connections) or through a plain socket, and prints the result. With the system
// VPN on, plain sockets go through the tunnel and bound ones must not.
package main

import (
	"context"
	"flag"
	"fmt"
	"net"
	"os"
	"time"

	"golang.getoutline.org/sdk/transport"

	"localhost/client/go/outline/browserrouting"
)

func main() {
	target := flag.String("target", "1.1.1.1:443", "public host:port to connect to")
	n := flag.Int("n", 20, "number of connections")
	mode := flag.String("mode", "bound", "bound (physical interface) or plain")
	flag.Parse()

	var d transport.StreamDialer
	iface := ""
	switch *mode {
	case "bound":
		var err error
		d, iface, err = browserrouting.PhysicalDialer()
		if err != nil {
			fmt.Println("ERROR", err)
			os.Exit(2)
		}
	case "plain":
		d = &transport.TCPDialer{Dialer: net.Dialer{Timeout: 10 * time.Second}}
	default:
		fmt.Println("ERROR unknown mode")
		os.Exit(2)
	}
	ok := 0
	for i := 0; i < *n; i++ {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		c, err := d.DialStream(ctx, *target)
		cancel()
		if err == nil {
			ok++
			c.Close()
		}
	}
	fmt.Printf("mode=%s interface=%q ok=%d/%d\n", *mode, iface, ok, *n)
	if ok == 0 {
		os.Exit(1)
	}
}
