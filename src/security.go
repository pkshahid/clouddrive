package main

import (
	"fmt"
	"log"
	"math"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ---------- sliding-window rate limiter ----------

// rateLimiter is a sliding-window counter keyed by an arbitrary string
// (IP, IP+scope, username…). Hits older than window are dropped.
type rateLimiter struct {
	mu     sync.Mutex
	hits   map[string][]time.Time
	limit  int
	window time.Duration
}

func newRateLimiter(limit int, window time.Duration) *rateLimiter {
	return &rateLimiter{hits: map[string][]time.Time{}, limit: limit, window: window}
}

// maxLimiterKeys bounds memory under floods of distinct keys.
const maxLimiterKeys = 100000

// take records a hit. When the key is over its limit it records nothing and
// returns how long until the next attempt is allowed.
func (rl *rateLimiter) take(key string) (bool, time.Duration) {
	now := time.Now()
	rl.mu.Lock()
	defer rl.mu.Unlock()
	cutoff := now.Add(-rl.window)
	if len(rl.hits) >= maxLimiterKeys {
		// drop expired keys first — wiping everything would let a flood
		// clear an active lockout
		for k, ts := range rl.hits {
			if len(ts) == 0 || ts[len(ts)-1].Before(cutoff) {
				delete(rl.hits, k)
			}
		}
		if len(rl.hits) >= maxLimiterKeys {
			for k, ts := range rl.hits {
				if len(ts) < rl.limit {
					delete(rl.hits, k)
				}
			}
		}
	}
	ts := rl.hits[key]
	keep := ts[:0]
	for _, t := range ts {
		if t.After(cutoff) {
			keep = append(keep, t)
		}
	}
	if len(keep) >= rl.limit {
		rl.hits[key] = keep
		return false, keep[len(keep)-rl.limit].Add(rl.window).Sub(now)
	}
	rl.hits[key] = append(keep, now)
	return true, 0
}

// allow is take without the wait time.
func (rl *rateLimiter) allow(key string) bool {
	ok, _ := rl.take(key)
	return ok
}

// refund removes the latest hit, so successful attempts don't count.
func (rl *rateLimiter) refund(key string) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	if ts := rl.hits[key]; len(ts) > 1 {
		rl.hits[key] = ts[:len(ts)-1]
	} else {
		delete(rl.hits, key)
	}
}

// reset forgets a key entirely.
func (rl *rateLimiter) reset(key string) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	delete(rl.hits, key)
}

// writeRateLimited answers 429 with Retry-After and a readable wait time.
func writeRateLimited(w http.ResponseWriter, wait time.Duration) {
	secs := int(math.Ceil(wait.Seconds()))
	if secs < 1 {
		secs = 1
	}
	human := fmt.Sprintf("%d seconds", secs)
	if secs > 90 {
		human = fmt.Sprintf("%d minutes", (secs+59)/60)
	}
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	writeJSON(w, http.StatusTooManyRequests, map[string]any{
		"error":       "too many attempts — try again in " + human,
		"retry_after": secs,
	})
}

// trustedProxies lists the networks whose X-Forwarded-For is believed.
// TRUSTED_PROXIES (comma-separated CIDRs/IPs, or "none") overrides the
// default of loopback + private ranges, which covers a reverse proxy on the
// same host, LAN or docker network.
var trustedProxies = parseTrustedProxies(os.Getenv("TRUSTED_PROXIES"))

func parseTrustedProxies(v string) []netip.Prefix {
	v = strings.TrimSpace(v)
	if v == "" {
		v = "127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7"
	}
	var out []netip.Prefix
	if strings.EqualFold(v, "none") {
		return out
	}
	for _, f := range strings.Split(v, ",") {
		f = strings.TrimSpace(f)
		if f == "" {
			continue
		}
		if p, err := netip.ParsePrefix(f); err == nil {
			out = append(out, p)
		} else if a, err := netip.ParseAddr(f); err == nil {
			out = append(out, netip.PrefixFrom(a, a.BitLen()))
		} else {
			log.Printf("TRUSTED_PROXIES: ignoring invalid entry %q", f)
		}
	}
	return out
}

