package main

import (
	"net/http/httptest"
	"testing"
	"time"
)

func TestRateLimiter(t *testing.T) {
	rl := newRateLimiter(3, time.Minute)
	for i := 0; i < 3; i++ {
		if ok, _ := rl.take("a"); !ok {
			t.Fatalf("hit %d blocked", i)
		}
	}
	ok, wait := rl.take("a")
	if ok || wait <= 0 || wait > time.Minute {
		t.Fatalf("4th hit: ok=%v wait=%v", ok, wait)
	}
	if ok, _ := rl.take("b"); !ok {
		t.Fatal("keys must be independent")
	}
	rl.refund("a")
	if ok, _ := rl.take("a"); !ok {
		t.Fatal("refund should free a slot")
	}
	rl.reset("a")
	if ok, _ := rl.take("a"); !ok {
		t.Fatal("reset should clear the key")
	}
}

func TestClientIP(t *testing.T) {
	cases := []struct{ name, remote, xff, want string }{
		{"direct", "203.0.113.9:1234", "", "203.0.113.9"},
		{"untrusted peer can't spoof", "203.0.113.9:1234", "1.2.3.4", "203.0.113.9"},
		{"behind proxy", "172.18.0.2:1234", "198.51.100.7", "198.51.100.7"},
		{"forged first hop ignored", "172.18.0.2:1234", "1.2.3.4, 198.51.100.7", "198.51.100.7"},
		{"proxy chain", "127.0.0.1:1234", "198.51.100.7, 10.0.0.5", "198.51.100.7"},
		{"garbage", "127.0.0.1:1234", "nonsense", "127.0.0.1"},
		{"ipv6 grouped by /64", "[2001:db8:1:2:3::4]:1234", "", "2001:db8:1:2::/64"},
	}
	for _, c := range cases {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = c.remote
		if c.xff != "" {
			r.Header.Set("X-Forwarded-For", c.xff)
		}
		if got := clientIP(r); got != c.want {
			t.Errorf("%s: got %s, want %s", c.name, got, c.want)
		}
	}
}
