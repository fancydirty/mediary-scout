// The route belongs to the peer making this request. The DERP home region on
// its own is not a route: it remains set even on a direct connection.
package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
)

type route string

const (
	direct           route = "direct"
	peerRelay        route = "peer-relay"
	privateDERP      route = "private-derp"
	derp             route = "derp"
	unknown          route = "unknown"
	secretHeader           = "X-Mediary-Link"
	pathHeader             = "X-Mediary-Path"
	streamHeader           = "X-Mediary-Video"
	streamInterval         = 750 * time.Millisecond
	streamCheckBytes       = 1 << 20
)

func (r route) streams() bool { return r == direct || r == peerRelay || r == privateDERP }

// Tailscale reserves region IDs 900–999 for user-operated DERP. Never
// classify a default, duplicate or unidentifiable region as privately run.
func privateRegions(dm *tailcfg.DERPMap) map[string]bool {
	if dm == nil {
		return nil
	}
	out := make(map[string]bool)
	for id, r := range dm.Regions {
		if r == nil || r.RegionCode == "" {
			continue
		}
		_, seen := out[r.RegionCode]
		private := !seen && id >= 900 && id <= 999 && id == r.RegionID && len(r.Nodes) > 0
		for _, node := range r.Nodes {
			if node == nil {
				private = false
				break
			}
			name := strings.ToLower(strings.TrimSuffix(node.HostName, "."))
			if name == "" || name == "tailscale.com" || strings.HasSuffix(name, ".tailscale.com") {
				private = false
				break
			}
		}
		out[r.RegionCode] = private
	}
	return out
}

func routeFor(st *ipnstate.Status, ip netip.Addr, custom map[string]bool) route {
	if st == nil || st.BackendState != "Running" || !ip.IsValid() {
		return unknown
	}
	for _, p := range st.Peer {
		if p == nil || !slices.Contains(p.TailscaleIPs, ip) {
			continue
		}
		if !p.Active {
			return unknown
		}
		switch {
		case p.CurAddr != "":
			return direct
		case p.PeerRelay != "":
			return peerRelay
		case p.Relay == "":
			return unknown
		case custom[p.Relay]:
			return privateDERP
		default:
			return derp
		}
	}
	return unknown
}

type lookup func(context.Context, netip.Addr) route

var errRouteChanged = errors.New("media route is no longer private")

type guardedStream struct {
	io.ReadCloser
	ctx   context.Context
	ip    netip.Addr
	check lookup
	next  time.Time
	left  int
}

func newGuardedStream(ctx context.Context, body io.ReadCloser, ip netip.Addr, check lookup) *guardedStream {
	return &guardedStream{ReadCloser: body, ctx: ctx, ip: ip, check: check}
}

// Recheck as bytes leave the proxy. Stop a long stream even if no new Range
// request is made. Checks are bounded by time and by data, including bursts.
func (s *guardedStream) Read(p []byte) (int, error) {
	n, err := s.ReadCloser.Read(p[:min(len(p), streamCheckBytes)])
	if n > 0 && (s.left < n || !time.Now().Before(s.next)) {
		if !s.check(s.ctx, s.ip).streams() {
			return 0, errRouteChanged
		}
		s.next = time.Now().Add(streamInterval)
		s.left = streamCheckBytes
	}
	s.left -= n
	return n, err
}

func newProxy(target, secret, host string, initial, check lookup) http.Handler {
	dest, err := url.Parse(target)
	if err != nil || dest.Scheme != "http" || dest.Hostname() != "127.0.0.1" || dest.Port() == "" || host == "" || secret == "" {
		panic("invalid local ingress")
	}
	tr := &http.Transport{MaxIdleConnsPerHost: 16, DisableCompression: true, IdleConnTimeout: 30 * time.Second, ResponseHeaderTimeout: 120 * time.Second}
	proxy := &httputil.ReverseProxy{Transport: tr,
		Rewrite: func(p *httputil.ProxyRequest) {
			// Keep the original path and signed query. Do not forward a client's
			// guessed routing headers, even when nominated by Connection.
			p.Out.URL.Scheme = dest.Scheme
			p.Out.URL.Host = dest.Host
			p.Out.URL.RawQuery = p.In.URL.RawQuery
			p.Out.Host = host
			p.Out.Header.Del("X-Mediary-Remote")
			p.Out.Header.Del("X-Mediary-Proof")
			p.Out.Header.Del(streamHeader)
			p.Out.Header.Set(secretHeader, secret)
			p.Out.Header.Set("X-Mediary-Peer", p.In.Context().Value(peerKey{}).(netip.Addr).String())
			p.Out.Header.Set(pathHeader, string(p.In.Context().Value(routeKey{}).(route)))
		},
		ModifyResponse: func(res *http.Response) error {
			// An explicit media marker covers arbitrary container/MIME types.
			// A video response is still protected if a proxy loses the marker.
			marked := res.Header.Get(streamHeader) == "1" || strings.HasPrefix(
				strings.ToLower(res.Header.Get("Content-Type")), "video/")
			res.Header.Del(streamHeader)
			res.Header.Del(secretHeader)
			res.Header.Del(pathHeader)
			res.Header.Del("X-Mediary-Peer")
			if marked && (res.StatusCode == http.StatusOK || res.StatusCode == http.StatusPartialContent) && res.Request.Method != http.MethodHead {
				ctx := res.Request.Context()
				ip := ctx.Value(peerKey{}).(netip.Addr)
				if !ctx.Value(routeKey{}).(route).streams() || !check(ctx, ip).streams() {
					return errRouteChanged
				}
				res.Body = newGuardedStream(ctx, res.Body, ip, check)
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			status := http.StatusBadGateway
			if errors.Is(err, errRouteChanged) {
				status = http.StatusForbidden
			}
			http.Error(w, http.StatusText(status), status)
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		port := ":80"
		if r.TLS != nil {
			port = ":443"
		}
		if !strings.EqualFold(r.Host, host) && !strings.EqualFold(r.Host, host+port) {
			w.WriteHeader(421)
			return
		}
		addr, e := netip.ParseAddrPort(r.RemoteAddr)
		if e != nil || r.URL.IsAbs() || r.Method == "CONNECT" || !strings.HasPrefix(r.RequestURI, "/") || strings.HasPrefix(r.RequestURI, "//") || r.Header.Get("Upgrade") != "" {
			w.WriteHeader(400)
			return
		}
		ip := addr.Addr().Unmap()
		ctx := context.WithValue(r.Context(), peerKey{}, ip)
		ctx = context.WithValue(ctx, routeKey{}, initial(ctx, ip))
		proxy.ServeHTTP(w, r.WithContext(ctx))
	})
}

type peerKey struct{}
type routeKey struct{}
