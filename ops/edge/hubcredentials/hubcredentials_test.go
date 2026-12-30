package hubcredentials

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/caddyserver/caddy/v2"
)

const (
	shaped = "ahx_0123456789012345678901234"
	opaque = "correct horse, battery"
)

func handler(t *testing.T) *Handler {
	t.Helper()
	mac := hmac.New(sha256.New, []byte("salt"))
	mac.Write([]byte(opaque))
	h := &Handler{
		Shapes:  []string{"ah[a-z]*_[A-Za-z0-9_-]{24,}"},
		Digests: []string{hex.EncodeToString(mac.Sum(nil))[:6]},
		Salt:    "salt",
		Cookies: []string{"ah_pr_env"},
		Headers: []string{"x-agenthub-"},
	}
	if err := h.Provision(caddy.Context{}); err != nil {
		t.Fatal(err)
	}
	return h
}

func basic(pair string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(pair))
}

func TestHeaders(t *testing.T) {
	for _, secret := range []string{shaped, opaque} {
		for _, value := range []string{
			secret, "Bearer " + secret, "bearer  " + secret, "Token " + secret,
			basic("me:" + secret), basic(secret + ":"), "basic " + basic("m:" + secret)[6:],
			url.PathEscape(secret),
		} {
			r := httptest.NewRequest("GET", "/", nil)
			r.Header["X-Anything"] = []string{value, "kept"}
			handler(t).clean(r)
			if got := r.Header["X-Anything"]; len(got) != 1 || got[0] != "kept" {
				t.Errorf("%q: %q", value, got)
			}
		}
	}
	for _, value := range []string{
		"https://hub.test/" + shaped, "https://hub.test/x/" + url.PathEscape(opaque) + "/y",
		"https://hub.test/?apiKey=" + url.QueryEscape(opaque), "https://hub.test/?apiKey=" + url.PathEscape(opaque),
		"https://a.test/?to=" + url.QueryEscape("https://hub.test/?apiKey="+url.QueryEscape(opaque)),
		"vnd.key.v1, " + shaped, "https://hub.test/?apiKey=" + shaped + "&x=1",
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.Header.Set("X-Anything", value)
		handler(t).clean(r)
		if len(r.Header) != 0 {
			t.Errorf("%q was kept", value)
		}
	}
}

func TestAnAppsOwnStays(t *testing.T) {
	r := httptest.NewRequest("GET", "/a%2Fb?token=mine&q=a+b&ahx_name="+shaped[:20], nil)
	own := http.Header{
		"Authorization": {basic("me:mine")},
		"X-Api-Key":     {"mine"},
		"Cookie":        {"ahoy_visitor=0123456789012345678901234; a=b"},
		"X-Agent":       {"x"},
	}
	r.Header = own.Clone()
	handler(t).clean(r)
	for name, values := range own {
		if r.Header.Get(name) != values[0] {
			t.Errorf("%s: %q", name, r.Header.Get(name))
		}
	}
	if r.RequestURI != "/a%2Fb?token=mine&q=a+b&ahx_name="+shaped[:20] {
		t.Error(r.RequestURI)
	}
}

func TestCookiesQueryAndNames(t *testing.T) {
	r := httptest.NewRequest("GET", "/a%2Fb?x=1&apiKey="+url.QueryEscape(opaque)+"&token="+shaped+"&y=a%20b", nil)
	r.Header = http.Header{
		"Cookie":               {"ah_pr_env_pw=1; a=b; s=" + shaped + "; c=d", "ah_pr_env=2"},
		"X-Agenthub-Log-Token": {"x"},
		"X_agenthub_secret":    {"x"},
	}
	handler(t).clean(r)
	if len(r.Header) != 1 || len(r.Header["Cookie"]) != 1 || r.Header.Get("Cookie") != "a=b; c=d" {
		t.Errorf("%q", r.Header)
	}
	if want := "/a%2Fb?x=1&y=a%20b"; r.RequestURI != want || r.URL.RequestURI() != want {
		t.Errorf("%q %q", r.RequestURI, r.URL.RequestURI())
	}
}

func TestPath(t *testing.T) {
	for path, want := range map[string]string{
		"/hook/" + shaped + "/run%2Fme":              "/hook/-/run%2Fme",
		"/hook/" + url.PathEscape(opaque):            "/hook/-",
		"/hook;key=" + shaped + "/x?a=1&k=" + shaped: "/-/x?a=1",
		"/a%2Fb/ahoy_visitor":                        "/a%2Fb/ahoy_visitor",
		"//x/":                                       "//x/",
	} {
		r := httptest.NewRequest("GET", "http://app.test"+path, nil)
		handler(t).clean(r)
		if got := r.URL.RequestURI(); got != want {
			t.Errorf("%s: %s, not %s", path, got, want)
		}
	}
}

func TestRefusesWhatItCannotUse(t *testing.T) {
	for _, h := range []*Handler{
		{Shapes: []string{"("}},
		{Digests: []string{"zz"}, Salt: "s"},
		{Digests: []string{""}, Salt: "s"},
		{Digests: []string{"abcdef"}},
	} {
		if h.Provision(caddy.Context{}) == nil {
			t.Errorf("%+v was accepted", h)
		}
	}
}
