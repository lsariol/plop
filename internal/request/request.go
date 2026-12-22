// Package request answers what every version of the API asks about a request: who sent it, and from which site.
package request

import (
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
)

// ClientIP is CF-Connecting-IP behind the trusted proxy (anyone can send the other headers), else the peer.
func ClientIP(r *http.Request, trustedProxy bool) string {
	if trustedProxy {
		if ip, err := netip.ParseAddr(strings.TrimSpace(r.Header.Get("CF-Connecting-IP"))); err == nil {
			return ip.String()
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// LimitKey is what counts as one address in a rate limit: for IPv6 its /64, since one customer has all of it.
func LimitKey(ip string) string {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return ip
	}
	addr = addr.Unmap().WithZone("")
	if addr.Is4() {
		return addr.String()
	}
	return netip.PrefixFrom(addr, 64).Masked().String()
}

// IsHTTPS reports whether the browser used HTTPS; X-Forwarded-Proto counts only behind the trusted proxy.
func IsHTTPS(r *http.Request, trustedProxy bool) bool {
	return r.TLS != nil || (trustedProxy && r.Header.Get("X-Forwarded-Proto") == "https")
}

// IsCrossOrigin reports whether a browser sent the request from another site; clients without browser headers pass.
func IsCrossOrigin(r *http.Request, publicOrigin string) bool {
	site := r.Header.Get("Sec-Fetch-Site")
	if site != "" && site != "same-origin" && site != "none" {
		return true
	}
	origin := r.Header.Get("Origin")
	return origin != "" && !isOwnOrigin(origin, publicOrigin, r)
}

// isOwnOrigin reports whether origin is PUBLIC_ORIGIN, or else the request's host.
func isOwnOrigin(origin, publicOrigin string, r *http.Request) bool {
	if publicOrigin != "" {
		return origin == publicOrigin
	}
	u, err := url.Parse(origin)
	return err == nil && u.Host == r.Host
}
