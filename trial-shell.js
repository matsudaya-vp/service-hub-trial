// Public app shell only. Never cache API responses or URLs containing login information.
const base=new URL('./',self.location.href);
const page=new URL('pages.html',base).href;
const script=new URL('service-hub.js',base).href;
const cacheName='service-hub-trial-shell-v1';
async function refresh(){
  const html=await fetch(page,{cache:'no-store',credentials:'omit',redirect:'error'});
  if(!html.ok)throw Error('page unavailable');
  const text=await html.clone().text();
  const match=text.match(/<script src="\.\/(service-hub\.js\?v=[a-z0-9_-]+)"><\/script>/i);
  if(!match || !text.includes('id="matsudaya-service-hub"'))throw Error('unknown app');
  const file=new URL(match[1],base).href;
  const cache=await caches.open(cacheName);
  if(!await cache.match(file)){
    const js=await fetch(file,{cache:'no-store',credentials:'omit',redirect:'error'});
    if(!js.ok||!(await js.clone().text()).includes('function createRoomInspection('))throw Error('invalid script');
    await cache.put(file,js);
  }
  await cache.put(page,html.clone());
  return html;
}
self.addEventListener('install',event=>event.waitUntil(refresh().then(()=>self.skipWaiting())));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('fetch',event=>{
  const r=event.request;
  if(r.method!=='GET')return;
  const url=new URL(r.url);
  if(url.origin!==base.origin)return;
  if(url.origin+url.pathname===page && r.mode==='navigate'){
    const update=refresh();
    event.waitUntil(update.then(()=>{},()=>{}));
    event.respondWith((async()=>{
      const cached=await (await caches.open(cacheName)).match(page);
      if(!cached)return update.catch(()=>fetch(r));
      return Promise.race([update.catch(()=>cached),new Promise(done=>setTimeout(()=>done(cached),750))]);
    })());
  }else if(url.origin+url.pathname===script && /^\?v=[a-z0-9_-]+$/i.test(url.search)){
    event.respondWith(caches.open(cacheName).then(async c=>await c.match(r)||fetch(r)));
  }
});
