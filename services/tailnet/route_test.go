package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"testing"
	"time"
)

var visitor = netip.MustParseAddr("100.95.10.3")

func TestActualPeerRoute(t *testing.T) {
	for _, c := range []struct {
		name, direct, peer, relay string
		active                    bool
		want                      route
	}{
		{"first DERP packet", "", "", "nyc", true, derp},
		{"no evidence", "", "", "", true, unknown},
		{"idle address", "192.0.2.1:42", "", "nyc", false, unknown},
		{"upgraded", "192.0.2.1:42", "", "nyc", true, direct},
		{"private peer", "", "192.0.2.2:42:vni:6", "nyc", true, peerRelay},
		{"user hosted DERP", "", "", "myhome", true, privateDERP},
		{"misleading name", "", "", "mine", true, derp},
	} {
		t.Run(c.name, func(t *testing.T) {
			st := &ipnstate.Status{BackendState: "Running", Peer: map[key.NodePublic]*ipnstate.PeerStatus{
				key.NewNode().Public(): {Active: true, CurAddr: "192.0.2.1:44", TailscaleIPs: []netip.Addr{visitor.Next()}},
				key.NewNode().Public(): {Active: c.active, CurAddr: c.direct, PeerRelay: c.peer, Relay: c.relay, TailscaleIPs: []netip.Addr{visitor}},
			}}
			dm := &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
				901: {RegionID: 901, RegionCode: "myhome", Nodes: []*tailcfg.DERPNode{{HostName: "relay.example.org"}}},
				902: {RegionID: 902, RegionCode: "mine", Nodes: []*tailcfg.DERPNode{{HostName: "derp1.tailscale.com"}}},
			}}
			if got := routeFor(st, visitor, privateRegions(dm)); got != c.want {
				t.Fatalf("have %q want %q", got, c.want)
			}
			if got := routeFor(st, visitor.Prev(), privateRegions(dm)); got != unknown {
				t.Fatal("another peer was used")
			}
			st.BackendState = "Starting"
			if routeFor(st, visitor, privateRegions(dm)) != unknown {
				t.Fatal("stale route after disconnect")
			}
		})
	}
}

func TestProxyStopsWhenPathChanges(t *testing.T) {
	for _, mode := range []route{derp, unknown} {
		t.Run(string(mode), func(t *testing.T) {
			var path atomic.Value
			path.Store(direct)
			safe := func(context.Context, netip.Addr) route { return path.Load().(route) }
			b := newGuardedStream(context.Background(), io.NopCloser(strings.NewReader(strings.Repeat("0123456789", 80000))), visitor, safe)
			defer b.Close()
			buf := make([]byte, 32768)
			if n, e := b.Read(buf); n == 0 || e != nil {
				t.Fatalf("direct did not work: %v", e)
			}
			path.Store(mode)
			time.Sleep(streamInterval + time.Millisecond*16)
			if n, e := b.Read(buf); n > 0 || !errors.Is(e, errRouteChanged) {
				t.Fatalf("stream stayed open (%d, %v)", n, e)
			}
		})
	}
}

func TestBurstRechecksWithinOneMiB(t *testing.T) {
	const limit = 1 << 20
	for _, tc := range []struct {
		name string
		size int
	}{{"proxy buffer", 32 << 10}, {"oversized read", 2 << 20}} {
		t.Run(tc.name, func(t *testing.T) {
			path := direct
			stream := newGuardedStream(t.Context(), io.NopCloser(strings.NewReader(strings.Repeat("v", 3*limit))), visitor,
				func(context.Context, netip.Addr) route { return path })
			defer stream.Close()
			buf := make([]byte, tc.size)
			n, err := stream.Read(buf)
			if err != nil || n == 0 || n > limit {
				t.Fatalf("first read: %d bytes, %v", n, err)
			}
			// Exercise the byte limit independently of the wall clock.
			stream.next = time.Now().Add(time.Hour)
			path = derp
			for total := n; ; {
				n, err = stream.Read(buf)
				total += n
				if total > limit {
					t.Fatalf("delivered %d bytes under one route check", total)
				}
				if errors.Is(err, errRouteChanged) && n == 0 {
					break
				}
				if err != nil || n == 0 {
					t.Fatalf("expected a route change, got %d bytes, %v", n, err)
				}
			}
		})
	}
}