func isTrustedProxy(a netip.Addr) bool {
	for _, p := range trustedProxies {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// clientIP derives the client address for rate limiting. X-Forwarded-For is
// honored only when the peer is a trusted proxy, and is read right to left:
// each proxy appends the address it saw, so the first untrusted hop from the
// right is the real client and anything further left may be forged.
func clientIP(r *http.Request) string {
	ap, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	ip := ap.Addr().Unmap()
	if isTrustedProxy(ip) {
		hops := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
		for i := len(hops) - 1; i >= 0; i-- {
			a, err := netip.ParseAddr(strings.TrimSpace(hops[i]))
			if err != nil {
				break
			}
			ip = a.Unmap().WithZone("")
			if !isTrustedProxy(ip) {
				break
			}
		}
	}
	if ip.Is6() {
		// one IPv6 customer holds at least a /64 — limit the whole block
		if p, err := ip.Prefix(64); err == nil {
			return p.String()
		}
	}
	return ip.String()
}

// ---------- security headers + CSRF ----------

// isSecureReq reports whether the request arrived over TLS, directly or via a
// trusted proxy (the app already honors X-Forwarded-Proto for URL building).
func isSecureReq(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

const mainCSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; " +
	"style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
	"media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; " +
	"object-src 'none'; frame-src 'self'; frame-ancestors 'self'; " +
	"base-uri 'self'; form-action 'self'"

const embedCSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; " +
	"style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
	"media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'"

// originAllowed reports whether an Origin header matches this deployment —
// the request Host or any X-Forwarded-Host the proxy advertises.
func originAllowed(origin string, r *http.Request) bool {
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	for _, f := range strings.Split(r.Header.Get("X-Forwarded-Host"), ",") {
		if strings.EqualFold(strings.TrimSpace(f), u.Host) {
			return true
		}
	}
	return false
}

// secure wraps the whole mux: security headers on every response, a
// same-origin Origin check for cookie-auth'd mutations (CSRF), and a size
// cap on JSON API bodies. wrap it once around mux in main.
func (s *Server) secure(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()")
		p := r.URL.Path
		switch {
		case strings.HasPrefix(p, "/embed/"):
			// the embed player is meant to be iframed on any site — no
			// frame-ancestors/XFO here
			h.Set("Content-Security-Policy", embedCSP)
		case strings.HasPrefix(p, "/cdn/"):
			// CDN objects are embeddable cross-origin by design
			h.Set("Cross-Origin-Resource-Policy", "cross-origin")
		default:
			h.Set("X-Frame-Options", "SAMEORIGIN")
			h.Set("Content-Security-Policy", mainCSP)
		}
		if isSecureReq(r) {
			h.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
		}
		if strings.HasPrefix(p, "/api/") {
			// authenticated API data shouldn't sit in shared/browser caches
			h.Set("Cache-Control", "no-store")
		}
		// CSRF: state-changing API calls authenticated by the session cookie
		// must originate from this site. Browsers always attach Origin to
		// cross-site fetches; API-key clients (headers, not cookies) and
		// requests without an Origin header (curl, server-to-server) pass.
		switch r.Method {
		case http.MethodGet, http.MethodHead, http.MethodOptions:
		default:
			if strings.HasPrefix(p, "/api/") &&
				r.Header.Get("Authorization") == "" && r.Header.Get("X-Api-Key") == "" {
				if o := r.Header.Get("Origin"); o != "" && !originAllowed(o, r) {
					writeErr(w, http.StatusForbidden, "cross-origin request blocked")
					return
				}
			}
		}
		// bound JSON request bodies — uploads are multipart/raw and unaffected
		if r.Method != http.MethodGet &&
			strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
			r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		}
		next.ServeHTTP(w, r)
	})
}

// scriptableMime reports whether a served content type can execute script
// when rendered as a document. User-controlled content of these types is
// forced into a sandboxed opaque origin so stored XSS can't ride the app's
// session cookie.
func scriptableMime(mt string) bool {
	switch strings.ToLower(strings.SplitN(mt, ";", 2)[0]) {
	case "text/html", "application/xhtml+xml", "image/svg+xml",
		"text/xml", "application/xml":
		return true
	}
	return false
}
