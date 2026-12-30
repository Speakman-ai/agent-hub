// Package hubcredentials takes credentials of the Hub out of a request before it goes
// to an app. They are known by their value, wherever they stand: in any header, in a
// cookie, in the path or the query, or inside a Basic sign-in. An app's own credentials pass.
//
// What to look for comes with the configuration, from server/hub-credentials.ts.
package hubcredentials

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

func init() { caddy.RegisterModule(Handler{}) }

// Handler is the `hub_credentials` HTTP handler.
type Handler struct {
	// Shapes are expressions a whole credential matches.
	Shapes []string `json:"shapes,omitempty"`
	// Digests are the beginnings of HMAC-SHA256(Salt, secret) in hex, for secrets that
	// have no shape. A beginning, so that it does not confirm a guess at the secret.
	Digests []string `json:"digests,omitempty"`
	Salt    string   `json:"salt,omitempty"`
	// Cookies and Headers are beginnings of names that are dropped whatever they hold.
	Cookies []string `json:"cookies,omitempty"`
	Headers []string `json:"headers,omitempty"`

	shapes []*regexp.Regexp
}

func (Handler) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "http.handlers.hub_credentials",
		New: func() caddy.Module { return new(Handler) },
	}
}

func (h *Handler) Provision(caddy.Context) error {
	h.shapes = nil
	for _, shape := range h.Shapes {
		re, err := regexp.Compile("^(?:" + shape + ")$")
		if err != nil {
			return fmt.Errorf("shape %q: %v", shape, err)
		}
		h.shapes = append(h.shapes, re)
	}
	for _, digest := range h.Digests {
		if _, err := hex.DecodeString(digest); err != nil || digest == "" {
			return fmt.Errorf("digest %q is not hex", digest)
		}
	}
	if len(h.Digests) > 0 && h.Salt == "" {
		return fmt.Errorf("digests need a salt")
	}
	return nil
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request, next caddyhttp.Handler) error {
	h.clean(r)
	return next.ServeHTTP(w, r)
}

func (h *Handler) clean(r *http.Request) {
	for name, values := range r.Header {
		var kept []string
		for _, value := range values {
			if strings.EqualFold(name, "Cookie") {
				if value = h.cookies(value); value != "" {
					kept = append(kept, value)
				}
			} else if !h.dropsHeader(name) && !h.holds(value) {
				kept = append(kept, value)
			}
		}
		if len(kept) == 0 {
			delete(r.Header, name)
		} else {
			r.Header[name] = kept
		}
	}
	escaped := r.URL.EscapedPath()
	path, query := h.path(escaped), h.query(r.URL.RawQuery)
	if path == escaped && query == r.URL.RawQuery {
		return
	}
	if path != escaped {
		// Made of parts of a valid path, so it can be read.
		r.URL.Path, _ = url.PathUnescape(path)
		r.URL.RawPath = path
	}
	r.URL.RawQuery = query
	r.RequestURI = r.URL.RequestURI()
}

// A part of the path cannot go without changing what the others mean, so a dash takes
// its place.
func (h *Handler) path(escaped string) string {
	parts := strings.Split(escaped, "/")
	for i, part := range parts {
		if h.holds(part) {
			parts[i] = "-"
		}
	}
	return strings.Join(parts, "/")
}

// Many app servers read an underscore in a header name as a dash.
func (h *Handler) dropsHeader(name string) bool {
	name = strings.ReplaceAll(strings.ToLower(name), "_", "-")
	for _, prefix := range h.Headers {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

func (h *Handler) cookies(header string) string {
	var kept []string
pairs:
	for _, pair := range strings.Split(header, ";") {
		pair = strings.TrimSpace(pair)
		name, value, _ := strings.Cut(pair, "=")
		for _, prefix := range h.Cookies {
			if strings.HasPrefix(name, prefix) {
				continue pairs
			}
		}
		if pair != "" && !h.holds(value) {
			kept = append(kept, pair)
		}
	}
	return strings.Join(kept, "; ")
}

func (h *Handler) query(raw string) string {
	if raw == "" {
		return raw
	}
	var kept []string
	for _, pair := range strings.Split(raw, "&") {
		_, value, _ := strings.Cut(pair, "=")
		if !h.holds(strings.ReplaceAll(value, "+", " ")) && !h.holds(value) {
			kept = append(kept, pair)
		}
	}
	return strings.Join(kept, "&")
}

func separates(c rune) bool { return strings.ContainsRune(" \t,;\"'?&=#/", c) }

// holds reports whether a credential is the value or stands in it: after a scheme, in
// a list, in a URL, or in a Basic sign-in.
func (h *Handler) holds(value string) bool {
	forms := []string{value}
	if plain, err := url.PathUnescape(value); err == nil && plain != value {
		forms = append(forms, plain)
	}
	for _, form := range forms {
		form = strings.TrimSpace(form)
		if h.is(form) {
			return true
		}
		scheme, rest, found := strings.Cut(form, " ")
		if found {
			rest = strings.TrimSpace(rest)
			if h.is(rest) || (strings.EqualFold(scheme, "basic") && h.inBasic(rest)) {
				return true
			}
		}
		for _, part := range strings.FieldsFunc(form, separates) {
			if h.is(part) {
				return true
			}
			// In a URL that is itself the value, such as a Referer.
			if plain, err := url.QueryUnescape(part); err == nil && plain != part && h.is(plain) {
				return true
			}
		}
	}
	return false
}

func (h *Handler) inBasic(encoded string) bool {
	encoded = strings.TrimRight(encoded, "=")
	for _, encoding := range []*base64.Encoding{base64.RawStdEncoding, base64.RawURLEncoding} {
		if decoded, err := encoding.DecodeString(encoded); err == nil {
			user, password, _ := strings.Cut(string(decoded), ":")
			return h.is(user) || h.is(password)
		}
	}
	return false
}

func (h *Handler) is(candidate string) bool {
	if candidate == "" {
		return false
	}
	for _, shape := range h.shapes {
		if shape.MatchString(candidate) {
			return true
		}
	}
	if len(h.Digests) == 0 {
		return false
	}
	mac := hmac.New(sha256.New, []byte(h.Salt))
	mac.Write([]byte(candidate))
	sum := hex.EncodeToString(mac.Sum(nil))
	for _, digest := range h.Digests {
		if strings.HasPrefix(sum, digest) {
			return true
		}
	}
	return false
}

var (
	_ caddy.Provisioner           = (*Handler)(nil)
	_ caddyhttp.MiddlewareHandler = (*Handler)(nil)
)