func TestIngressUsesRealPeerAndPinnedHost(t *testing.T) {
	var calls int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Header.Get("X-Mediary-Session") != "player" {
			t.Error("playback session stripped")
		}
		if r.Header.Get(pathHeader) != "derp" || r.Header.Get(secretHeader) != "real" || r.Host != "100.75.1.2" || r.Header.Get("X-Mediary-Remote") != "" {
			t.Error("untrusted header or host at gate")
		}
		if r.URL.RequestURI() != "/emby/Videos/123/stream?a=%2B&b=1" {
			t.Error("signed query changed")
		}
		w.Header().Set("Location", "https://example.invalid/play?a=%2B")
		w.WriteHeader(302)
	}))
	defer upstream.Close()
	check := func(ctx context.Context, ip netip.Addr) route {
		if ip != visitor {
			t.Fatal("wrong IP")
		}
		return derp
	}
	proxy := newProxy(upstream.URL, "real", "100.75.1.2", check, check)
	request := func(host string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/emby/Videos/123/stream?a=%2B&b=1", nil)
		r.RemoteAddr = visitor.String() + ":8040"
		r.Host = host
		r.Header.Set("X-Mediary-Session", "player")
		r.Header.Set(pathHeader, "direct")
		r.Header.Set(secretHeader, "forged")
		r.Header.Set("X-Mediary-Remote", "opentunnel")
		r.Header.Set("X-Forwarded-For", "100.91.10.1")
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, r)
		return w
	}
	if request("other.example").Code != 421 || calls != 0 {
		t.Fatal("foreign host accepted")
	}
	r := request("100.75.1.2")
	if calls != 1 || r.Code != 302 || r.Header().Get("Location") != "https://example.invalid/play?a=%2B" {
		t.Fatal("unexpected response")
	}
}

func TestListenerPublishesOnlyReadyPrivateAddresses(t *testing.T) {
	st := &ipnstate.Status{BackendState: "NeedsLogin", AuthURL: "https://example.com/a/fake"}
	if address(st, false).AuthURL != "" {
		t.Fatal("untrusted URL")
	}
	st.AuthURL = "https://login.tailscale.com/a/abcdefgh"
	if address(st, false).Phase != "login" {
		t.Fatal("interactive enrollment did not start")
	}
	st.BackendState = "NeedsMachineAuth"
	if address(st, false).Phase != "approval" || address(st, false).Address != "" {
		t.Fatal("premature onboarding")
	}
	st.BackendState = "Running"
	st.Self = &ipnstate.PeerStatus{Online: true, DNSName: "mediary.example.ts.net."}
	st.TailscaleIPs = []netip.Addr{netip.MustParseAddr("10.1.1.1"), visitor}
	if got := address(st, false); got.Address != "http://"+visitor.String() || got.AuthURL != "" {
		t.Fatalf("unsafe HTTP origin: %v", got)
	}
	if address(st, true).Phase != "needs-https" {
		t.Fatal("must not downgrade TLS")
	}
	st.CurrentTailnet = &ipnstate.TailnetStatus{MagicDNSEnabled: true}
	st.CertDomains = []string{"mediary.example.ts.net"}
	if got := address(st, true); got.Address != "https://mediary.example.ts.net" || !got.CanHTTPS {
		t.Fatal("not using current device's DNS identity")
	}
	if got := address(st, false); got.Address != "http://"+visitor.String() || !got.CanHTTPS {
		t.Fatal("HTTPS requires separate opt-in")
	}
}

func TestRouteLossAfterHeadersCutsOffTransfer(t *testing.T) {
	// Use actual HTTP response framing, including the partial-body error seen by a player.
	const n = 1024 * 64
	for _, marked := range []bool{true, false} {
		start := make(chan struct{})
		var limited atomic.Bool
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if marked {
				w.Header().Set(streamHeader, "1")
				w.Header().Set("Content-Type", "application/octet-stream")
			} else {
				w.Header().Set("Content-Type", "video/mp4")
			}
			w.Header().Set("Content-Length", "131072")
			w.WriteHeader(206)
			_, _ = io.WriteString(w, strings.Repeat("x", n))
			w.(http.Flusher).Flush()
			select {
			case <-start:
			case <-r.Context().Done():
				return
			}
			_, _ = io.WriteString(w, strings.Repeat("y", n))
		}))
		defer upstream.Close()
		check := func(ctx context.Context, ip netip.Addr) route {
			if limited.Load() {
				return derp
			}
			return direct
		}
		edge := httptest.NewServer(newProxy(upstream.URL, "secret", "100.75.1.2", check, check))
		defer edge.Close()
		request, err := http.NewRequest("GET", edge.URL+"/Videos/id/stream", nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Host = "100.75.1.2"
		client := &http.Client{Timeout: 5 * time.Second}
		res, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		got := make([]byte, n/2)
		if _, err := io.ReadFull(res.Body, got); err != nil {
			t.Fatal(err)
		}
		limited.Store(true)
		time.Sleep(streamInterval + time.Millisecond*12)
		close(start)
		remaining, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err == nil || strings.ContainsRune(string(remaining), 'y') || res.Header.Get(streamHeader) != "" {
			t.Fatalf("forwarded bytes on public relay (marked=%t, bytes=%d, err=%v)", marked, len(remaining), err)
		}
	}
}

func TestOfflineControlKeepsTrustedSocketUntilIdentityActuallyChanges(t *testing.T) {
	old := status{Phase: "online", Address: "http://100.88.12.5"}
	if got := continueListener(old, status{Phase: "reconnecting"}); got.Phase != "reconnecting" || got.Address != old.Address {
		t.Fatal("lost current peer access during a coordination service reconnect")
	}
	for _, phase := range []string{"starting", "login", "approval", "needs-https"} {
		if got := continueListener(old, status{Phase: phase}); got.Address != "" {
			t.Fatalf("held old listener while %s", phase)
		}
	}
	if got := continueListener(old, status{Phase: "online", Address: "http://100.88.12.6"}); got.Address == old.Address {
		t.Fatal("stale address")
	}
}
