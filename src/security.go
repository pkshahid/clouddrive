package main

import (
	"net"
	"net/http"
	"net/url"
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

// allow records a hit and reports whether the key is still within the limit.
func (rl *rateLimiter) allow(key string) bool {
	now := time.Now()
	rl.mu.Lock()
	defer rl.mu.Unlock()
	// guard against unbounded growth under spoofed-key floods
	if len(rl.hits) > 100000 {
		rl.hits = map[string][]time.Time{}
	}
	cutoff := now.Add(-rl.window)
	ts := rl.hits[key]
	keep := ts[:0]
	for _, t := range ts {
		if t.After(cutoff) {
			keep = append(keep, t)
		}
	}
	if len(keep) >= rl.limit {
		rl.hits[key] = keep
		return false
	}
	rl.hits[key] = append(keep, now)
	return true
}

// clientIP derives the client address for rate limiting, honoring the
// X-Forwarded-For first hop set by the reverse proxy in front of the app.
func clientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		return strings.TrimSpace(strings.SplitN(xff, ",", 2)[0])
	}
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return ip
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
