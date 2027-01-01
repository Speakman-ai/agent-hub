// Package visitstream is a log writer that sends each line to a socket on this machine
// and keeps it nowhere. Lines that say who a visitor is go through it to the visit
// counter, so unlike Caddy's own `net` writer it never falls back to stderr, which is
// stored: while nobody listens, or listens too slowly, lines are dropped.
package visitstream

import (
	"fmt"
	"io"
	"net"
	"time"

	"github.com/caddyserver/caddy/v2"
)

const (
	waiting = 4096
	timeout = time.Second
)

func init() { caddy.RegisterModule(Writer{}) }

// Writer is the `visit_stream` log writer.
type Writer struct {
	// Socket is the path of a Unix socket.
	Socket string `json:"socket,omitempty"`
}

func (Writer) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "caddy.logging.writers.visit_stream",
		New: func() caddy.Module { return new(Writer) },
	}
}

func (w *Writer) Validate() error {
	if w.Socket == "" {
		return fmt.Errorf("visit_stream needs a socket")
	}
	return nil
}

func (w Writer) String() string    { return "visit_stream " + w.Socket }
func (w Writer) WriterKey() string { return "visit_stream:" + w.Socket }

// OpenWriter never fails: the counter may start later.
func (w Writer) OpenWriter() (io.WriteCloser, error) {
	s := &stream{socket: w.Socket, lines: make(chan []byte, waiting), done: make(chan struct{})}
	go s.run()
	return s, nil
}

type stream struct {
	socket string
	lines  chan []byte
	done   chan struct{}
}

// Write neither waits nor fails, so a request never does because of it.
func (s *stream) Write(line []byte) (int, error) {
	select {
	case s.lines <- append([]byte(nil), line...):
	default:
	}
	return len(line), nil
}

func (s *stream) Close() error {
	close(s.done)
	return nil
}

func (s *stream) run() {
	var conn net.Conn
	var tried time.Time
	defer func() {
		if conn != nil {
			conn.Close()
		}
	}()
	for {
		select {
		case <-s.done:
			return
		case line := <-s.lines:
			if conn == nil && time.Since(tried) > timeout {
				tried = time.Now()
				if c, err := net.DialTimeout("unix", s.socket, timeout); err == nil {
					conn = c
				}
			}
			if conn == nil {
				continue
			}
			conn.SetWriteDeadline(time.Now().Add(timeout))
			if _, err := conn.Write(line); err != nil {
				conn.Close()
				conn = nil
			}
		}
	}
}

var (
	_ caddy.WriterOpener = (*Writer)(nil)
	_ caddy.Validator    = (*Writer)(nil)
)
