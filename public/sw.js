const CACHE = "rapido-v1";
const SHELL = ["/", "/index.html", "/manifest.json", "/offline.html"];

self.addEventListener("install", e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(SHELL).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if(req.method !== "GET") return;
  const url = new URL(req.url);
  if(url.origin !== self.location.origin) return;

  if(url.pathname.startsWith("/api/")){
    e.respondWith(
      fetch(req)
        .then(res => {
          if(res.ok){
            const clone = res.clone();
            caches.open(CACHE).then(c => c.put(req, clone));
          }
          return res;
        })
        .catch(() => caches.match(req).then(r => r || new Response(JSON.stringify({offline:true}), {status:503, headers:{"Content-Type":"application/json"}})))
    );
    return;
  }

  if(req.destination === "image"){
    e.respondWith(
      caches.match(req).then(r => r || fetch(req).then(res => {
        if(res.ok){
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(req, clone));
        }
        return res;
      }).catch(() => r))
    );
    return;
  }

  e.respondWith(
    caches.match(req).then(r => {
      const fetchPromise = fetch(req).then(res => {
        if(res.ok){
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(req, clone));
        }
        return res;
      }).catch(() => {
        if(req.mode === "navigate") return caches.match("/offline.html");
        return r;
      });
      return r || fetchPromise;
    })
  );
});

self.addEventListener("message", e => {
  if(e.data === "SKIP_WAITING") self.skipWaiting();
});
