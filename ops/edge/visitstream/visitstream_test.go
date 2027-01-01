package visitstream

import (
	"bufio"
	"net"
	"path/filepath"
	"testing"
	"time"
)

func TestLinesReachTheCounterAndNothingWaitsWithoutIt(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "s")
	out, err := Writer{Socket: socket}.OpenWriter()
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()

	began := time.Now()
	for i := 0; i < 3*waiting; i++ {
		if n, err := out.Write([]byte("dropped\n")); n != 8 || err != nil {
			t.Fatalf("a write without a counter gave %d, %v", n, err)
		}
	}
	if took := time.Since(began); took > timeout {
		t.Fatalf("writes without a counter took %s", took)
	}
	time.Sleep(timeout + 200*time.Millisecond)

	for round := 0; round < 2; round++ {
		listener, err := net.Listen("unix", socket)
		if err != nil {
			t.Fatal(err)
		}
		got := make(chan string, 1)
		go func() {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			defer conn.Close()
			line, _ := bufio.NewReader(conn).ReadString('\n')
			got <- line
		}()
		deadline := time.After(10 * time.Second)
		for done := false; !done; {
			out.Write([]byte("kept\n"))
			select {
			case line := <-got:
				if line != "kept\n" {
					t.Fatalf("the counter got %q", line)
				}
				done = true
			case <-deadline:
				t.Fatal("no line reached the counter")
			case <-time.After(50 * time.Millisecond):
			}
		}
		// The counter is started again.
		listener.Close()
	}
}
