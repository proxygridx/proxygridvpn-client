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
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"sync"
	"time"

	"golang.getoutline.org/sdk/transport"
)

// Request is one control command, read as a JSON line. Access keys travel only over this pipe
// (never on the command line, where other processes could read them) and are never logged.
type Request struct {
	ID        int64  `json:"id"`
	Op        string `json:"op"`
	Session   string `json:"session,omitempty"`
	AccessKey string `json:"accessKey,omitempty"`
	PID       int    `json:"pid,omitempty"`
	URL       string `json:"url,omitempty"`
	// ExpectServer is the assigned exit's IPv4: the only server address the session may dial.
	ExpectServer string `json:"expectServer,omitempty"`
}

// Response answers a Request with the same ID.
type Response struct {
	ID     int64  `json:"id"`
	OK     bool   `json:"ok"`
	Error  string `json:"error,omitempty"`
	Result any    `json:"result,omitempty"`
}

// Event is sent without a request, when a session's status changes.
type Event struct {
	Event   string `json:"event"`
	Session string `json:"session"`
	Status  Status `json:"status"`
}

// Manager hosts the gateways of one app instance and serves the control protocol.
type Manager struct {
	// BaseDialer returns the direct dialer for upstream connections. Defaults to PhysicalDialer.
	BaseDialer func() (transport.StreamDialer, string, error)
	Version    string

	mu       sync.Mutex
	sessions map[string]*session
	out      chan any
	events   chan any
}

type session struct {
	gw    *Gateway
	peers *PeerFilter
}

var sessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// NewManager returns an empty manager.
func NewManager(version string) *Manager {
	return &Manager{BaseDialer: PhysicalDialer, Version: version, sessions: map[string]*session{}}
}

// Serve reads requests from r and writes responses and events to w until r ends. When it ends
// (the app exited or closed the pipe), every gateway is stopped.
func (m *Manager) Serve(r io.Reader, w io.Writer) error {
	// One writer goroutine owns w. Responses queue; status events are dropped if the app stops
	// reading, so a stalled pipe can never block a connection handler.
	m.out = make(chan any, 64)
	m.events = make(chan any, 256)
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		enc := json.NewEncoder(w)
		for {
			select {
			case v, ok := <-m.out:
				if !ok {
					return
				}
				_ = enc.Encode(v)
			case v := <-m.events:
				_ = enc.Encode(v)
			}
		}
	}()
	defer func() { close(m.out); <-writerDone }()
	defer m.StopAll()
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	var wg sync.WaitGroup
	defer wg.Wait()
	for sc.Scan() {
		var req Request
		if err := json.Unmarshal(sc.Bytes(), &req); err != nil {
			m.send(Response{OK: false, Error: "invalid request"})
			continue
		}
		// Slow operations (start fetches the key, exitip goes over the network) run concurrently,
		// so one slow session never blocks another.
		wg.Add(1)
		go func() {
			defer wg.Done()
			m.send(m.handle(req))
		}()
	}
	return sc.Err()
}

func (m *Manager) send(v any) {
	if m.out != nil {
		m.out <- v
	}
}

func (m *Manager) sendEvent(v any) {
	if m.events == nil {
		return
	}
	select {
	case m.events <- v:
	default:
	}
}

func (m *Manager) get(id string) (*session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[id]
	if !ok {
		return nil, errors.New("no such session")
	}
	return s, nil
}

func (m *Manager) handle(req Request) Response {
	res, err := m.do(req)
	if err != nil {
		return Response{ID: req.ID, OK: false, Error: err.Error()}
	}
	return Response{ID: req.ID, OK: true, Result: res}
}

func (m *Manager) do(req Request) (any, error) {
	switch req.Op {
	case "hello":
		_, iface, err := m.BaseDialer()
		out := map[string]any{"version": m.Version, "physicalInterface": iface}
		if err != nil {
			out["networkError"] = err.Error()
		}
		return out, nil

	case "start":
		if !sessionIDPattern.MatchString(req.Session) {
			return nil, errors.New("invalid session id")
		}
		m.mu.Lock()
		_, exists := m.sessions[req.Session]
		m.mu.Unlock()
		if exists {
			return nil, errors.New("session already exists")
		}
		base, _, err := m.BaseDialer()
		if err != nil {
			return nil, fmt.Errorf("no network: %w", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		up, err := NewUpstreamDialer(ctx, req.AccessKey, base, req.ExpectServer)
		if err != nil {
			return nil, err
		}
		peers := NewPeerFilter()
		gw, err := NewGateway(req.Session, up, peers, func(id string, s Status) {
			m.sendEvent(Event{Event: "status", Session: id, Status: s})
		})
		if err != nil {
			return nil, err
		}
		m.mu.Lock()
		if _, exists := m.sessions[req.Session]; exists {
			m.mu.Unlock()
			gw.Close()
			return nil, errors.New("session already exists")
		}
		m.sessions[req.Session] = &session{gw: gw, peers: peers}
		m.mu.Unlock()
		return map[string]any{"port": gw.Port()}, nil

	case "allow":
		s, err := m.get(req.Session)
		if err != nil {
			return nil, err
		}
		if err := s.peers.AllowTree(req.PID); err != nil {
			return nil, err
		}
		return map[string]any{}, nil

	case "exitip":
		s, err := m.get(req.Session)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		ip, err := MeasureExitIP(ctx, s.gw.Upstream(), req.URL)
		s.gw.ReportUpstream(err == nil)
		if err != nil {
			return nil, fmt.Errorf("exit IP check failed: %w", err)
		}
		return map[string]any{"ip": ip.String()}, nil

	case "stop":
		m.mu.Lock()
		s, ok := m.sessions[req.Session]
		delete(m.sessions, req.Session)
		m.mu.Unlock()
		if !ok {
			return nil, errors.New("no such session")
		}
		s.gw.Close()
		return map[string]any{}, nil

	case "stats":
		m.mu.Lock()
		out := make([]Stats, 0, len(m.sessions))
		for _, s := range m.sessions {
			out = append(out, s.gw.Stats())
		}
		m.mu.Unlock()
		return out, nil
	}
	return nil, fmt.Errorf("unknown op %q", req.Op)
}

// StopAll stops every gateway.
func (m *Manager) StopAll() {
	m.mu.Lock()
	all := m.sessions
	m.sessions = map[string]*session{}
	m.mu.Unlock()
	for _, s := range all {
		s.gw.Close()
	}
}
