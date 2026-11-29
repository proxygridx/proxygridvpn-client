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

// Command pg-gateway hosts the Browser Routing gateways for the ProxyGridVPN desktop app. It runs
// unprivileged, as a child of the app, and is controlled over stdin/stdout with JSON lines (see
// package browserrouting). When the app closes the pipe, every gateway stops, so the managed
// browsers lose their route and fail closed.
package main

import (
	"fmt"
	"io"
	"log/slog"
	"os"

	"localhost/client/go/outline/browserrouting"
)

var version = "dev"

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--version" {
		fmt.Println(version)
		return
	}
	// Logs go to stderr; stdout carries the control protocol only. Access keys are never logged.
	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn})))
	m := browserrouting.NewManager(version)
	if err := m.Serve(os.Stdin, os.Stdout); err != nil && err != io.EOF {
		slog.Error("control pipe failed", "err", err)
		os.Exit(1)
	}
}
