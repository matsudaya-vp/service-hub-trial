// Trial diagnostics. Only fixed labels, counters and timestamps leave this device.
const boardLog=(()=>{try{
  const safe=fn=>(...args)=>{try{return fn(...args)}catch{}};
  const prefix='trial-diag-v1:',hex=n=>Array.from(crypto.getRandomValues(new Uint8Array(n)),v=>v.toString(16).padStart(2,'0')).join('');
  const get=safe(k=>localStorage.getItem(prefix+k)),put=safe((k,v)=>localStorage.setItem(prefix+k,v));
  let device=get('device');
  if(!/^T-[a-f0-9]{12}$/.test(device)){device='T-'+hex(6);put('device',device)}
  const tab=safe(()=>sessionStorage.getItem(prefix))()||hex(6);
  safe(()=>sessionStorage.setItem(prefix,tab))();
  const key='tab-'+tab,read=safe(k=>JSON.parse(get(k)||'null'));
  const old=read(key);
  safe(()=>{for(const k of Object.keys(localStorage))if(k.startsWith(prefix+'tab-')&&k!==prefix+key&&Date.now()-(read(k.slice(prefix.length))?.at||0)>86400000)localStorage.removeItem(k)})();
  let rows=read('fault-'+tab)?.rows?.slice?.(-49)||old?.rows?.slice?.(-49)||[],screen='home',last=Date.now(),bad=0,sendAt=0,sending=false;
  let pending=()=>0;
  const actions=new Set(['load','save','schedule','completion','text','getDraftAttendance','shiftSchedule']);
  const failed=new Set();
  const persist=safe(()=>{put(key,JSON.stringify({rows,at:Date.now(),visible:!document.hidden}))});
  const log=safe((event,action='none',duration=0,fault=false)=>{
    rows.push([Date.now(),event,screen,action,Math.max(0,Math.round(duration)),navigator.onLine?1:0,pending()]);
    if(rows.length>50)rows.shift();
    if(fault&&!bad)bad=Date.now();
    if(fault) safe(()=>put('fault-'+tab,JSON.stringify({device,id:'E-'+hex(8),rows})))();
  });
  const flush=async()=>{
    if(sending||Date.now()<sendAt||!navigator.onLine||!hubNetwork.available()||pending()||document.activeElement?.matches?.("input,textarea,[contenteditable=true]"))return;
    const name=Object.keys(localStorage).find(k=>k.startsWith(prefix+'fault-'));
    if(!name)return;
    const session=meetingConnection.registration()?.session;
    if(!session)return;
    const payload=JSON.parse(localStorage.getItem(name));
    if(name===prefix+'fault-'+tab&&bad&&rows.some(r=>r[0]===payload.rows.at(-1)[0]))payload.rows=rows.slice();
    sending=true;sendAt=Date.now()+60000;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000);
    try{
      const response=await fetch(meetingConnection.diagnosticUrl,{method:'POST',credentials:'omit',referrerPolicy:'no-referrer',signal:controller.signal,body:JSON.stringify({action:'boardFault',payload,session})});
      if(response.ok&&(await response.json()).ok===true&&JSON.parse(localStorage.getItem(name))?.id===payload.id){
        localStorage.removeItem(name);
        if(name===prefix+'fault-'+tab)bad=0;
      }
    }finally{clearTimeout(timer);sending=false}
  };
  const wake=safe(()=>{last=Date.now();log('復帰')});
  document.addEventListener('visibilitychange',safe(()=>{if(document.hidden){log('休止');persist()}else wake()}));
  window.addEventListener('pagehide',safe(()=>{log('休止');persist();put(key,JSON.stringify({rows,visible:false}))}));
  window.addEventListener('pageshow',e=>{if(e.persisted)wake()});
  document.addEventListener('resume',wake);
  window.addEventListener('offline',()=>log('切断','none',0,true));
  window.addEventListener('online',()=>log('接続'));
  window.addEventListener('error',e=>{if(e.filename?.includes('service-hub.js'))log('処理エラー','none',0,true)});
  window.addEventListener('unhandledrejection',()=>log('処理エラー','none',0,true));
  if(old?.visible&&Date.now()-old.at>10000)log('再起動検知','none',Date.now()-old.at,true);
  log('起動');
  let saved=0,check=0;
  setInterval(safe(()=>{
    const now=Date.now(),gap=now-last;last=now;
    if(document.hidden)return;
    if(gap>10000)log('応答停止疑い','none',gap,true);
    if(now-saved>=10000&&(!pending()||now-saved>=30000)){persist();saved=now}
    if(now>=check&&(!bad||now-bad>5000)){check=now+10000;flush().catch(()=>{})}
  }),2000);
  return {setPending:fn=>{pending=fn},page:safe(name=>{screen=['home','rooms','map','progress','assign','attendance','shifts','settings'].includes(name)?name:'other';log('画面')}),
    start:safe((action,url)=>{const a=actions.has(action)?action:'other',at=Date.now(),operation=url+'|'+action;log('通信開始',a);
      return safe(code=>{const ms=Date.now()-at;
        if(code){failed.add(operation);log(code,a,ms,true)}
        else{log('通信完了',a,ms);if(failed.delete(operation))log('復旧',a,ms,true);if(ms>15000)log('応答遅延',a,ms,true)}
      })
    })};
}catch{return {setPending(){},page(){},start(){}}}
})();
// Foreground operations keep their own consistency checks. Only transport failures are retriable.
const hubNetwork = (() => {
  const activeReads = new Set(), waiting = new Set();
  let foreground = 0, writes = 0, quietUntil = 0, lastWake = 0;
  let warned = 0;
  const notice = document.createElement('div');
  notice.setAttribute('role','status');
  notice.hidden = true;
  notice.style.cssText = 'position:fixed;top:6px;left:50%;transform:translateX(-50%);z-index:9999;background:#fff2cd;color:#613500;max-width:92vw;border:1px solid #c28a29;padding:6px 12px;border-radius:6px;font:600 14px sans-serif;pointer-events:none';
  document.body.append(notice);
  function warning(delta) {
    warned += delta;
    notice.hidden = !warned;
    notice.textContent = warned ? '保存を確認中です。再接続するまで画面を閉じないでください。' : '';
  }
  function pause(ms) {
    return new Promise(resolve=>{
      const timer = setTimeout(done,ms);
      function done(){ clearTimeout(timer); waiting.delete(done); resolve(); }
      waiting.add(done);
    });
  }
  function wake(force=false) {
    if(document.hidden)return;
    const now=Date.now();
    if(!force && now-lastWake<1000)return;
    lastWake=now;
    quietUntil=now+3500;
    for(const item of activeReads) if(now-item.start>=12000)item.controller.abort();
    for(const done of [...waiting])done();
    window.dispatchEvent(new Event('mh-reconnected'));
  }
  window.addEventListener('offline',()=>{
    quietUntil=Date.now()+5000;
    for(const item of activeReads)item.controller.abort();
  });
  window.addEventListener('online',()=>wake(true));
  window.addEventListener('focus',()=>{if(Date.now()-lastWake>=15000)wake();});
  document.addEventListener('visibilitychange',()=>{ if(document.hidden)lastWake=0;else wake(); });
  window.addEventListener('pageshow',e=>{if(e.persisted)wake();});
  document.addEventListener('resume',()=>wake());
  const fault = () => Object.assign(new Error('通信が不安定です。再接続後にもう一度お試しください。'),{network:true});
  async function json(url,options,read,timeout,onHeaders,background=false,action) {
    const finishLog=boardLog.start(action,url);
    const item={controller:new AbortController(),start:Date.now()};
    if(read)activeReads.add(item);
    if(!background)foreground++;
    const timer=setTimeout(()=>item.controller.abort(),timeout);
    try {
      const response=await fetch(url,{...options,signal:item.controller.signal});
      onHeaders?.();
      if(response.ok===false) {
        if([408,425,429].includes(response.status)||response.status>=500)throw fault();
        throw Error('接続先を確認してください（HTTP '+response.status+'）。');
      }
      const reply=await response.json();
      if(typeof reply?.ok!=='boolean')throw fault();
      finishLog?.(reply.ok||reply.auth||reply.code==='SIGN_IN'||reply.accessDenied?null:'サーバーエラー');
      return reply;
    }catch(e){
      finishLog?.(item.controller.signal.aborted?'時間切れ':'通信失敗');
      if(e.network || e instanceof TypeError || e instanceof SyntaxError || ['AbortError','TimeoutError'].includes(e.name)){
        quietUntil=Date.now()+5000;
        throw fault();
      }
      throw e;
    }finally{
      clearTimeout(timer);
      activeReads.delete(item);
      if(!background)foreground--;
    }
  }
  function available() {
    return !document.hidden && !writes && !foreground && Date.now()>=quietUntil;
  }
  async function writing(work){
    writes++;
    try{return await work();}finally{writes--;quietUntil=Date.now()+1500;}
  }
  return {json,pause,warning,writing,available,pending:()=>writes};
})();

const pagesConnection = (() => {
  const api = 'https://script.google.com/macros/s/AKfycbwOqDZPplQZyrRVHhJEohcQK3MwZC9UJndsMUHNQstGUD4VLJUM9PobHQmufc62Ycsf5A/exec?hubApi=1';
  const sessionKey = 'matsudaya-rooms-session';
  const login = document.getElementById('hub-pages-login');
  const logout = document.getElementById('hub-pages-logout');
  const status = document.getElementById('hub-pages-status');
  const bindingKey=sessionKey+'-binding';
  let session=null, pending=null, owner=null, retryAfter=0, failure=null;
  const prompt=document.createElement('dialog');
  prompt.style.cssText='border:none;border-radius:12px;padding:24px;max-width:min(90vw,400px);color:#18352e';
  prompt.innerHTML='<h2 style="margin:0">おしごとボード</h2><p>出勤者・担当割り・客室台帳にまとめて接続します。</p><button type="button" class="mh-action mh-primary">Googleでログイン</button>';
  prompt.querySelector('button').style.cssText='background:#245440;color:white;font:600 16px system-ui;border:0;border-radius:6px;padding:12px;width:100%;cursor:pointer';
  document.body.append(prompt);
  const signIn=()=>location.assign(meetingConnection.url+'?from=hub-trial');
  prompt.querySelector('button').addEventListener('click',signIn);
  prompt.addEventListener('cancel',e=>e.preventDefault());
  function showStatus(message) {
    status.textContent=message;
    const registered=!!meetingConnection.registration();
    login.hidden=!!session;
    login.textContent=registered?'台帳に再接続':'Googleでログイン';
    logout.hidden=!registered;
    if(!registered&&!prompt.open)prompt.showModal();
    if(registered&&prompt.open)prompt.close();
  }
  function signedOut(){
    if(meetingConnection.registration())return;
    session=null;
    owner=null;
    failure=null;
    retryAfter=0;
    showStatus('ログインが必要です。');
  }
  async function send(action, payload = {}, onTiming) {
    const started = onTiming ? performance.now() : 0;
    let receivedHeaders;
    const read=action==='load'||action==='shiftSchedule';
    const reply=await hubNetwork.json(api,{
      method:'POST',credentials:'omit',cache:'no-store',redirect:'follow',
      headers:{'Content-Type':'text/plain;charset=UTF-8'},
      body:JSON.stringify({action,...payload})
    },read,action==='load'?20000:30000,()=>{if(onTiming)receivedHeaders=performance.now();},action==='shiftSchedule',action);
    if(payload.session && (payload.session!==session || localStorage.getItem(sessionKey)!==session))
      throw Error('接続情報が変わりました。画面を開き直してください。');
    if (onTiming) onTiming({ wait: receivedHeaders - started, body: performance.now() - receivedHeaders });
    if (!reply.ok) {
      const error = new Error(reply.message || '客室台帳に接続できませんでした。');
      error.auth=reply.auth;
      error.accessDenied = reply.auth || reply.accessDenied ||
        (action === 'shiftSchedule' && reply.message === 'このGoogleアカウントにはシフト表の閲覧権限がありません。');
      throw error;
    }
    return reply.data;
  }
  login.addEventListener('click',()=>meetingConnection.registration()?location.reload():signIn());
  logout.addEventListener('click',async()=>{
    logout.disabled=true;
    const old=session;
    localStorage.removeItem(meetingConnection.registrationKey);
    try { if(old)await send('logout',{session:old}); }
    finally {
      if(old&&localStorage.getItem(sessionKey)===old){
        localStorage.removeItem(sessionKey);
        localStorage.removeItem(bindingKey);
      }
      location.reload();
    }
  });
  async function fingerprint(ticket,token) {
    const bytes=new TextEncoder().encode(ticket+'|'+token);
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).join('.');
  }
  async function connect(id){
    const registration=meetingConnection.registration().session;
    const current=localStorage.getItem(sessionKey);
    showStatus('接続を確認しています…');
    try {
      const known=current&&localStorage.getItem(bindingKey)===await fingerprint(registration,current);
      const next=known?current:await send('boardLogin',{registration,current});
      if(!/^[a-f0-9]{64}$/.test(next))throw Error('台帳に接続できません。');
      const binding=await fingerprint(registration,next);
      if(meetingConnection.identity()!==id)return;
      if(localStorage.getItem(sessionKey)!==current){showStatus('別のタブで接続が変わりました。画面を開き直してください。');return;}
      localStorage.setItem(sessionKey,next);
      localStorage.setItem(bindingKey,binding);
      session=next;
      owner=id;
      failure=null;
      showStatus('接続済み');
    }catch(e){
      if(meetingConnection.identity()!==id)return;
      if(e.auth&&registration===meetingConnection.registration()?.session){
        localStorage.removeItem(meetingConnection.registrationKey);
        signedOut();
        return;
      }
      retryAfter=Date.now()+10000;
      // Keep the transport error classification through the login cooldown.
      failure=e.accessDenied?e:Object.assign(new Error('台帳に接続できません。通信を確認して再接続してください。'),
        {network:!!e.network && !e.auth,retryAt:retryAfter});
      showStatus(failure.message);
    }
  }
  function ready(){
    const id=meetingConnection.identity();
    if(!id)return signedOut();
    if(session&&owner===id)return;
    session=null;
    if(!pending&&Date.now()>=retryAfter)pending=connect(id).finally(()=>{pending=null;});
    return pending;
  }
  window.addEventListener('online',()=>{retryAfter=0;void ready();});
  window.addEventListener('storage',e=>{
    if(e.key===meetingConnection.registrationKey||e.key===sessionKey||e.key===null){
      if(localStorage.getItem(sessionKey)!==session)session=null;
      void ready();
    }
  });
  Promise.resolve().then(ready);
  return {
    signedOut,
    async isConnected() {
      await ready();
      return !!session;
    },
    async importSetSheet() {
      const snapshot = await this.call('load');
      if (!window.confirm(snapshot.date + 'のセット表を読み込みます。客室点検のチェックや備考などは初期化されます。実行しますか？')) return null;
      return send('importSetSheet', {session, confirmed:true, date:snapshot.date, version:snapshot.version});
    },
    async call(action, edit, onTiming) {
      await ready();
      if (!session||owner!==meetingConnection.identity()) throw failure??new Error('ログインが必要です。');
      try {
        if(localStorage.getItem(sessionKey)!==session)throw Error('接続情報が変わりました。画面を開き直してください。');
        const sendNow=()=>send(action,{session,edit},onTiming);
        return await (action==='save'?hubNetwork.writing(sendNow):sendNow());
      } catch (error) {
        if(error.auth&&session&&owner===meetingConnection.identity()){
          const old=session;
          session=null;
          localStorage.removeItem(bindingKey);
          await ready();
          if(session&&action!=='save')return send(action,{session,edit},onTiming);
          if(session&&old!==session)throw Error('接続を更新しました。未送信の入力を確認してください。');
        }
        if (error instanceof TypeError || error instanceof SyntaxError) {
          throw new Error('客室台帳に接続できませんでした。通信状況を確認してください。');
        }
        throw error;
      }
    }
  };
})();

const meetingConnection = (() => {
  const api = 'https://script.google.com/macros/s/AKfycbzhoY6tIEZzFpPAONzfDnn7F7PFu06o_xPqfCq3Ot_ereBqryArSwYlnes2JJELm_Id0Q/exec';
  const registrationKey = 'service-assignment-registration';
  const url = 'https://matsudaya-vp.github.io/service-assignment/';
  const dateFormat = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit'
  });
  function today() {
    const parts = Object.fromEntries(dateFormat.formatToParts(Date.now()).map(({type,value})=>[type,value]));
    return parts.year + '-' + parts.month + '-' + parts.day;
  }
  function registration() {
    try {
      const value = JSON.parse(localStorage.getItem(registrationKey) || 'null');
      return typeof value?.session === 'string' && value.expires > Date.now() ? value : null;
    } catch { return null; }
  }
// Use a new key on sign-out or account switch, keeping it stable during server renewal.
  let sessionToken, epoch = 0;
  function identity() {
    const next = registration()?.session;
    if(next !== sessionToken){sessionToken=next;epoch++;}
    return next ? epoch : null;
  }
  function guard(owner) {
    if(!owner || identity()!==owner)throw Error('ログイン状態が変わりました。再ログインしてください。');
  }
  async function once(action,payload,owner) {
    guard(owner);
    const active=registration();
    const read=action==='load'||action==='schedule'||(action==='getDraftAttendance'&&!payload.refresh);
    const reply=await hubNetwork.json(api,{
      method:'POST', credentials:'omit', cache:'no-store', referrerPolicy:'no-referrer',
      body:JSON.stringify({action,payload,session:active.session})
    },read,read?20000:30000,undefined,false,action);
    guard(owner);
    if(reply.code==='SIGN_IN' && active.session===sessionToken){localStorage.removeItem(registrationKey);pagesConnection.signedOut();}
    else if(reply.ok && reply.registration && active.session===sessionToken){
      localStorage.setItem(registrationKey,JSON.stringify(reply.registration));
      sessionToken=reply.registration.session;
    }
    if(!reply.ok)throw Error(reply.message||'ミーティングシートの操作を完了できませんでした。');
    return reply.data;
  }
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  function confirm(action,p,latest,expected) {
    const conflict=()=>{throw Error('ほかの端末で内容が変わったため、上書きしていません。最新の内容を確認してください。');};
    if(action==='completion'){
      const value=latest.completion?.[p.id];
      if(typeof value!=='boolean')conflict();
      if(value===p.checked){
        if(p.worker && latest.assignments?.[p.id]?.main!==p.worker)conflict();
        return {checked:value,worker:p.worker};
      }
      if(!expected || value!==expected.previous || !same(latest.assignments?.[p.id],expected.assignment)
         || latest.labels?.[p.id]!==expected.label)conflict();
    }else if(action==='text'){
      const value=p.id.startsWith('handover-')?latest.handover?.find(row=>row.id===p.id)?.text:latest.notes?.[p.id];
      if(value===p.text)return {text:value};
      if(value!==p.previous)conflict();
    }else{
      if(!latest.revision)conflict();
      const unchanged=Object.keys(p.assignments).every(id=>{
        const a=latest.assignments?.[id], b=p.assignments[id];
        return a && a.main===b.main && a.sub===b.sub;
      });
      if(unchanged && same(latest.attendance,p.attendance) && same(latest.halfDay,p.halfDay))
        return {revision:latest.revision};
      if(latest.revision!==p.revision)conflict();
    }
    return null;
  }
  async function safeWrite(action,payload,owner,expected,day) {
    let waiting=false, verify=!!expected && Date.now()-expected.created>3000, sent=0;
    const started=Date.now();
    function validate(){
      guard(owner);
      if(day!==today())throw Error('日付が変わりました。保存先の日付と内容を確認してください。');
    }
    try {
      for(let attempt=0;;attempt++){
        validate();
        try{
          if(verify){
            // Always bypass cached or pending reads after a lost response.
            const latest=await once('load',{date:payload.date,scope:action==='save'?'edit':'progress'},owner);
            validate();
            const saved=confirm(action,payload,latest,expected);
            if(saved)return saved;
            if(sent>=2)break;
          }
          sent++;
          return await once(action,payload,owner);
        }catch(e){
          if(!e.network || action==='completion')throw e;
          validate();
          if(!waiting){waiting=true;hubNetwork.warning(1);}
          verify=true;
          if(Date.now()-started>12000 || attempt>=4)break;
          await hubNetwork.pause([800,1600,3200,5600,10000,15000][Math.min(attempt,5)]);
        }
      }
      throw Error('保存未確認です。通信が戻ったら内容を確認し、もう一度保存してください。');
    }finally{if(waiting)hubNetwork.warning(-1);}
  }
  async function request(action,payload,expected){
    if(action==='text' && /^handover-[0-2]$/.test(payload.id))payload={...payload,text:handoverValue(payload.text)};
    const owner=expected?.owner??identity();
    if(!owner)throw Error('ログインが必要です。');
    if(['completion','save','text'].includes(action)){
      return hubNetwork.writing(()=>safeWrite(action,payload,owner,expected,expected?.day??today()));
    }
    const retry=action==='load'||action==='schedule'||(action==='getDraftAttendance'&&!payload.refresh);
    const start=Date.now();
    for(let i=0;;i++){
      try{return await once(action,payload,owner);}
      catch(e){
        if(!retry || !e.network || i>=2 || document.hidden || Date.now()-start>8000)throw e;
        await hubNetwork.pause(i?1800:700);
      }
    }
  }
  return {today,registration,registrationKey,request,url,identity,diagnosticUrl:api};

})();

const hubDemoToday = meetingConnection.today();
const hubDemoRokuyo = {};
const hubDateFormatter = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short'
});
const progressTimes=new Map();
function paintProgressTime(band,day){
  const clock=band?.querySelector('.mh-progress-clock');
  if(!clock)return;
  const value=progressTimes.get(day)||'';
  clock.textContent=value?'進捗取得 '+value:'';
  clock.hidden=!value;
}
function setHubDate(element, date) {
  paintProgressTime(element.closest('.mh-date-band-main'),date);
  const parts = Object.fromEntries(hubDateFormatter.formatToParts(new Date(date + 'T12:00:00+09:00'))
    .map(({type, value}) => [type, value]));
  const rokuyo = element.nextElementSibling;
  rokuyo.textContent = hubDemoRokuyo[date] ?? '';
  rokuyo.hidden = !rokuyo.textContent;
  element.dateTime = date;
  element.textContent = `${parts.year}年${parts.month}月${parts.day}日（${parts.weekday}）`;
}

const hubWeatherDay = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Tokyo', year:'numeric', month:'2-digit', day:'2-digit'});
let hubForecast = null;
let hubForecastError = false;
const hubWeatherIcons = {
  晴れ: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4"/>',
  くもり: '<path fill="currentColor" d="M18 10h-1.26A7 7 0 1 0 10 19h8a4.5 4.5 0 1 0 0-9Z"/>',
  雨: '<path d="M22 12a10 10 0 0 0-20 0ZM12 12v7a3 3 0 0 0 6 0"/>',
  雪: '<path d="M12 2v20M3.3 7l17.4 10M3.3 17l17.4-10M9 5l3 3 3-3M9 19l3-3 3 3M5 10l4-1-1-4m11 9-4 1 1 4M5 14l4 1-1 4m11-9-4-1 1-4"/>'
};
function renderHubForecast(root) {
  const now = new Date();
  for (const item of root.querySelectorAll('[data-weather-day]')) {
    const date = hubWeatherDay.format(new Date(now.getTime()+Number(item.dataset.weatherDay)*86400000));
    const text = hubForecast?.get(date);
    const primary = text?.match(/晴れ|晴|くもり|曇り|曇|雨|雪/)?.[0];
    const kind = ({晴:'晴れ',曇り:'くもり',曇:'くもり'})[primary] ?? primary;
    const icon = hubWeatherIcons[kind];
    const label = text || (hubForecast || hubForecastError ? '取得できません' : '取得中');
    const link = item.closest('a');
    if (icon) {
      item.innerHTML = '<svg class="mh-weather-pictogram" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + icon + '</svg>';
    } else {
      item.textContent = text ? 'ℹ️' : hubForecast || hubForecastError ? '—' : '…';
    }
    link.title = label;
    link.setAttribute('aria-label', link.querySelector('b').textContent + 'の天気 ' + label + '。気象庁の予報を開く');
  }
}
async function loadHubForecast() {
  try {
    const response = await fetch('https://www.jma.go.jp/bosai/forecast/data/forecast/350000.json', {
      signal:AbortSignal.timeout(10000), cache:'no-cache'
    });
    if (!response.ok) throw new Error('Forecast unavailable');
    const forecast=await response.json();
    const series=forecast[0].timeSeries.find(item=>item.areas.some(area=>area.area.code==='350020'&&Array.isArray(area.weathers)));
    const area=series.areas.find(item=>item.area.code==='350020');
    hubForecast=new Map(series.timeDefines.map((date,index)=>[
      hubWeatherDay.format(new Date(date)), area.weathers[index]?.replace(/\s+/g,'')
    ]));
    hubForecastError=false;
  } catch {
    hubForecastError=true;
  }
  renderHubForecast(document);
}


function reopeningLabel({today,reopening}){
  const days=(Date.parse(reopening)-Date.parse(today))/86400000;
  return days===1?'明日':days===2?'明後日':days+'日後';
}
function progressNextDay(schedule){
  const {today,tomorrow,reopening,modes}=schedule;
  if(modes[tomorrow]!=='closed'||!(reopening>tomorrow)||modes[reopening]==='closed'){
    return {date:tomorrow,label:'明日'};
  }
  return {date:reopening,label:reopeningLabel(schedule)};
}

function mountHubDateBand(header, title, date = hubDemoToday) {
  const band = document.getElementById('mh-date-band-template').content.firstElementChild.cloneNode(true);
  if(['ホーム','担当・進捗','客室点検'].includes(title)){
    const clock=document.createElement('small');
    clock.className=title==='客室点検'?'mh-room-clock':'mh-progress-clock';
    clock.hidden=true;
    band.querySelector('.mh-calendar-date').append(clock);
  }
  renderHubForecast(band);
  band.querySelector('.mh-page-name').textContent = title;
  setHubDate(band.querySelector('.mh-target-date'), date);
  if(title==='客室点検'){
    const status=header.parentElement.querySelector('[data-room-sync]');
    if(status){
      const slot=document.createElement('div');
      slot.className='mh-room-status-slot';
      slot.append(status);
      band.querySelector('.mh-weather').replaceWith(slot);
    }
  }
  header.prepend(band);
  return band;
}

// Store the JST revision with the text in one atomic sheet write.
function handoverValue(text,now=new Date()){
  if(!text.trim())return '';
  const time=new Date(now.getTime()+9*3600000).toISOString().slice(0,19).replace('T',' ').replaceAll('-','/');
  return text+'\n〔最終更新 '+time+'〕';
}
function handoverParts(raw){
  const match=/\n〔最終更新 (\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2})〕$/.exec(raw);
  return match ? {text:raw.slice(0,match.index),stamp:match[1].slice(5,16)} : {text:raw,stamp:''};
}

function hasProgressAssignee(team) {
  return [team?.main, team?.sub].some(name => !["", "ーー", "－－", "--", "未割当"].includes((name ?? "").trim()));
}

function progressCountText(tasks, assignments, completion) {
  const tracked = tasks.filter(({id}) => Object.hasOwn(completion, id) && hasProgressAssignee(assignments?.[id]));
  return "完了チェック " + tracked.filter(({id}) => completion[id]).length + " / " + tracked.length + "件";
}

window.mountAssignmentOverview = function (host, initial, hooks) {
  let snapshot = initial;
  let editing = null;
  let saving = false;
  const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char =>
    ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[char]);
  const today = () => meetingConnection.today();
  const writable = () => snapshot.date >= today();
  const hiddenTaskId = "task-13";
  host.innerHTML = '<div class="ap-app"><div class="ap-header"><header class="mh-date-band"></header>' +
    '<div class="ap-nav"><div class="ap-summary"><span class="ap-date-context" hidden></span><strong id="aw-completion-count"></strong><span class="ap-save-slot"><span id="aw-completion-status" class="ap-save-status" role="status"></span></span></div><div class="ap-days" role="group" aria-label="表示する日付"></div>' +
    '<div class="ap-action-slot"><button type="button" data-overview-action="edit">担当を修正</button><span class="ap-read-only" hidden>閲覧専用</span></div></div>' +
    '</div><div class="ap-body aw-edit-body"></div>' +
    '<dialog class="ap-dialog" aria-labelledby="overview-text-title"><h3 id="overview-text-title"></h3>' +
    '<p data-overview-full></p><form method="dialog" data-overview-read><div class="ap-dialog-actions"><button>閉じる</button></div></form>' +
    '<form data-overview-form hidden><label for="overview-text-input">本文</label><textarea id="overview-text-input" rows="6"></textarea>' +
    '<p data-overview-error role="alert"></p><div class="ap-dialog-actions"><button type="button" data-overview-cancel>キャンセル</button><button class="ap-save-text">保存</button></div></form></dialog></div>';
  const element = host.querySelector(".ap-app");
  const band = mountHubDateBand(element.querySelector(".ap-header > .mh-date-band"), "担当・進捗", snapshot.date);
  const slot=element.querySelector('.ap-save-slot');
  band.querySelector('.mh-weather').append(slot);
  const notice=slot.querySelector('#aw-completion-status');
  let dismiss;
  new MutationObserver(()=>{
    clearTimeout(dismiss);
    if(notice.textContent==='保存済')dismiss=setTimeout(()=>{
      if(notice.textContent==='保存済')notice.textContent='';
    },3500);
  }).observe(notice,{childList:true});
  const targetDate = band.querySelector(".mh-target-date");
  const body = element.querySelector(".ap-body");
  const dialog = element.querySelector("dialog");
  const form = dialog.querySelector("[data-overview-form]");
  const input = form.querySelector("textarea");

  function personNames(value) {
    const names = [value?.main, value?.sub].filter(name => name && !["ーー","－－","--"].includes(name));
    return names.length ? names.map(name => '<span' + (name === '未割当' ? ' class="aw-unassigned"' : '') + '>' + escapeHtml(name) + '</span>').join('<span aria-hidden="true">／</span>') : '<span class="ap-note">ーー</span>';
  }

  function check(id, label) {
    if (!Object.hasOwn(snapshot.completion, id)) return "";
    const checked = snapshot.completion[id];
    if (!writable()) return '<span class="ap-note" aria-label="' + escapeHtml(label) + (checked ? ' 完了">済' : ' 未完了">未') + '</span>';
    return '<label class="ap-check"><input type="checkbox" data-completion="' + id + '" aria-label="' + escapeHtml(label) + 'の完了"' + (checked ? " checked" : "") + '></label>';
  }

  function done(id) { return snapshot.completion[id] ? ' class="aw-completion-done"' : ""; }

  function field(id) {
    if (id.startsWith("handover-")) {
      const note = snapshot.handover.find(row => row.id === id);
      return {label:"申し送り事項 " + (Number(id.split("-")[1]) + 1), raw:note?.text ?? "", ...handoverParts(note?.text ?? "")};
    }
    return {label:(snapshot.tasks.find(task => task.id === id)?.name ?? "") + "の特記事項", text:snapshot.notes[id] ?? ""};
  }

  function textCell(id) {
    const {text, label, stamp} = field(id);
    const time=stamp?'<small class="mh-note-time" aria-label="最終更新 '+stamp+'">'+stamp+'</small>':'';
    if (!text.trim() && id.startsWith("handover-") && writable()) {
      return '<button type="button" class="ap-detail" style="width:100%;min-height:44px;text-align:left" data-overview-edit-text="' + id + '" aria-label="' + label + 'を書く">＋ 申し送りを書く</button>';
    }
    const preview = text ? '<button type="button" class="ap-detail" data-overview-read-text="' + id + '">' + escapeHtml(text.replace(/\r?\n/g," ")) + '</button>' : '<span class="ap-note">—</span>';
    const pencil = writable() ? '<button type="button" class="ap-pencil" data-overview-edit-text="' + id + '" aria-label="' + escapeHtml(label) + 'を編集"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5 4 4M4 20l1-5L16 4a2.8 2.8 0 0 1 4 4L9 19z"/></svg></button>' : "";
    return '<div class="ap-text-field">' + preview + time + pencil + '</div>';
  }

  function taskTable() {
    const primaryTasks = snapshot.tasks.filter(task => task.id.startsWith("task-") && task.id !== hiddenTaskId);
    const rows = primaryTasks.map(task => {
      return '<tr data-completion-item="' + task.id + '"' + done(task.id) + '><th scope="row">' + escapeHtml(task.name) +
        '</th><td class="ap-names">' + personNames(snapshot.assignments[task.id]) + '</td><td>' + textCell(task.id) +
        '</td><td class="ap-check-cell">' + check(task.id,task.name) + '</td></tr>';
    }).join("");
    return '<section><table class="ap-tasks" aria-label="日次業務"><colgroup><col><col><col><col></colgroup>' +
      '<thead><tr><th scope="col" class="ap-table-title" aria-label="業務">日次業務</th><th scope="col">担当者</th><th scope="col">特記事項</th><th scope="col" class="ap-completion-heading">完了</th></tr></thead><tbody>' + rows + '</tbody></table></section>';
  }

  function floorTable() {
    const headers = [[27,"リネン"],[34,"ベッドメイク"],[41,snapshot.schedule?.modes[snapshot.date]==="checkout"?"パントリー掃除":"客室点検"]]
      .filter(([column])=>snapshot.tasks.some(task=>task.id.startsWith("floor-")&&task.id.endsWith("-"+column)));
    if (!headers.length) return "";
    const rows = [13,14,15,16,17,18].map((row, index) => '<tr><th scope="row">' + (index+1) + '階</th>' +
      headers.map(([column]) => {
        const id = "floor-" + row + "-" + column;
        const name = snapshot.tasks.find(task => task.id === id)?.name ?? "";
        return '<td data-completion-item="' + id + '"' + done(id) + '><div class="ap-floor-person"><span class="ap-names">' +
          personNames(snapshot.assignments[id]) + '</span>' + check(id,name) + '</div></td>';
      }).join("") + '</tr>').join("");
    return '<section><table class="ap-floor" aria-label="フロア別担当"><colgroup><col>' + '<col>'.repeat(headers.length) + '</colgroup>' +
      '<thead><tr><th scope="col" class="ap-table-title" aria-label="階">階</th>' +
      headers.map(([,label])=>'<th scope="col">'+label+'</th>').join("") + '</tr></thead><tbody>' + rows + '</tbody></table></section>';
  }

  function smallTable(title, prefix, completion) {
    const list = snapshot.tasks.filter(task => task.id.startsWith(prefix));
    if (!list.length) return "";
    const rows = list.map(task => '<tr data-completion-item="' + task.id + '"' + done(task.id) + '><th scope="row">' +
      escapeHtml(task.name) + '</th><td class="ap-names">' + personNames(snapshot.assignments[task.id]) + '</td>' +
      (completion ? '<td class="ap-check-cell">' + check(task.id,task.name) + '</td>' : "") + '</tr>').join("");
    return '<section><table class="ap-small ' + (completion ? 'ap-clean' : '') + '" aria-label="' + title + '">' +
      '<colgroup><col><col>' + (completion ? '<col>' : '') + '</colgroup><thead><tr><th scope="col" class="ap-table-title" aria-label="業務">' + title + '</th><th scope="col">担当者</th>' +
      (completion ? '<th scope="col" class="ap-completion-heading">完了</th>' : "") + '</tr></thead><tbody>' + rows + '</tbody></table></section>';
  }

  function render() {
    element.dataset.day = snapshot.date < today() ? "yesterday" : snapshot.date === today() ? "today" : "tomorrow";
    const index = snapshot.dates.indexOf(snapshot.date);
    const {schedule} = snapshot;
    const history = schedule?.history;
    const mode = schedule?.modes[snapshot.date];
    const labels = [schedule && schedule.previous !== schedule.yesterday ? "前営業日" : "昨日","本日",schedule?progressNextDay(schedule).label:"明日"];
    const label = labels[index] ?? (snapshot.date === history?.first ? "休館初日" : snapshot.date === schedule?.reopening ? "営業再開日" : "対象日");
    const shortDate = date=>new Intl.DateTimeFormat("ja-JP",{timeZone:"Asia/Tokyo",month:"numeric",day:"numeric",weekday:"short"}).format(new Date(date+"T12:00:00+09:00"));
    setHubDate(targetDate, snapshot.date);
    const context = element.querySelector('.ap-date-context');
    context.textContent = mode === 'closed' ? '休館日・業務なし' : index === 2 && snapshot.date !== schedule?.tomorrow && schedule ? '営業再開日' : index < 0 ? label : '';
    context.hidden = !context.textContent;
    element.querySelector(".ap-days").innerHTML = snapshot.dates.map((date,index) =>
      '<button type="button" data-overview-day="' + date + '" aria-pressed="' + (date === snapshot.date) + '">' + labels[index] + '</button>').join("");
    element.querySelector('[data-overview-action="edit"]').hidden = !writable() || mode === "closed";
    element.querySelector('.ap-read-only').hidden = writable();
    const status = element.querySelector("#aw-completion-count");
    const visibleNotes = snapshot.handover.filter(note => note.text.trim());
    const nextSlot = writable() && snapshot.handover.find(note => !note.text.trim());
    if (nextSlot) visibleNotes.push(nextSlot);
    const notes = visibleNotes.map(note => '<tr><td>' + textCell(note.id) + '</td></tr>').join('');
    const handoff = '<section class="ap-handoff"><h3 class="ap-section-title">申し送り' +
      (notes ? '</h3><table><tbody>' + notes + '</tbody></table>' : '<span class="ap-handoff-empty">申し送り事項なし</span></h3>') + '</section>';
    if (mode === "closed") {
      body.innerHTML = (notes ? handoff : '') + '<p>この日の業務はありません。</p>';
      status.textContent = "";
      return;
    }
    let historyBar = "";
    if (history && (snapshot.date === schedule.previous || snapshot.date === history.first)) {
      const showingFirst = snapshot.date === history.first;
      const period = history.first === history.last
        ? "休館日 " + shortDate(history.first)
        : "連続休館 " + shortDate(history.first) + "〜" + shortDate(history.last);
      historyBar = '<div class="ap-closure-history"><strong>' + period +
        '</strong><button type="button" data-overview-day="' + (showingFirst ? schedule.previous : history.first) + '">' +
        (showingFirst ? '前営業日へ戻る ' + shortDate(schedule.previous) : '休館初日の記録を見る ' + shortDate(history.first)) + '</button></div>';
    }
    const shifts = ["早出","遅出","中抜","9時出","午前休","午後休"].map((label,index) => {
      const names = snapshot.attendance[index] ?? [];
      return '<div><dt>' + label + '</dt><dd>' + (names.length ?
        names.map(name => '<span>' + escapeHtml(name) + '</span>').join(" ") : '<span class="ap-note">ーー</span>') + '</dd></div>';
    }).join("");
    body.innerHTML = historyBar + '<div class="ap-overview">' + handoff +
      '<section><h3 class="ap-section-title">出勤者</h3><dl class="ap-shifts">' + shifts + '</dl></section></div>' +
      '<div class="ap-layout"><div class="ap-daily">' + taskTable() + '</div><div class="ap-floor-panel">' + floorTable() +
      '</div><div class="ap-pair">' + smallTable("清掃業務","clean-",true) + smallTable("共通業務","common-",false) + '</div></div>';
    status.textContent = progressCountText(snapshot.tasks, snapshot.assignments, snapshot.completion);
    if (window.lucide) window.lucide.createIcons({ attrs: { width: 16, height: 16, 'stroke-width': 1.5 } });
  }

  function openText(id, edit) {
    const current = field(id);
    editing = edit ? {id,previous:current.raw??current.text,date:snapshot.date} : null;
    dialog.querySelector("h3").textContent = (id.startsWith("handover-") ? snapshot.date + " " : "") + current.label + (edit ? "を編集" : "");
    form.hidden = !edit;
    dialog.querySelector("[data-overview-read]").hidden = edit;
    dialog.querySelector("[data-overview-full]").hidden = edit;
    dialog.querySelector("[data-overview-full]").textContent = current.text;
    dialog.querySelector("[data-overview-error]").textContent = "";
    input.value = current.text;
    dialog.showModal();
    if (edit) input.focus();
  }

  element.addEventListener("click", event => {
    const day = event.target.closest("[data-overview-day]");
    const action = event.target.closest("[data-overview-action]")?.dataset.overviewAction;
    const edit = event.target.closest("[data-overview-edit-text]");
    const read = event.target.closest("[data-overview-read-text]");
    if (saving) return;
    if (day && day.dataset.overviewDay !== snapshot.date) hooks.onDate(day.dataset.overviewDay);
    if (action === "edit") hooks.onEdit();
    if (edit && writable()) openText(edit.dataset.overviewEditText,true);
    if (read) openText(read.dataset.overviewReadText,false);
    if (event.target.closest("[data-overview-cancel]")) dialog.close();
  });
  dialog.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
  dialog.addEventListener("close", () => { editing = null; hooks.onEditorClose(); });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (saving || !editing) return;
    const current = editing;
    setSaving(true);
    try {
      const result = await hooks.saveText({...current,text:input.value});
      if (current.id.startsWith("handover-")) snapshot.handover.find(note => note.id === current.id).text = result.text;
      else snapshot.notes[current.id] = result.text;
      dialog.close();
      render();
      element.querySelector("#aw-completion-status").textContent = "保存済";
      element.querySelector('[data-overview-edit-text="' + current.id + '"]')?.focus({preventScroll:true});
    } catch (error) {
      dialog.querySelector("[data-overview-error]").textContent = error.message || "保存できませんでした。";
    } finally {
      setSaving(false);
      hooks.onEditorClose();
    }
  });

  function setSaving(value) {
    saving = value;
    element.querySelectorAll("input,button,textarea").forEach(control => control.disabled = value);
  }

  render();
  return {
    element, setSaving,
    isEditing: () => dialog.open,
    update(next) {snapshot = next; render();}
  };
};


(()=>{
 const root=document.getElementById('assignee-wizard');const data=JSON.parse(document.getElementById('aw-source').textContent);const removedTasks=new Set(["task-13","task-17","task-18","common-22"]);
 const hiddenTasks=new Set(['task-14','task-15','task-23','task-24','task-25']);
 const renamedTasks={'task-16':'２階 終了確認','common-21':'呈茶／客室案内'};
 const allTasks=data.tasks.filter(task=>!removedTasks.has(task.id)&&!hiddenTasks.has(task.id));
 const checkoutNames={'task-23':'備品・化粧水補充','task-24':'冷蔵庫霜取り','clean-21':'リネン室'};
 const checkoutTasks=data.tasks.map(task=>task.id.startsWith('floor-')&&task.id.endsWith('-41')
  ? {...task,group:'パントリー掃除'}:{...task});
 function taskName(task,labels,date){
  return (businessSchedule?.modes[date]==='checkout' ? checkoutNames[task.id] : undefined)
   ||renamedTasks[task.id]||labels[task.id]
   ||(task.id.startsWith('floor-') ? (Number(task.id.split('-')[1])-12)+'階' : task.name);
 }
 let tasks=allTasks;const empty=()=>Object.fromEntries(tasks.map(t=>[t.id,{main:'ーー',sub:'ーー'}]));
 const groups=['ミーティング前の業務','共通業務','リネン','ベッドメイク','客室点検','清掃業務','パントリー掃除'];
 const makeUnits=()=>groups.flatMap(group=>{
  const items=tasks.filter(task=>task.group===group);
  if(items[0]?.id.startsWith('floor-'))return [{name:group,group:'フロア別',items}];
  return items.map(task=>({name:task.name,group,items:[task]}));
 });
 let units=makeUnits();
 const shifts=['早出','遅出','中抜','9時出','午前休','午後休','フロント'];
 const frontIndex=shifts.length-1;
 const rosterForShift=index=>index===frontIndex?data.front:data.people;
 const emptyAttendance=()=>shifts.map(()=>[]);
 let activeShift=0;
 const unassignedValue='未割当';
 const isUnassigned=person=>!person||['ーー','－－','--',unassignedValue].includes(person);
 const personHTML=person=>person===unassignedValue?'<span class="aw-unassigned">未割当</span>':esc(person);
 const availablePeople=()=>['ーー',...data.people.filter(person=>state.attendance.slice(0,frontIndex).some(list=>list.includes(person)))];
 let target=null;
 let state={step:0,view:'start',date:null,draft:empty(),attendance:emptyAttendance(),saved:null};
 const esc=v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const wizardHeader=root.querySelector(':scope > .mh-wizard-header');
 const band=mountHubDateBand(wizardHeader,'出勤者');
 const main=root.querySelector('#aw-content');const date=band.querySelector('.mh-target-date');const status=root.querySelector('#aw-status');
 const headerTitle=root.querySelector('#aw-header-title');
 const pageName=band.querySelector('.mh-page-name');
 const headerActions=root.querySelector('#aw-header-actions');
 const returnDialog=root.querySelector('#aw-return-dialog');
 const attendanceImpact=root.querySelector('#aw-attendance-impact');
 const storageError=root.querySelector('[data-aw-storage-error]');
 let monitor=false;
 let session=Boolean(meetingConnection.registration());
 let today=meetingConnection.today();
 const records=Object.create(null);
 let homeError='';
 let homeRecord;
 let homeRequest;
 const progressCache=new Map();
 const progressRequests=new Map();
 const editReads=new Map();
 function readEdit(date){
  const identity=meetingConnection.registration()?.session;
  if(!identity||![meetingConnection.today(),businessSchedule?.tomorrow].includes(date))return meetingConnection.request('load',{date,scope:'edit'});
  const editPrefetch=editReads.get(date);
  if(editPrefetch?.date===date&&editPrefetch.identity===identity&&
     (editPrefetch.at===undefined||Date.now()-editPrefetch.at<15000)){
    return editPrefetch.promise.then(data=>structuredClone(data));
  }
  const entry={date,identity,preview:identity===editPrefetch?.identity?editPrefetch.preview:null};
  if(editReads.size>=3)editReads.delete(editReads.keys().next().value); editReads.set(date,entry);
  entry.promise=meetingConnection.request('load',{date,scope:'edit'}).then(data=>{
    entry.at=Date.now();
    entry.preview={at:entry.at,data};
    return data;
  }).catch(error=>{
   if(editReads.get(date)===entry)editReads.delete(date);
    throw error;
  });
  return entry.promise.then(data=>structuredClone(data));
 }
 function readProgress(date,reuse){
  const identity=meetingConnection.registration()?.session;
  const cached=progressCache.get(date);
  if(identity&&reuse&&cached?.identity===identity&&Date.now()-cached.at<15000)return Promise.resolve(structuredClone(cached.data));
  const running=progressRequests.get(date);
  if(identity&&running?.identity===identity)return running.promise.then(data=>structuredClone(data));
  const previous=cached&&cached.identity===identity?cached.data:null;
  const promise=meetingConnection.request('load',{date,scope:'progress',knownProgressRevision:previous?.progressRevision}).then(result=>{
   const data=result.unchanged&&previous?.progressRevision===result.progressRevision?previous:result;
   if(identity&&progressRequests.get(date)?.promise===promise){
    if(progressCache.size>=8)progressCache.delete(progressCache.keys().next().value);
    progressCache.set(date,{identity,at:Date.now(),data});
     progressTimes.set(date,new Date().toLocaleTimeString('ja-JP',{timeZone:'Asia/Tokyo',hour:'2-digit',minute:'2-digit'}));
     for(const band of document.querySelectorAll('.mh-date-band-main')){
       if(band.querySelector('.mh-target-date')?.dateTime===date)paintProgressTime(band,date);
     }
   }
   return data;
  }).finally(()=>{if(progressRequests.get(date)?.promise===promise)progressRequests.delete(date);});
  progressRequests.set(date,{identity,promise});
  return promise.then(data=>structuredClone(data));
 }
 const draftByDate=new Map();
 const failedWrites=new Set();
 const previewStorage=typeof window.openai?.setWidgetState==='function';
 const storedDays=new Map();
 let draftWrites=0;
 const pendingDays=new Set();
 let previewWrite=Promise.resolve();
 const draftDb=previewStorage?null:new Promise((resolve,reject)=>{
  const open=indexedDB.open('matsudaya-service-hub-meeting-v1',1);
  open.onupgradeneeded=()=>open.result.createObjectStore('assignments',{keyPath:'date'});
  open.onsuccess=()=>resolve(open.result);
  open.onerror=()=>reject(open.error);
  open.onblocked=()=>reject(new Error('下書きの保存先を開けませんでした。'));
 });
 function draftStorage(mode,operation){
  return draftDb.then(db=>new Promise((resolve,reject)=>{
   const transaction=db.transaction('assignments',mode);
   const request=operation(transaction.objectStore('assignments'));
   transaction.oncomplete=()=>resolve(request.result);
   transaction.onabort=()=>reject(transaction.error);
  }));
 }
 function restoreStoredDays(entries){
  if(!Array.isArray(entries))return;
  const currentDate=meetingConnection.today();
  for(const {date,draft} of entries){
   if(date>=currentDate && draft && !pendingDays.has(date)) draftByDate.set(date,draft);
  }
 }
 const previewDays=snapshot=>snapshot?.privateContent?.assignmentDays;
 if(previewStorage)window.addEventListener('openai:set_globals',event=>{
  restoreStoredDays(previewDays(event.detail?.globals?.widgetState));
 });
 const draftsReady=previewStorage?Promise.resolve().then(()=>restoreStoredDays(previewDays(window.openai.widgetState))):
  new Promise(resolve=>{
   const timeout=setTimeout(()=>resolve(false),1800);
   const activeDates=IDBKeyRange.lowerBound(meetingConnection.today());
   draftStorage('readonly',store=>store.getAll(activeDates)).then(entries=>{
    clearTimeout(timeout);
    resolve(entries);
   },()=>{clearTimeout(timeout);resolve(false);});
  }).then(entries=>{
   deviceStorageReady=Array.isArray(entries);
   restoreStoredDays(entries);
  });
 let deviceStorageReady=false;
 function updateStorageNotice(){
  const failed=currentEntry==='assign'&&
    (state.date?failedWrites.has(state.date):failedWrites.size>0);
  storageError.hidden=!failed;
  storageError.textContent=failed?'端末に保存できませんでした。入力はこのページを開いている間は保持されます。':'';
 }
 function persistDate(date){
  const entry=structuredClone({date,draft:draftByDate.get(date)??null});
  pendingDays.add(date);
  let write;
  if(previewStorage){
   storedDays.set(date,entry);
   const snapshot={privateContent:{assignmentDays:[...storedDays.values()]}};
   write=previewWrite.catch(()=>{}).then(()=>window.openai.setWidgetState(snapshot));
   previewWrite=write;
  }else{
   write=deviceStorageReady
    ? draftStorage('readwrite',store=>entry.draft ? store.put(entry) : store.delete(date))
    : Promise.reject(new Error('端末保存が利用できません。'));
  }
  draftWrites++;
  void write.then(()=>{
   failedWrites.delete(date);
   updateStorageNotice();
  },()=>{
   failedWrites.add(date);
   updateStorageNotice();
  }).finally(()=>{draftWrites--});
 }
 let sendingAssignments=false, retryAssignment, pendingAssignment=false;
 const automatic=()=>state.view==='review'&&state.directReview&&!draftByDate.has(state.date);
 function assignmentNotice(message){
   state.autoNotice=message;
   const el=headerActions.querySelector('[data-auto-status]');
   if(el)el.textContent=message;
 }
 function scheduleAssignment(){
   if(!pendingAssignment){
     state.autoDay=meetingConnection.today();
     state.autoOwner=meetingConnection.registration()?.session;
   }
   pendingAssignment=true;
   assignmentNotice('保存中…');
   clearTimeout(retryAssignment);
   retryAssignment=setTimeout(flushAssignments,250);
 }
 async function flushAssignments(){
   if(sendingAssignments||!pendingAssignment)return;
   sendingAssignments=true;
   const date=state.date;
   try{
     while(pendingAssignment){
       if(state.autoDay!==meetingConnection.today()||state.autoOwner!==meetingConnection.registration()?.session)
         throw Error('日付またはログインが変わりました。再読み込みしてください。');
       const snapshot=inputSnapshot();
       const assignments=structuredClone(state.draft);
       const result=await request('save',{date,revision,assignments});
       revision=result.revision;
       savedInput=snapshot;
       homeRecord=undefined;
       entryView.delete('view');
       pendingAssignment=inputSnapshot()!==snapshot;
     }
     assignmentNotice('保存済');
   }catch(err){
     if(err.network||/保存未確認/.test(err.message)){
       assignmentNotice('未保存・自動再試行中');
       retryAssignment=setTimeout(flushAssignments,5000);
     }else{
       pendingAssignment=false;
       assignmentNotice('未保存');
       window.alert('担当を保存できませんでした。'+err.message);
     }
   }finally{
     sendingAssignments=false;
     if(!pendingAssignment)root.dispatchEvent(new Event('assignment-idle',{bubbles:true}));
   }
 }
 window.addEventListener('online',()=>{if(pendingAssignment)void flushAssignments();});
 function checkpointAssignment(){
  draftByDate.set(state.date,structuredClone({revision,step:state.step,view:state.view,directReview:state.directReview,assignments:state.draft}));
  persistDate(state.date);
 }
 function affectedAssignments(before,after,assignments){
  const nextPeople=new Set(after.slice(0,frontIndex).flat());
  const removed=new Set(before.slice(0,frontIndex).flat().filter(person=>!nextPeople.has(person)));
  return Object.entries(assignments).flatMap(([id,value])=>['main','sub']
    .filter(role=>removed.has(value[role])).map(role=>({id,role,person:value[role]})));
 }
 async function request(action,payload,expected){
  session=Boolean(meetingConnection.registration());
  try {
   if(action==='save'||action==='save-attendance'){
   editReads.delete(payload.date);
    const loaded=records[payload.date];
    if(!loaded || loaded.revision!==payload.revision) throw new Error('担当データを読み直してください。');
    const attendance=payload.attendance??loaded.attendance;
    const assignments=structuredClone({...loaded.assignments,...payload.assignments});
    if(action==='save-attendance'){
     for(const {id,role} of affectedAssignments(loaded.attendance,attendance,assignments)) assignments[id][role]=unassignedValue;
    }
    const sheetAssignments=Object.fromEntries(Object.entries(assignments).map(([id,{main,sub}])=>[
     id,{main:isUnassigned(main)?'ーー':main,sub:isUnassigned(sub)?'ーー':sub}
    ]));
    const existingShifts=[...attendance.slice(0,4),attendance[frontIndex]];
    const halfDay=attendance.slice(4,frontIndex);
    if(halfDay.some(names=>names.length)&&!Array.isArray(loaded.halfDay)){
      throw new Error('半日休に対応した出勤者データを読み直してください。');
    }
    const result=await meetingConnection.request('save',{date:payload.date,revision:payload.revision,
      attendance:existingShifts,halfDay,assignments:sheetAssignments,attendanceOpenedOn:payload.attendanceOpenedOn});
    if(action==='save') draftByDate.delete(payload.date);
    else {
     const checkpoint=draftByDate.get(payload.date);
     if(checkpoint?.revision===payload.revision){
      const adjusted=structuredClone(checkpoint.assignments);
      for(const {id,role} of affectedAssignments(loaded.attendance,attendance,adjusted)) adjusted[id][role]=unassignedValue;
      draftByDate.set(payload.date,{...checkpoint,revision:result.revision,assignments:adjusted});
     }
    }
    Object.assign(loaded,{attendance,halfDay,assignments,revision:result.revision});
   editReads.delete(payload.date);
    progressCache.delete(payload.date);
    progressRequests.delete(payload.date);
    homeRequest=undefined;
    if(!document.hidden && !document.querySelector('.mh-home').hidden)root.dispatchEvent(new Event('mh-update-home',{bubbles:true}));
    persistDate(payload.date);
    return result;
   }
   const result=action==='load'&&payload.scope==='progress'
    ? await readProgress(payload.date,payload.reuse)
    : action==='load'&&payload.scope==='edit' ? await readEdit(payload.date)
    : await meetingConnection.request(action,payload,expected);
   if(['text','completion'].includes(action)){
   editReads.delete(payload.date);
    progressCache.delete(payload.date);
    progressRequests.delete(payload.date);
   }
   if(action!=='load')return result;
   const normalized=normalizeLoaded(result);
   if(payload.scope!=='progress') records[payload.date]=normalized;
   return normalized;
  } finally {
   session=Boolean(meetingConnection.registration());
  }
 }
 function renderSignIn(){
  main.textContent='ログインが必要です。';pagesConnection.signedOut();
 }
 let busy=false;
 function finishBusy(){
  main.inert=headerActions.inert=false;
  busy=false;
  queueMicrotask(()=>{if(!busy)root.dispatchEvent(new Event('assignment-idle',{bubbles:true}));});
 }
 let revision=null;
 let savedInput='';
 let completionWrites=0;
 let completionVersion=0;
 let refreshingList=false;
 let overviewUI=null;
 const progressInterval=15000;
 let progressTimer;
 let nextProgressAt=0;
 let discardAction;
 const inputSnapshot=()=>JSON.stringify([state.attendance,state.draft]);
 function hasUncheckpointedInput(){
  const checkpoint=currentEntry==='assign'&&draftByDate.get(state.date);
  return checkpoint && checkpoint.revision===revision
   ? JSON.stringify(state.draft)!==JSON.stringify(checkpoint.assignments)
   : inputSnapshot()!==savedInput;
 }
 const homeButton='<button type="button" data-action="home">トップへ戻る</button>';
 function confirmDiscard(text, action){
  discardAction=action;
  returnDialog.querySelector('p').textContent=text;
  returnDialog.showModal();
 }
 function returnHome(savedPickerDate){
  state={step:0,view:'start',date:null,draft:empty(),attendance:emptyAttendance(),saved:null,savedPickerDate};
  savedInput='';
  revision=null;
  target=null;
  activeShift=0;
  scheduleProgressRead();
  render();
  main.querySelector('[data-start]')?.focus();
 }
 function showError(error){
  finishBusy();
  if(!session){
    root.dataset.layout='';
    renderSignIn();
  }
  else render();
  const alert=document.createElement('p');
  alert.className='aw-error';
  alert.setAttribute('role','alert');
  alert.textContent=error?.message||'通信に失敗しました。再度お試しください。';
  (main.querySelector('.aw-edit-body')??main).prepend(alert);
 }
 function normalizeLoaded(result){
  const attendance=[...result.attendance.slice(0,4),...(result.halfDay??[[],[]]),result.attendance[4]];
  return {...result,attendance,attendanceRegistered:attendance.some(list=>list.length>0)};
 }
 async function connect(date,intent='assign'){
  clearTimeout(progressTimer);
  busy=true;
  render();
  try {
    if(businessSchedule?.today!==availableDates()[0])await loadBusinessSchedule();
    if(intent!=='view')await draftsReady;
  } catch(error) {showError(error);return;}
  root.dataset.day=date>availableDates()[0]?'tomorrow':'today';
  const allowed = businessSchedule.tasks[date];
  const checkout=businessSchedule.modes[date]==='checkout';
  tasks = (checkout?checkoutTasks:allTasks).filter(task=>!allowed || allowed.includes(task.id));
  if(checkout)tasks=tasks.map(task=>task.id.startsWith('task-')?{...task,group:'ミーティング前の業務'}:task);
  const scope=intent==='view'?'progress':monitor?undefined:'edit';
  const cached=scope==='edit'?editReads.get(date):scope==='progress'?progressCache.get(date):null;
  const preview=scope==='edit'?cached?.preview:cached;
  const identity=meetingConnection.registration()?.session;
  const canPreview=identity && cached?.identity===identity && preview?.at && Date.now()-preview.at<300000;
  function display(result,previewOnly=false){
    if(!previewOnly && (intent==='assign'||intent==='edit') && !result.attendanceRegistered && root.closest('[data-screen]').hidden===false) {
      finishBusy();
      openEntry('attendance','attendance',date);
      return;
    }
    if(intent!=='view'){
      data.people=result.people;
      data.front=result.front;
    }
    tasks.forEach(task=>{
      const label=taskName(task,result.labels,date);
      task.name=task.id.startsWith('floor-')?label+' '+task.group:label;
    });
    units=makeUnits();
    revision=result.revision;
    const view=intent==='view'?'view':intent==='attendance'?'attendance':!result.attendanceRegistered?'attendance-required':intent==='edit'?'review':'wizard';
    state={date,step:0,view,directReview:intent==='edit',attendance:intent==='view'?result.attendance:uniqueAttendance(result.attendance),attendanceAtLoad:structuredClone(result.attendance),attendanceRegistered:result.attendanceRegistered,draft:structuredClone(result.assignments),labels:result.labels,completion:Object.fromEntries(Object.entries(result.completion??{}).filter(([id])=>tasks.some(task=>task.id===id))),notes:result.notes??{},handover:result.handover??[]};
    state.attendanceDraftWarning=result.attendanceDraftWarning;
    if(view==='attendance'){
      state.autoAttendance=result.autoAttendance;
      state.reviewEntries=result.reviewEntries||[];
      state.attendanceDraftExcluded=[];
    }
    if(view==='attendance')state.attendanceOpenedOn=businessSchedule.today;
    target=null;
    activeShift=0;
    if(intent==='view'){
      state.progressDay=businessSchedule.today;
      state.followToday=date===state.progressDay;
      state.saved={date,assignments:structuredClone(state.draft)};
      nextProgressAt=Date.now()+progressInterval;
    }
    savedInput=inputSnapshot();
    const checkpoint=result.attendanceRegistered&&(intent==='assign'||intent==='edit')?draftByDate.get(date):null;
    if(checkpoint && checkpoint.revision===revision&&checkpoint.step<units.length){
      Object.assign(state,{step:checkpoint.step,view:checkpoint.view,directReview:checkpoint.directReview,draft:structuredClone(checkpoint.assignments)});
    }
    if(previewOnly){
      busy=false;
      render();
      main.inert=headerActions.inert=true;
      headerActions.textContent='最新データを確認中…';
      return;
    }
    finishBusy();
    render();
    if(view==='attendance'&&!state.attendanceRegistered&&date>availableDates()[0]){
      void loadAttendanceDraft(state,false);
    }
    scheduleProgressRead();
    return true;
  }
  if(canPreview && scope==='edit' && Date.now()-preview.at>=15000){
    // Never allow edits against a stale revision. Restore live state before awaiting I/O.
    const saved={state,target,activeShift,revision,savedInput,tasks,units,people:data.people,front:data.front};
    try{
      tasks=tasks.map(t=>({...t}));
      display(normalizeLoaded(structuredClone(preview.data)),true);
    }catch{busy=true;render();}
    finally{
      ({state,target,activeShift,revision,savedInput,tasks,units}=saved);
      data.people=saved.people;data.front=saved.front;busy=true;
    }
  }
  if(canPreview && scope==='progress' && Date.now()-preview.at>=15000){
    display(normalizeLoaded(structuredClone(preview.data)));
    nextProgressAt=0;
    scheduleProgressRead();
    return true;
  }
  return request('load',{date,scope,reuse:intent==='view'}).then(result=>display(result)).catch(error=>{
    showError(error);
    if(error.network && intent==='view'){
      const retry=main.querySelector('.aw-error');
      if(retry)retry.dataset.retryProgress=date;
    }
    scheduleProgressRead();
  });
 }
 async function loadAttendanceDraft(entry,refresh){
  const before=inputSnapshot();
  entry.attendanceDraftLoading=true;
  render();
  try {
    const draft=await meetingConnection.request('getDraftAttendance',{date:entry.date,refresh,revision});
    if(state!==entry || (entry.attendanceRegistered&&!refresh))return;
    if(inputSnapshot()!==before){
      entry.attendanceDraftMessage='入力中の内容を保持しました。下書きを使う場合は再読込してください。';
      return;
    }
    if(draft.status!=='draft'){
      const messages={
        registered:'別の端末で出勤者が登録されました。画面を開き直してください。',
        waiting:'日付を切り替え中です。少し待ってから再読込してください。'
      };
      entry.attendanceDraftMessage=messages[draft.status]||
        '下書きを取得できませんでした。再読込または手入力ができます。';
      return;
    }
    entry.attendance=uniqueAttendance(shifts.map((label,index)=>index<frontIndex
      ? (draft.attendance[label] ?? (index===0 ? draft.attendance['早番'] : null) ?? []).filter(person=>data.people.includes(person))
      : entry.attendance[index]));
    entry.attendanceDraft=draft;
    entry.attendanceDraftExcluded=[];
    entry.attendanceDraftMessage='';
  } catch {
    if(state===entry)entry.attendanceDraftMessage='シフト表を読み込めませんでした。再読込または手入力ができます。';
  } finally {
    entry.attendanceDraftLoading=false;
    if(state===entry && !busy)render();
  }
 }
 function pendingAttendanceDraftReviews(){
  return (state.attendanceDraft?.entries??state.reviewEntries??[]).filter(({person,review})=>
    review &&
    !state.attendance.slice(0,frontIndex).some(group=>group.includes(person)) &&
    !state.attendanceDraftExcluded.includes(person));
 }
 function startSaving(){
  busy=true;
  for(const el of [main,headerActions])el.inert=true;
  const submit=main.querySelector('[data-action="save"],[data-action="save-attendance"]');
  if(submit)submit.textContent='保存中…';
 }
 function save(){
  if(busy)return;
  const assignments=structuredClone(state.draft);
  tasks.forEach(task=>keepPrimaryOnly(assignments[task.id]));
  for(const id of removedTasks)delete assignments[id];
  const payload={date:state.date,revision,assignments};
  startSaving();

  request('save',payload).then(()=>{
    finishBusy();
    returnHome(payload.date);
  }).catch(showError);
 }
 function openEntry(name, intent, date=state.date){
  root.dispatchEvent(new CustomEvent('assignment-entry',{bubbles:true,detail:{name,date,intent}}));
 }
 function saveAttendance(){
  if(busy||state.attendanceDraftLoading)return;
  if(state.attendanceOpenedOn!==meetingConnection.today()){
    showError(new Error('日付が変わりました。出勤者画面を開き直してください。'));
    return;
  }
  if(pendingAttendanceDraftReviews().length)return;
  if(state.attendanceDraft&&!state.attendance.slice(0,frontIndex).some(group=>group.length)){
    showError(new Error('登録する出勤者を選択してください。'));
    return;
  }
  const payload={date:state.date,revision,attendance:state.attendance,attendanceOpenedOn:state.attendanceOpenedOn};
  startSaving();

  request('save-attendance',payload).then(()=>{
    finishBusy();
    returnHome(payload.date);
  }).catch(showError);
 }
 function table(list,editable,assignments=state.saved?.assignments,floors=false,heading=floors?'階':'業務',completion=null){
  return `<table${completion?' class="aw-with-completion"':''}><thead><tr><th scope="col">${esc(heading)}</th><th scope="col">主担当</th><th scope="col">副担当</th>${completion?'<th scope="col">完了</th>':''}</tr></thead><tbody>${list.map(t=>{const v=(editable?state.draft:assignments)[t.id];return `<tr${completion?.[t.id]?' class="aw-completion-done"':''}><th scope="row">${esc(floors?t.name.split(' ')[0]:t.name)}</th>${['main','sub'].map(role=>{
   const person=role==='main'&&isUnassigned(v[role])?unassignedValue:v[role];
   return `<td>${editable?`<button type="button" data-review-task="${t.id}" data-review-role="${role}" aria-label="${esc(t.name)}の${roleName(role)} ${esc(person)}">${personHTML(person)}</button>`:personHTML(person)}</td>`;
  }).join('')}${completion?completionCell(t,completion):''}</tr>`;}).join('')}</tbody></table>`;
 }
 function completionCell(task,values){
  if(!Object.hasOwn(values,task.id))return '<td class="aw-completion">—</td>';
  return `<td class="aw-completion"><label><input type="checkbox" data-completion="${task.id}" aria-label="${esc(task.name)}の完了"${values[task.id]?' checked':''}></label></td>`;
 }
 function completionCount(){
  return progressCountText(tasks, state.view === 'view' ? state.saved.assignments : state.draft, state.completion);
 }
 let completionTail=Promise.resolve();
 const uncertain=new Set();
 // Only IDs, booleans and salted fingerprints go into the progress outbox.
 const progressPrefix='mh-progress-trial-v1:';
 const stamp=document.createElement('small');
 stamp.style.cssText='display:block;font-size:13px;padding:3px 10px;text-align:right;background:#eef5ef;color:#244838';
 stamp.hidden=true;
 const digestProgress=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
   new TextEncoder().encode(JSON.stringify(data)))),b=>b.toString(16).padStart(2,'0')).join('');
 let syncing=false, progressWarning='';
 stamp.setAttribute('role','status');
 stamp.addEventListener('click',()=>{
   for(const key of progressKeys()){
     const raw=localStorage.getItem(key);
     if(!raw)continue;
     const e=JSON.parse(raw);
     if(e.day===meetingConnection.today())continue;
     const task=tasks.find(t=>t.id===e.id);
     if(window.confirm(e.date+' '+(task?.name||e.id)+' '+(e.checked?'完了':'解除')+' は未確認です。台帳を確認のうえ、端末の未送信記録を破棄しますか？'))clearProgress({key,raw});
   }
   void recoverProgress();
 });
 function progressKeys(){return Object.keys(localStorage).filter(k=>k.startsWith(progressPrefix));}
 function showSync(){
   const hub=document.querySelector('#matsudaya-service-hub');
   const pane=hub.querySelector('.mh-main');
   const slot=progressScreenActive && main.querySelector('.ap-save-slot');
   const container=slot||pane;
   if(stamp.parentElement!==container)container.append(stamp);
   stamp.style.position=slot?'static':'fixed';
   stamp.style.right='12px';stamp.style.bottom='10px';stamp.style.zIndex='4';
   stamp.style.maxWidth=slot?'100%':'90vw';
   let n=0;
   try{n=progressKeys().length;}catch{progressWarning='端末保存を利用できません';}
   stamp.textContent=[progressWarning,n?'進捗 未確認 '+n+'件':''].filter(Boolean).join(' ｜ ');
   stamp.hidden=!stamp.textContent || (!!completionWrites&&!progressWarning&&n<=completionWrites);
   stamp.style.display=stamp.hidden?'none':'block';
   stamp.style.background=n||progressWarning?'#fff2ce':'#eef5ef';
 }
 async function stageProgress(date,id,checked,expected){
   const session=meetingConnection.registration()?.session;
   if(!session)throw Error('再ログインしてください。');
   const key=progressPrefix+date+':'+id;
   const entry={date,id,checked,day:expected.day,previous:expected.previous,nonce:crypto.randomUUID()};
   if(expected.worker)entry.workerProof=await digestProgress([session,entry.nonce,expected.worker]);
   entry.proof=await digestProgress([session,entry,expected.assignment,expected.label]);
   const raw=JSON.stringify(entry);
   if(meetingConnection.identity()!==expected.owner)throw Error('ログインが変わりました。');
   localStorage.setItem(key,raw);
   showSync();
   return {key,raw};
 }
 function clearProgress({key,raw}){
   if(localStorage.getItem(key)===raw)localStorage.removeItem(key);
   showSync();
 }
 async function recoverProgress(){
   if(document.hidden||window.navigator?.onLine===false||syncing||completionWrites||busy||!meetingConnection.registration())return;
   syncing=true;
   try{
     const owner=meetingConnection.identity(), day=meetingConnection.today();
     const byDay=new Map();
     for(const key of progressKeys()){
       const raw=localStorage.getItem(key);
       if(!raw)continue;
       const {proof,...entry}=JSON.parse(raw);
       const {date,id,checked,previous}=entry;
       if(entry.day!==day||date<day){
         progressWarning='前日分あり・自動送信停止（タップで確認）';
         continue;
       }
       if(!byDay.has(date))byDay.set(date,await meetingConnection.request('load',{date,scope:'progress'}));
       const latest=byDay.get(date);
       const assignment=latest.assignments?.[id],label=latest.labels?.[id];
       let worker;
       if(entry.workerProof){
         const names=[...latest.attendance.slice(0,4),...(latest.halfDay??[])].flat();
         for(const name of names){
           if(await digestProgress([meetingConnection.registration()?.session,entry.nonce,name])===entry.workerProof){worker=name;break;}
         }
         if(!worker){progressWarning='出勤者が変更されました。進捗を確認してください';continue;}
       }
       if(worker && latest.completion[id]===true && assignment?.main===worker){
         clearProgress({key,raw});uncertain.delete(date+':'+id);nextProgressAt=0;scheduleProgressRead();continue;
       }
       const signature=await digestProgress([meetingConnection.registration()?.session,entry,assignment,label]);
       if(completionWrites||busy||owner!==meetingConnection.identity()||day!==meetingConnection.today())return;
       if(localStorage.getItem(key)!==raw)continue;
       if(signature!==proof||typeof latest.completion?.[id]!=='boolean'){
         progressWarning='担当・ログイン変更あり。進捗を確認してください';continue;
       }
       if(latest.completion[id]!==checked){
         if(latest.completion[id]!==previous)continue;
         const task=completionTail.then(()=>{
           if(localStorage.getItem(key)!==raw)return {};
           return request('completion',{date,id,checked,worker},{previous,assignment,label,owner,day,created:0});
         });
         completionTail=task.catch(()=>{});
         const result=await task;
         if(result.checked!==checked)continue;
       }
       if(localStorage.getItem(key)!==raw)continue;
       uncertain.delete(date+':'+id);
       if(state.date===date && state.view==='view' && !completionWrites){
         const status=main.querySelector('#aw-completion-status');
         if(status&&!uncertain.size)status.textContent='保存済';
         for(const input of main.querySelectorAll('[data-completion]'))if(input.dataset.completion===id)input.removeAttribute('aria-invalid');
       }
       clearProgress({key,raw});
       nextProgressAt=0;
       scheduleProgressRead();
       if(!document.querySelector('.mh-home').hidden)root.dispatchEvent(new Event('mh-update-home',{bubbles:true}));
     }
     if(!progressKeys().length)progressWarning='';
   }catch(e){progressWarning=e.network?'進捗 再接続中':'進捗の保存を確認してください';}
   finally{syncing=false;showSync();}
 }
 window.addEventListener('mh-reconnected',recoverProgress);
 window.setInterval(recoverProgress,15000);
 setTimeout(recoverProgress,1500);

 window.addEventListener('beforeunload',event=>{
  if(pendingAssignment||completionWrites||busy&&main.querySelector('[data-action="save"],[data-action="save-attendance"]')){
   event.preventDefault();event.returnValue='';
  }
 });
 function pickCompletionWorker(id){
  const task=tasks.find(t=>t.id===id);
  const people=[...new Set(state.attendance.slice(0,frontIndex).flat())].filter(name=>!isUnassigned(name.trim()));
  const dialog=document.createElement('dialog');
  dialog.className='aw-worker-picker';
  dialog.setAttribute('aria-labelledby','aw-worker-title');
  dialog.innerHTML='<div><h3 id="aw-worker-title"></h3><button type="button">閉じる</button></div><section></section>';
  dialog.querySelector('h3').textContent=(task?.name||'業務')+'の担当者を選択';
  dialog.querySelector('button').onclick=()=>dialog.close();
  const choices=dialog.querySelector('section');
  if(!people.length)choices.textContent='先に出勤者を登録してください。';
  let selected;
  for(const name of people){
   const button=document.createElement('button');
   button.type='button';
   button.textContent=name;
   button.onclick=()=>{selected=name;dialog.close();};
   choices.append(button);
  }
  root.append(dialog);
  return new Promise(resolve=>{
   dialog.onclose=()=>{dialog.remove();resolve(selected);scheduleProgressRead();};
   dialog.showModal();
  });
 }
 async function changeCompletion(box){
  const current=state;
  const id=box.dataset.completion;
  const note=main.querySelector('#aw-completion-status');
  const previous=current.completion[id];
  let worker;
  if(box.checked&&!hasProgressAssignee(current.draft[id])){
    box.checked=previous;
    completionVersion++;
    worker=await pickCompletionWorker(id);
    if(!worker||state!==current||!box.isConnected)return;
    box.checked=true;
  }
  if(current.date<meetingConnection.today()){
    box.checked=previous;
    note.textContent='日付が変わりました。最新の一覧を確認してください。';
    nextProgressAt=0;scheduleProgressRead();return;
  }
  box.disabled=true;
  completionWrites++;
  const ui=overviewUI;
  ui?.element.querySelectorAll('[data-overview-day],[data-overview-action],[data-overview-edit-text]').forEach(el=>el.disabled=true);
  completionVersion++;
  const checked=box.checked;
  const item=box.closest('[data-completion-item]')??box.closest('tr');
  const token=current.date+':'+id;
  const priorTeam=current.draft[id];
  const names=item.querySelector('.ap-names');
  const oldNames=names?.innerHTML;
  function setTeam(team){
    current.draft[id]=team;
    current.saved.assignments[id]={...team};
    savedInput=inputSnapshot();
  }
  if(worker){
    setTeam({...priorTeam,main:worker});
    if(names)names.textContent=worker;
  }
  current.completion[id]=checked;
  item.classList.toggle('aw-completion-done',checked);
  main.querySelector('#aw-completion-count').textContent=completionCount();
  delete note.dataset.readError;
  note.textContent='保存中… '+completionWrites+'件';
  try {
   const expected={previous,owner:meetingConnection.identity(),day:meetingConnection.today(),
     assignment:priorTeam,worker,label:current.labels[id],created:Date.now()};
   const staged=stageProgress(current.date,id,checked,expected).catch(()=>{
     progressWarning='端末保存不可・保存完了まで閉じないでください';showSync();return null;
   });
   const work=completionTail.then(async()=>{
    if(expected.day!==meetingConnection.today()||!expected.owner||expected.owner!==meetingConnection.identity())
      throw Error('日付またはログイン状態が変わりました。');
    try{
      const record=await staged;
      try{
        if(record && window.navigator?.onLine===false)throw Object.assign(Error('未送信'),{network:true});
        const receipt=await request('completion',{date:current.date,id,checked,worker},expected);
        if(receipt.checked!==checked || (worker && receipt.worker!==worker))throw Error('完了状態を確認してください。');
        if(record)clearProgress(record);
        return receipt;
      }catch(error){
        if(record && !error.network)clearProgress(record);
        throw error;
      }
    }finally{
      progressCache.delete(current.date);
      progressRequests.delete(current.date);
    }
   });
   completionTail=work.catch(()=>{});
   const result=await work;
   uncertain.delete(token);
   box.removeAttribute('aria-invalid');
    if(worker){
      delete records[current.date];
      if(homeRecord?.date===current.date)homeRecord=undefined;
    }
    current.completion[id]=result.checked;
    if(current!==state||!box.isConnected)return;
    box.checked=result.checked;
    (box.closest('[data-completion-item]')??box.closest('tr')).classList.toggle('aw-completion-done',result.checked);
    main.querySelector('#aw-completion-count').textContent=completionCount();

  }catch(error){
   current.completion[id]=previous;
   if(worker&&current===state){
     setTeam(priorTeam);
     if(names)names.innerHTML=oldNames;
   }
   uncertain.add(token);
   nextProgressAt=0;
   if(current!==state||!box.isConnected)return;
   item.classList.toggle('aw-completion-done',previous);
   main.querySelector('#aw-completion-count').textContent=completionCount();
   box.setAttribute('aria-invalid','true');
    box.checked=previous;
    note.textContent=error.message||'保存できませんでした。';
  }finally{
    completionWrites--;
    showSync();
    box.disabled=false;
   if(current===state&&box.isConnected){
    note.textContent=completionWrites?'保存中… '+completionWrites+'件':
     [...uncertain].some(k=>k.startsWith(current.date+':'))?'保存未確認・再確認してください':'保存済';
    if(!completionWrites)ui?.element.querySelectorAll('[data-overview-day],[data-overview-action],[data-overview-edit-text]').forEach(el=>el.disabled=false);
   }
   if(!completionWrites){
     homeRequest=undefined;
     root.dispatchEvent(new Event('assignment-idle',{bubbles:true}));
     if(!document.hidden && !document.querySelector('.mh-home').hidden)root.dispatchEvent(new Event('mh-update-home',{bubbles:true}));
   }
    scheduleProgressRead();
  }
 }
 let progressScreenActive=false;
 function isProgressVisible(){
  return progressScreenActive&&!document.hidden;
 }
 function canRefreshProgress(){
  return isProgressVisible()&&session&&state.view==='view'&&!busy&&!refreshingList&&!completionWrites&&!overviewUI?.isEditing()&&!root.querySelector('.aw-worker-picker[open]');
 }
 function scheduleProgressRead(){
  clearTimeout(progressTimer);
  if(canRefreshProgress())progressTimer=setTimeout(refreshAssignmentList,Math.max(0,nextProgressAt-Date.now()));
 }
 async function refreshAssignmentList(){
  if(!canRefreshProgress())return;
  if(Date.now()<nextProgressAt){scheduleProgressRead();return;}
  nextProgressAt=Date.now()+progressInterval;
  const current=state;
  const version=completionVersion;
  refreshingList=true;
  try {
    if(current.progressDay!==meetingConnection.today()){
      await loadBusinessSchedule();
      if(!isProgressVisible()||current!==state||busy||completionWrites||overviewUI?.isEditing()||
         root.querySelector('.aw-worker-picker[open]')||version!==completionVersion)return;
      const schedule=businessSchedule;
      if(schedule?.today!==meetingConnection.today())throw Error('営業日を確認中です。');
      // Keep a selected future business day if it is still offered after rollover.
      const keep=!current.followToday && current.date===progressNextDay(schedule).date;
      await connect(keep?current.date:schedule.today,'view');
      return;
    }
    const result=await request('load',{date:current.date,scope:'progress'});
    if(!isProgressVisible()||current!==state||state.view!=='view'||busy||completionWrites||overviewUI?.isEditing()||root.querySelector(".aw-worker-picker[open]")||version!==completionVersion)return;
    const note=main.querySelector('#aw-completion-status');
    if(note?.dataset.readError){note.textContent='';delete note.dataset.readError;}
    for(const key of uncertain){
      if(key.startsWith(current.date+':')){
        const id=key.slice(current.date.length+1);
        if(note)note.textContent='保存未確認・最新のチェックを確認してください';
        const input=main.querySelector('[data-completion="'+id+'"]');
        if(input)input.setAttribute('aria-invalid','true');
      }
    }
    const completion=Object.fromEntries(Object.entries(result.completion??{}).filter(([id])=>tasks.some(task=>task.id===id)));
    if(JSON.stringify([result.labels,result.assignments,completion,result.attendance,result.notes,result.handover])===
       JSON.stringify([current.labels,current.draft,current.completion,current.attendance,current.notes,current.handover]))return;
    const scrollTop=main.querySelector('.aw-edit-body').scrollTop;
    const focused=document.activeElement;
    const focusKey=focused?.dataset.completion;
    const focusAction=focused?.dataset.action;
    tasks.forEach(task=>{
      const label=taskName(task,result.labels,current.date);
      task.name=task.id.startsWith('floor-')?label+' '+task.group:label;
    });
    units=makeUnits();
    current.labels=result.labels;
    current.attendance=result.attendance;
    current.notes=result.notes;
    current.handover=result.handover;
    current.draft=result.assignments;
    current.saved={date:current.date,assignments:structuredClone(result.assignments)};
    current.completion=completion;
    savedInput=inputSnapshot();
    render();
    main.querySelector('.aw-edit-body').scrollTop=scrollTop;
    const replacement=focusKey?root.querySelector(`[data-completion="${focusKey}"]`)
      :focusAction?headerActions.querySelector(`[data-action="${focusAction}"]`):null;
    replacement?.focus({preventScroll:true});
  }catch(error){
    if(isProgressVisible()&&current===state&&state.view==='view'&&version===completionVersion){
      const note=main.querySelector('#aw-completion-status');
      if(note){note.dataset.readError='1';note.textContent=error.network?'再接続中…':error.message||'最新の一覧を取得できませんでした。';}
    }
  }finally{
    refreshingList=false;
    scheduleProgressRead();
  }
 }
 function keepPrimaryOnly(assignment){
  if(assignment.main===assignment.sub&&assignment.main!==unassignedValue)assignment.sub='ーー';
 }
 function assignPerson(task,role,person){
  const assignment=state.draft[task];
  assignment[role]=person;
  keepPrimaryOnly(assignment);
 }
 const roleName=role=>role==='main'?'主担当':'副担当';
 function personList(task,role,label){
  return `<section class="aw-person-panel" data-role="${role}" aria-label="${esc(label)}"><h4 aria-live="polite">${esc(label)}${state.draft[task.id][role]===unassignedValue?`　${personHTML(unassignedValue)}`:''}</h4><div class="aw-names">${availablePeople().map(person=>{
    const selected=state.draft[task.id][role]===person;
    const shiftIndex=state.attendance.slice(0,frontIndex).findIndex(list=>list.includes(person));
    const shift=shiftIndex>=0?`<small class="aw-person-shift">${esc(shifts[shiftIndex])}</small>`:'';
    return `<button type="button" data-person="${esc(person)}" data-task="${task.id}" data-role="${role}" aria-pressed="${selected}">${esc(person)}${shift}</button>`;
  }).join('')}</div></section>`;
 }
 function assignmentControls(unit){
  if(unit.items.length===1){
    const [task]=unit.items;
    return ['main','sub'].map(role=>personList(task,role,roleName(role))).join('');
  }
  if(!unit.items.some(task=>task.id===target?.id))target={id:unit.items[0].id,role:'main'};
  const active=unit.items.find(task=>task.id===target.id);
  const floor=task=>task.name.split(' ')[0];
  const rows=unit.items.map(task=>`<tr data-active="${task.id===target.id}"><th scope="row">${floor(task)}</th>${['main','sub'].map(role=>{
    const selected=task.id===target.id&&role===target.role;
    return `<td><button type="button" data-slot="${task.id}" data-role="${role}" aria-label="${floor(task)}の${roleName(role)} ${esc(state.draft[task.id][role])}" aria-pressed="${selected}">${personHTML(state.draft[task.id][role])}</button></td>`;
  }).join('')}</tr>`).join('');
  return `<table class="aw-floor-table" data-role="${target.role}"><thead><tr><th>階</th><th data-role="main">主担当</th><th data-role="sub">副担当</th></tr></thead><tbody>${rows}</tbody></table>${personList(active,target.role,floor(active)+'の'+roleName(target.role)+'を選択中')}`;
 }
 function stepMarkers(){
  return `<span class="aw-progress" aria-hidden="true">${units.map((_,index)=>{
    const position=index===state.step?'current':index<state.step?'past':'ahead';
    return `<span class="aw-dot" data-position="${position}"></span>`;
  }).join('')}</span>`;
 }
 function overviewDates(){
  const now=Date.now();
  return [-86400000,0,86400000].map(offset=>tokyoDate.format(now+offset).replaceAll('/','-'));
 }
 function renderOverview(){
  const schedule=businessSchedule;
  const dates=schedule?[schedule.previous,schedule.today,progressNextDay(schedule).date]:overviewDates();
  const snapshot={date:state.date,dates,schedule,tasks,assignments:state.draft,completion:state.completion,attendance:state.attendance,notes:state.notes,handover:state.handover};
  if(overviewUI&&main.contains(overviewUI.element)){overviewUI.update(snapshot);return;}
  overviewUI=window.mountAssignmentOverview(main,snapshot,{
    onDate:day=>{
      if(completionWrites)return;
      if(state.progressDay!==meetingConnection.today()){nextProgressAt=0;scheduleProgressRead();return;}
      connect(day,'view');
    },
    onEdit:()=>{if(!completionWrites)openEntry('assign','edit');},
    onEditorClose:scheduleProgressRead,
    saveText:async payload=>{
      const current=state;
      completionVersion++;
      const result=await request('text',payload);
      if(payload.id.startsWith('handover-'))current.handover.find(note=>note.id===payload.id).text=result.text;
      else current.notes[payload.id]=result.text;
      return result;
    }
  });
  showSync();
 }
 function renderBoard(){
  const assignments=state.saved?.assignments ?? state.draft;
  const ordinary=tasks.filter(t=>!t.id.startsWith('floor-'));
  const section=(group,list,floors=false)=>`<section><h4>${esc(group)}</h4>${table(list,false,assignments,floors)}</section>`;
  main.innerHTML=`<h3 class="aw-board-title">担当一覧</h3>
    <div class="aw-board-layout"><div class="aw-board-groups">${[...new Set(ordinary.map(t=>t.group))].map(g=>section(g,ordinary.filter(t=>t.group===g))).join('')}</div>
    <h4 class="aw-floor-title">フロア別の準備担当</h4>
    <div class="aw-board-floors">${units.filter(u=>u.items.length>1).map(u=>section(u.name,u.items,true)).join('')}</div></div>`;
 }
 const tokyoDate=new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'});
 function availableDates(){return [meetingConnection.today()];}
 let businessSchedule=null;
 const scheduleCacheMs=3*60*1000;
 let scheduleRead;
 function loadBusinessSchedule(){
  const date=meetingConnection.today();
  const identity=meetingConnection.registration()?.session;
  if(identity&&scheduleRead?.date===date&&scheduleRead.identity===identity&&
     (scheduleRead.loadedAt===undefined||Date.now()-scheduleRead.loadedAt<scheduleCacheMs)){
   return scheduleRead.promise;
  }
  const entry={date,identity};
  scheduleRead=entry;
  entry.promise=request('schedule',{}).then(schedule=>{
   if(scheduleRead===entry){
    businessSchedule=schedule;
    today=schedule.today;
    if(schedule.today===date&&identity)entry.loadedAt=Date.now();
    else scheduleRead=undefined;
   }
  }).catch(error=>{
   if(scheduleRead===entry)scheduleRead=undefined;
   throw error;
  });
  return entry.promise;
 }
 function renderStart(){
  if(businessSchedule?.today!==availableDates()[0]){
    main.innerHTML='<p role="status">営業日を確認しています…</p>';
    loadBusinessSchedule().then(()=>{if(state.view==='start')render();}).catch(error=>{
      if(!session){renderSignIn();return;}
      main.innerHTML='<p class="aw-schedule-message" role="alert"></p><button type="button">再試行</button>';
      main.firstElementChild.textContent=error.message;
      main.lastElementChild.addEventListener('click',renderStart);
    });
    return;
  }
  const schedule=businessSchedule;
  const plannedReopening=schedule.reopening>schedule.tomorrow;
  if(!monitor && !document.hidden && !root.closest('[data-screen]').hidden &&
     (currentEntry==='attendance'||currentEntry==='assign') && meetingConnection.registration()){
   void readEdit(schedule.today).catch(()=>{});
   if(schedule.modes[schedule.tomorrow]!=='closed')void readEdit(schedule.tomorrow).catch(()=>{});
  }
  const days=[
    {label:'本日',day:'today',date:schedule.today},
    {label:'明日',day:'tomorrow',date:schedule.tomorrow}
  ];
  const assign=[days[0],days[1]];
  if(plannedReopening){
   const reopening={label:reopeningLabel(schedule),day:'tomorrow',date:schedule.reopening};
   if(schedule.modes[schedule.tomorrow]==='closed')assign[1]=reopening;
   else assign.push(reopening);
  }
  const section=(intent,title,options)=>`<section data-aw-entry="${intent}" aria-label="${title}の日付選択"><div class="aw-start-options">${options.map(({label,day,date})=>{
    const mode=schedule.modes[date];
    const note=mode==='closed'?'休館日・業務なし':mode==='checkout'?(intent==='assign'?'休館日・朝の業務あり':'朝の業務あり'):(plannedReopening&&date===schedule.reopening)||mode==='reopen'?'営業再開日':'';
    const display=new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',month:'numeric',day:'numeric',weekday:'short'}).format(new Date(date+'T12:00:00+09:00'));
    return `<button type="button" data-start="${date}" data-start-day="${day}" data-intent="${intent}" aria-label="${title}、${label} ${date.replaceAll('-','/')}" ${intent!=='view'&&mode==='closed'?'disabled':''}><strong>${label}</strong><span>${display}</span>${note?`<small>${note}</small>`:''}</button>`;
  }).join('')}</div></section>`;
  const entry=currentEntry==='attendance'?section('attendance','出勤者',assign):section('assign','担当割り',assign);
  const saved=state.savedPickerDate;
  const isAttendance=currentEntry==='attendance';
  const message=saved?`<div class="aw-actions aw-picker-result"><span class="aw-attendance-status" role="status">${saved===schedule.today?'本日':saved===schedule.reopening?reopeningLabel(schedule):'明日'}の${isAttendance?'出勤者':'担当割り'}を保存しました</span>
    <button type="button" data-action="${isAttendance?'assign-entry':'saved-progress-entry'}">${isAttendance?'担当割りへ':'担当・進捗へ'}</button></div>`:'';
  main.innerHTML=`<div class="aw-home" ${plannedReopening?'data-reopening':''}>${entry}</div>${message}`;
  if(!isAttendance){
   const buttons=main.querySelectorAll('[data-aw-entry="assign"] [data-start]');
   void draftsReady.then(()=>{
    for(const button of buttons){
     if(!button.isConnected||!draftByDate.has(button.dataset.start))continue;
     const label=document.createElement('small');
     label.textContent='入力途中';
     button.append(label);
     button.setAttribute('aria-label',button.getAttribute('aria-label')+'、入力途中');
    }
   });
  }
 }
 function otherServiceShift(person){
  if(activeShift===frontIndex)return -1;
  return state.attendance.findIndex((list,index)=>index<frontIndex&&index!==activeShift&&list.includes(person));
 }
 function renderAttendance(){
  const label=shifts[activeShift];
  const selected=state.attendance[activeShift];
  const roster=rosterForShift(activeShift);
  const draft=state.attendanceDraft;
  const draftAvailable=state.date>meetingConnection.today();
  const pendingReviews=pendingAttendanceDraftReviews();
  const changes=[];
  if(draft&&state.attendanceRegistered){
    for(const person of data.people){
      const before=state.attendanceAtLoad.slice(0,frontIndex).findIndex(group=>group.includes(person));
      const after=state.attendance.slice(0,frontIndex).findIndex(group=>group.includes(person));
      if(before!==after)changes.push(person+'　'+(before<0?'追加':shifts[before])+' → '+(after<0?'対象外':shifts[after]));
    }
  }
  const affected=draft&&state.attendanceRegistered?affectedAssignments(state.attendanceAtLoad,state.attendance,state.draft):[];
  const draftStatus=state.attendanceDraftLoading?'シフト表を確認中…':
    state.attendanceDraftMessage||(draft?'シフト表から読み込み済み・未確認　'+
      new Date(draft.readAt).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'}):'');
  if(draftAvailable||state.autoAttendance){
    headerTitle.innerHTML=`<span role="status">${esc(draftStatus||(state.autoAttendance?'自動登録済み'+(pendingReviews.length?'・要確認 '+pendingReviews.length+'名':''):state.attendanceRegistered?'登録済み':''))}</span>`;
    headerTitle.style.marginInlineEnd='auto';
    if(draftAvailable)headerActions.insertAdjacentHTML('afterbegin',`<button type="button" data-action="reload-attendance-draft" ${state.attendanceDraftLoading?'disabled':''}>シフト表から再読込</button>`);
  }
  main.innerHTML=`
    <div class="aw-edit-body" style="flex-direction:column">
    ${state.attendanceDraftWarning?'<p role="alert" style="color:#9a3018;font-weight:700">出勤者が未確認です</p>':''}
    ${draft&&state.attendanceRegistered?`<section aria-label="シフト表との差分"><h4>シフト表との差分</h4>
      ${changes.length?`<ul>${changes.map(change=>`<li>${esc(change)}</li>`).join('')}</ul>`:'<p>出勤区分の変更はありません。</p>'}
      ${affected.length?`<p>保存後に未割当となる業務</p><ul>${affected.map(({id,role,person})=>`<li>${esc(allTasks.find(task=>task.id===id)?.name??id)}・${esc(roleName(role))}　${esc(person)}</li>`).join('')}</ul>`:''}
    </section>`:''}
    ${pendingReviews.length?`<ul aria-label="要確認" style="background:#fff2c9;padding:8px 28px">
      ${pendingReviews.map(({person,marks,review})=>`<li><strong>${esc(person)} 要確認</strong>
        ${esc(review)}（上段 ${esc(marks[0]||'—')} ／ 中段 ${esc(marks[1]||'—')} ／ 下段 ${esc(marks[2]||'—')}）
        <button type="button" data-exclude-attendance="${esc(person)}">登録対象外</button>
      </li>`).join('')}
    </ul>`:''}
    <div class="aw-attendance">
      <div class="aw-shifts" aria-label="勤務区分">${shifts.slice(0,frontIndex).map((name,index)=>`
        <button type="button" data-shift="${index}" aria-pressed="${activeShift===index}"><strong>${name}</strong><span>${state.attendance[index].length}/${rosterForShift(index).length} 名</span></button>
      `).join('')}</div>
      <section class="aw-person-panel"><h4>${label}の出勤者</h4><div class="aw-names">${roster.map((person,index)=>{
        const checked=selected.includes(person);
        const other=otherServiceShift(person);
        const disabled=other>=0;
        const detail=disabled?`<small>${shifts[other]}</small>`:'';
        return `<button type="button" data-attendee="${index}" aria-pressed="${checked}" ${disabled?'disabled':''}>${esc(person)}${detail}</button>`;
      }).join('')}</div></section>
    </div></div>
    <div class="aw-attendance-footer">
      <button type="button" data-action="assign-entry" ${!state.attendanceRegistered||inputSnapshot()!==savedInput?'disabled':''}>担当割りへ</button>
      <button type="button" class="aw-primary" data-action="save-attendance" ${state.attendanceDraftLoading||pendingReviews.length?'disabled':''}>出勤者を保存</button></div>`;
 }
 function render(){
  const board=monitor;
  root.dataset.mode=board?'board':'input';
  root.toggleAttribute('data-date-picker',!board&&state.view==='start'&&(currentEntry==='attendance'||currentEntry==='assign'));
  root.dataset.layout=!board&&state.date?'tablet':'';
  headerTitle.textContent='';
  headerTitle.style.marginInlineEnd='';
  headerActions.textContent='';
  status.hidden=!board;
  updateStorageNotice();
  pageName.textContent=board?'担当一覧':currentEntry==='attendance'?'出勤者':currentEntry==='view'?'担当・進捗':'担当割り';
  setHubDate(date,(board?state.saved?.date:null)??state.date??today);
  wizardHeader.hidden=false;
  if(busy){main.innerHTML='<p role="status">処理中です…</p>';return;}
  if(board){


    status.textContent='閲覧専用';
    renderBoard();
    return;
  }
  if(state.view==='start'){renderStart();return;}
  if(state.view==='view'){
    root.dataset.mode='overview';
    root.dataset.layout='';
    wizardHeader.hidden=true;
    renderOverview();
    return;
  }
  if(state.view==='attendance-required'){
    headerActions.innerHTML=homeButton;
    main.innerHTML='<div class="aw-attendance-required"><p>この日の出勤者を登録してください。</p><button type="button" class="aw-primary" data-action="attendance-entry">出勤者の登録へ</button></div>';
    return;
  }
  if(state.view==='attendance'){
    headerActions.innerHTML=homeButton;
    renderAttendance();
    return;
  }
  const draftButton=draftByDate.has(state.date)?'<button type="button" data-action="discard-draft">下書きを破棄</button>':'';
  if(state.view==='wizard'){
    const unit=units[state.step];
    headerTitle.innerHTML=`<h3>${esc(unit.name)}</h3><span class="aw-step" aria-live="polite">${esc(unit.group)} <strong class="aw-step-count">${state.step+1} / ${units.length}</strong></span>`;
    headerActions.innerHTML=homeButton+draftButton+'<button type="button" data-action="review">一覧で確認・修正</button>';
    main.innerHTML=`<div class="aw-edit-body"><div class="aw-floor-grid">${assignmentControls(unit)}</div></div><div class="aw-footer"><button type="button" data-action="back">前へ</button>${stepMarkers()}<button type="button" class="aw-primary" data-action="next">${state.step===units.length-1?'決定して一覧へ':'決定して次へ'}</button></div>`;
    return;
  }
  const saved=state.view==='saved';
  const readOnly=saved||state.view==='view';
  const assignments=readOnly?state.saved.assignments:state.draft;
  const unassigned=tasks.filter(task=>isUnassigned(assignments[task.id].main)).length;
  headerTitle.innerHTML=`<h3>${saved?'確定後の担当表':'担当一覧'}</h3><span class="aw-step">${readOnly?'保存済みの担当':'確認・修正'}</span>`;
  headerActions.innerHTML=(automatic()?'<span role="status" data-auto-status>'+esc(state.autoNotice||'自動保存')+'</span>':'')+homeButton+draftButton+(readOnly?'<button type="button" data-action="edit">一覧を修正</button>':state.directReview?'':'<button type="button" data-action="resume">担当選択に戻る</button>');
  const reviewSection=group=>{
    const list=tasks.filter(task=>task.group===group);
    const floors=list[0]?.id.startsWith('floor-');
    return `<section class="aw-section" aria-label="${esc(group)}">${table(list,!readOnly,assignments,floors,group,state.view==='view'?state.completion:null)}</section>`;
  };
  const summary=state.view==='view'?`<strong id="aw-completion-count" aria-live="polite">${completionCount()}</strong>　<span id="aw-completion-status" role="status"></span>`:`${tasks.length}業務　／　主担当未割当 ${unassigned}件`;
  main.innerHTML=`<div class="aw-edit-body">${saved?'<div class="aw-saved"><strong>スプレッドシートに保存しました</strong></div>':''}<p>${summary}</p><div class="aw-review">${[[groups[0],groups[5],groups[1]],groups.slice(2,5).concat('パントリー掃除').filter(group=>tasks.some(task=>task.group===group))].map(gs=>`<div>${gs.map(reviewSection).join('')}</div>`).join('')}</div></div><div class="aw-attendance-footer" ${automatic()?'hidden':''}>${readOnly||automatic()?'':'<button type="button" class="aw-primary" data-action="save">担当を確定</button>'}</div>`;
 }
 root.addEventListener('click',e=>{
  const excluded=e.target.closest('[data-exclude-attendance]');
  if(excluded&&state.view==='attendance'&&(state.attendanceDraft||state.reviewEntries?.length)){
    state.attendanceDraftExcluded.push(excluded.dataset.excludeAttendance);
    render();
    return;
  }
  if(e.target.closest('[data-action="reload-attendance-draft"]')&&state.view==='attendance'&&!state.attendanceDraftLoading){
    if(inputSnapshot()===savedInput||window.confirm('シフト表から読み直し、この画面の未保存の入力を入れ替えますか？')){
      void loadAttendanceDraft(state,true);
    }
    return;
  }
  const start=e.target.closest('[data-start]');
  if(start&&state.view==='start'&&!busy){
    const chosen=start.dataset.start;
    const intent=start.dataset.intent;
    if(businessSchedule?.today!==availableDates()[0]){renderStart();return;}
    connect(chosen,intent);
    return;
  }
  const shift=e.target.closest('[data-shift]');
  if(shift&&state.view==='attendance'){
    activeShift=Number(shift.dataset.shift);
    render();
    root.querySelector('[data-shift][aria-pressed=true]')?.focus();
    return;
  }
  const attendee=e.target.closest('[data-attendee]');
  if(attendee&&state.view==='attendance'){
    const index=Number(attendee.dataset.attendee);
    const person=rosterForShift(activeShift)[index];
    const list=state.attendance[activeShift];
    if(list.includes(person))state.attendance[activeShift]=list.filter(name=>name!==person);
    else if(otherServiceShift(person)<0)list.push(person);
    render();
    root.querySelector(`[data-attendee="${index}"]`)?.focus();
    return;
  }
  const review=e.target.closest('[data-review-task]');
  if(review){
   const task=tasks.find(item=>item.id===review.dataset.reviewTask);
   const role=review.dataset.reviewRole;
   const selector='[data-review-task="'+task.id+'"][data-review-role="'+role+'"]';
   const picker=root.querySelector('#aw-demo-names');
   picker.querySelector('h3').textContent=task.name+'の'+roleName(role);
   picker.querySelector('[data-review-options]').innerHTML=personList(task,role,roleName(role));
   picker.querySelectorAll('[data-person]').forEach(button=>{
    button.addEventListener('click',event=>{
     event.stopPropagation();
     const scroll=main.querySelector('.aw-edit-body').scrollTop;
     const before=inputSnapshot();
     assignPerson(task.id,role,button.dataset.person);
     picker.close();
     if(automatic()){
       if(before!==inputSnapshot())scheduleAssignment();
     }else checkpointAssignment();
     render();
     main.querySelector('.aw-edit-body').scrollTop=scroll;
     main.querySelector(selector)?.focus({preventScroll:true});
    });
   });
   picker.showModal();
   return;
  }
  if(e.target.closest('[data-review-close]')){root.querySelector('#aw-demo-names').close();return;}
  const slot=e.target.closest('[data-slot]');
  if(slot){
    const {slot:id,role}=slot.dataset;
    target={id,role};
    render();
    root.querySelector(`[data-slot="${id}"][data-role="${role}"]`)?.focus();
    return;
  }
  const choice=e.target.closest('[data-person]');
  if(choice){
    const {task,role,person}=choice.dataset;
    assignPerson(task,role,person);
    render();
    root.querySelector(`[data-task="${task}"][data-role="${role}"][aria-pressed=true]`)?.focus();
    return;
  }
  const a=e.target.closest('[data-action]')?.dataset.action;
  if(!a||busy||pendingAssignment)return;
  if(a==='home'){
    if(!hasUncheckpointedInput())returnHome();
    else confirmDiscard('未保存の変更を破棄してトップへ戻りますか？',returnHome);
    return;
  }
  if(a==='discard-draft'){
    const date=state.date;
    confirmDiscard('この日の下書きを破棄して、日付選択へ戻りますか？',()=>{
      draftByDate.delete(date);
      persistDate(date);
      returnHome();
    });
    return;
  }
  if(a==='cancel-home'||a==='discard-home'){
    const action=discardAction;
    discardAction=undefined;
    returnDialog.close();
    if(a==='discard-home')action?.();
    return;
  }
  if(a==='edit'&&state.view==='view'){
    if(!completionWrites)openEntry('assign','edit');
    return;
  }
  if(a==='assign-entry'||a==='attendance-entry'){
    openEntry(a==='assign-entry'?'assign':'attendance',undefined,state.date??state.savedPickerDate);
    return;
  }
  if(a==='saved-progress-entry'&&state.savedPickerDate){
    openEntry('progress',undefined,state.savedPickerDate);
    return;
  }
  if(a==='save-attendance'&&state.view==='attendance'){
    if(state.attendanceDraftLoading)return;
    const affected=affectedAssignments(state.attendanceAtLoad,state.attendance,state.draft);
    if(!affected.length){saveAttendance();return;}
    attendanceImpact.querySelector('[data-attendance-impact]').innerHTML=affected.map(({id,role,person})=>{
      const task=allTasks.find(item=>item.id===id);
      return `<li>${esc(task?.name??id)}・${roleName(role)}　${esc(person)}</li>`;
    }).join('');
    attendanceImpact.showModal();
    return;
  }
  if(a==='cancel-attendance'||a==='confirm-attendance'){
    attendanceImpact.close();
    if(a==='confirm-attendance')saveAttendance();
    return;
  }
  if(a==='back'){
    if(state.step>0)state.step--;
    else {
      if(!hasUncheckpointedInput())returnHome();
      else confirmDiscard('入力中の担当割りを破棄して日付選択へ戻りますか？',returnHome);
      return;
    }
  }
  if(a==='next'||a==='review'){
    if(a==='next'&&state.step<units.length-1)state.step++;
    else {state.view='review';state.directReview=a==='review'&&inputSnapshot()===savedInput&&!draftByDate.has(state.date);}
    if(!automatic())checkpointAssignment();
    render();
    return;
  }
  if(a==='edit'){state.view='review';state.directReview=true;}
  if(a==='resume')state.view='wizard';
  if(a==='save'){save();return;}
  render();
 });
 root.addEventListener('change',e=>{
  if(e.target.matches('[data-completion]')&&state.view==='view'){
    changeCompletion(e.target);
    return;
  }
  if(!e.target.matches('[data-edit]'))return;
  const {id,edit:role}=e.target.dataset;
  const scrollTop=main.querySelector('.aw-edit-body').scrollTop;
  assignPerson(id,role,e.target.value);
  render();
  main.querySelector('.aw-edit-body').scrollTop=scrollTop;
  root.querySelector(`[data-id="${id}"][data-edit="${role}"]`)?.focus({preventScroll:true});
 });
 function uniqueAttendance(attendance=emptyAttendance()){
  const assigned=new Set();
  return attendance.map((list,index)=>index===frontIndex?list:list.filter(person=>{
    if(assigned.has(person))return false;
    assigned.add(person);
    return true;
  }));
 }
 let currentEntry='';
 window.addEventListener('mh-reconnected',()=>{
   for(const [date,entry] of editReads)if(entry.at!==undefined)editReads.delete(date);
   for(const cached of progressCache.values())cached.at=0;
   if(scheduleRead?.loadedAt)scheduleRead=undefined;
   if(busy || completionWrites || root.closest('[data-screen]').hidden)return;
   const retry=main.querySelector('[data-retry-progress]');
   if(retry && isProgressVisible()){void connect(retry.dataset.retryProgress,'view');return;}
   if(state.view==='view'){nextProgressAt=0;scheduleProgressRead();}
   else if(state.view==='start')render();
 });
 document.addEventListener('visibilitychange',()=>{
  if(document.hidden)nextProgressAt=0;
  scheduleProgressRead();
 });
 const entryView=new Map();
 function rememberView(){
  if(currentEntry)entryView.set(currentEntry,{state,target,activeShift,revision,savedInput,tasks,units});
 }
 root.demoWorkflow={
  draftsReady,
  holdUpdate(){
   if(busy||syncing||pendingAssignment||sendingAssignments||completionWrites||draftWrites||failedWrites.size||progressKeys().length)return true;
   const edited=(v,snapshot)=>['attendance','wizard','review'].includes(v.view)&&
     JSON.stringify([v.attendance,v.draft])!==snapshot;
   if(edited(state,savedInput)&&hasUncheckpointedInput())return true;
   for(const [key,v] of entryView)if(key!==currentEntry&&edited(v.state,v.savedInput)&&
     (key!=='assign'||!draftByDate.has(v.state.date)||JSON.stringify(v.state.draft)!==JSON.stringify(draftByDate.get(v.state.date).assignments)))return true;
   return false;
  },
  isBusy:()=>busy||pendingAssignment||completionWrites>0,
  canResumeProgress:()=>completionWrites>0 && currentEntry==='view' && state.view==='view',
  setProgressScreenActive(active){
   if(progressScreenActive===active)return;
   progressScreenActive=active;showSync();
   if(!active)nextProgressAt=0;
   scheduleProgressRead();
  },
  open(intent,shortcut,requestedDate,requestedIntent){
   if(busy||completionWrites)return;
   today=meetingConnection.today();
   if(intent==='view'){
    if(currentEntry==='view'&&state.view==='view'&&state.date===(requestedDate||today)){
      void refreshAssignmentList();
      return;
    }
    if(currentEntry!=='view'){rememberView();currentEntry='view';}
    connect(requestedDate||today,'view');
    return;
   }
   const selectDate=!shortcut&&!requestedDate;
   if(intent!==currentEntry){
    rememberView();
    currentEntry=intent;
    const previous=entryView.get(intent);
    if(previous&&!requestedDate&&(!previous.state.date||previous.revision===records[previous.state.date]?.revision)){
     ({state,target,activeShift,revision,savedInput,tasks,units}=previous);
     root.dataset.day=state.date>today?'tomorrow':'today';
     render();
    }else returnHome();
   }
   if(selectDate){
    const editing=intent==='attendance'?state.view==='attendance':['wizard','review'].includes(state.view);
    if(editing&&hasUncheckpointedInput()){
     const subject=intent==='attendance'?'出勤者':'担当割り';
     confirmDiscard('未保存の'+subject+'の変更を破棄して、日付選択に戻りますか？',returnHome);
    }else if(state.view!=='start')returnHome();
    return;
   }
   if(requestedDate){connect(requestedDate,requestedIntent||intent);return;}
   if(!shortcut)return;
   const editing=['attendance','wizard','review'].includes(state.view);
   if(shortcut==='attendance'&&state.date===today&&editing){
    state.view='attendance';
    render();
    return;
   }
   const proceed=()=>connect(today,shortcut==='assign'?'assign':'attendance');
   if(editing&&inputSnapshot()!==savedInput){
    confirmDiscard('入力中の変更を破棄して、今日の入力画面を開きますか？',proceed);
   }else proceed();
  },
  async saveHomeHandover(id,text,previous,date){
   if(homeRecord?.date!==date||date!==meetingConnection.today()) throw new Error('本日の申し送りを読み直してください。');
   const result=await request('text',{date,id,text,previous});
   homeRequest=undefined;
   const note=homeRecord?.date===date&&homeRecord.data.handover.find(note=>note.id===id);
   if(note)note.text=result.text;
   return result;
  },
  showSync,
  async refreshHome(){
   const date=meetingConnection.today();
   if(homeRequest?.date===date)return homeRequest.promise;
   const work={date};
   homeRequest=work;
   work.promise=(async()=>{
    try {
    const [data]=await Promise.all([request("load",{date,scope:"progress",reuse:true}),loadBusinessSchedule()]);

    if(date!==meetingConnection.today()||homeRequest!==work)return;
    homeRecord={date,data};
    homeError='';
    } catch(error) {
    if(homeRequest!==work)return;
    if(!session)homeRecord=undefined;
    homeError=error.network?'再接続中です。出勤者と進捗は未更新です。':error.message || 'ミーティングシートを読み込めませんでした。';
    } finally {
     if(homeRequest===work)homeRequest=undefined;
    }
   })();
   return work.promise;
  },
  homeData(){
   const homeDate=meetingConnection.today();
   const {attendance,handover,completion,labels,assignments,attendanceDraftWarning}=(homeRecord?.date===homeDate?homeRecord.data:null)??{
    attendance:emptyAttendance(),handover:[],completion:{},labels:{}
   };
   const allowed=businessSchedule?.tasks[homeDate];
   const available=businessSchedule?.modes[homeDate]==='checkout'?checkoutTasks:allTasks;
   const tracked=available.filter(({id})=>{
    if(!Object.hasOwn(completion,id)||(allowed&&!allowed.includes(id)))return false;
    return hasProgressAssignee(assignments?.[id]);
   });
   const remaining=tracked.filter(({id})=>!completion[id]).map(task=>{
    const label=taskName(task,labels,homeDate);
    return task.id.startsWith('floor-')?label+' '+task.group:label;
   });
   return {
    error:homeError,
    attendanceDraftWarning,
    noAssignments:!!assignments && businessSchedule?.modes[homeDate]!=='closed' &&
      available.some(t=>(!allowed||allowed.includes(t.id))&&Object.hasOwn(completion,t.id)) &&
      tracked.length===0,
    date:homeDate,
    attendance:shifts.slice(0,frontIndex).map((label,index)=>[label,attendance[index].join('、')]),
    handover:handover.map(({id,text})=>({id,text})),
    completion:{done:tracked.length-remaining.length,total:tracked.length,remaining}
   };
  }
 };
})();

function createRoomInspection(root, openInspection) {
  const run = (method, edit) => pagesConnection.call(method === 'loadServiceHubTrial' ? 'load' : 'save', edit);
  const safe = value => String(value ?? '').replace(/[&<>"']/g, char =>
    ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[char]);
  let ready = false;
  let busy = false;
  let version;
  let date;
  let writeTail = Promise.resolve();
  const pendingChecks = new Map();
  const pendingFields = new Map();
  const inspectionBatches = new Map();
  let inspectionWrites = 0;
  const CHECK_BATCH_DELAY_MS = 350;
  function displayedRoom(room) {
    const visible = {...room};
    for (const [field, change] of pendingFields.get(room.number) || []) visible[field] = change.value;
    return visible;
  }
  const canSelectPost = room => room.checks?.length === 4 && room.checks.every((checked, index) =>
    pendingChecks.get(room.number + ':' + index)?.value ?? checked);

  const mapLayout = [
    [601, 602, 603, null, 605, null, null],
    [501, 502, 503, null, 505, null, null],
    [401, 402, 403, 404, 405, 406, null],
    [301, 302, 303, 304, 305, 306, 307],
    [201, 202, 203, null, 205, 207, 208],
    [101, 102, 103, null, 105, 107, 108]
  ];
  const floorRooms = mapLayout.slice().reverse().map(group => group.filter(Boolean).map(value => {
    const number = String(value);
    return { number, status: '未使用' };
  }));
  const stateLabels = { final: '最終完了', out: '出発済', inspected: '点検済', staying: '在室中', standby: '準備中', unused: '未使用' };
  let administratorView = false;
  const hasDeparted = room => room.departed ?? (room.status === '出発済');
  const hasArrived = room => room.arrived ?? (room.status === '滞在中');
  function roomState(room) {
    if (hasDeparted(room)) return room.pre && room.post ? 'final' : 'out';
    if (hasArrived(room)) return 'staying';
    if (room.pre) return 'inspected';
    return room.status === '未使用' ? 'unused' : 'standby';
  }
  const checklist = ['忘れ物・金庫', '茶器洗浄', '備品補充', 'クローゼット'];
  const staff = ['佐倉', '森下', '白石', '藤野', '水原', '小森'];
  const fields = {
    pre: { name: '事前点検', choices: staff },
    post: { name: '出発後確認', choices: staff },
    summary: { name: '摘要', choices: [] }
  };
  const floorOptions = ['all', ...floorRooms.map((_, index) => String(index + 1))];
  const needsPost = room => hasDeparted(room) && !room.post;
  function statusLabel(room) {
    const state = roomState(room);
    return `<span class="msd-tag msd-room-status" data-room-state="${state}">${stateLabels[state]}</span>`;
  }
  const earlyMark = room => room.early ? '<span class="msd-early" role="img" aria-label="アーリー" title="アーリー">E</span>' : '';
  const person = (name, needsAttention) => {
    if (name) return `<span class="msd-person">${safe(name)}</span>`;
    if (needsAttention) return '<span class="msd-tag msd-wait">未登録</span>';
    return '<span class="msd-missing">未登録</span>';
  };

  function guestDisplayName(name) {
    const value = String(name ?? '').trim();
    if (!value) return '';
    const roomLabel = /^(予備(?:部屋)?|緊急時用)\s*様?$/.exec(value);
    return roomLabel ? roomLabel[1] : value + ' 様';
  }

  function roomRow(room, selectedRoom) {
    if(quick.active())return quick.row(room.number,selectedRoom);
    const guest = guestDisplayName(room.guestName);
    const venue = String(room.venue ?? '').trim();
    const label = `${room.number}号室、${stateLabels[roomState(room)]}${room.early ? '、アーリー' : ''}${guest ? '、' + guest : ''}${room.guests ? '、人数 ' + room.guests : ''}、担当 ${room.assignee || '未登録'}${venue ? '、会場 ' + venue : ''}、事前点検 ${room.pre || '未登録'}、出発後確認 ${room.post || '未登録'}`;
    return `<li><button type="button" class="msd-row cursor-interaction" data-room="${room.number}" aria-label="${safe(label)}" aria-pressed="${room.number === selectedRoom}">
      <span class="msd-room-id"><span class="msd-number"><span class="msd-number-text">${room.number}</span>${earlyMark(room)}</span>${statusLabel(room)}</span>
      <span>${guest ? `<strong class="msd-person">${safe(guest)}</strong>${room.guests ? ` <span class="msd-missing">${safe(room.guests)}</span>` : ''}` : ''}
        <span class="msd-row-meta"><span class="msd-row-assignee">担当 ${safe(room.assignee || '—')}</span>${venue ? `<span class="msd-row-venue">会場 ${safe(venue)}</span>` : ''}</span></span>
      <span><span class="msd-mobile-label">事前点検</span>${person(room.pre, false)}</span>
      <span><span class="msd-mobile-label">出発後確認</span>${person(room.post, needsPost(room))}</span>
    </button></li>`;
  }

  function updateInspectionSteps(room) {
    const counter = details.querySelector('[data-step-count]');
    if (!counter) return;
    const count = (room.checks ?? []).filter((checked, index) =>
      pendingChecks.get(room.number + ':' + index)?.value ?? checked).length;
    counter.textContent = count + ' / 4';
    const visible = displayedRoom(room);
    for (const key of ['pre', 'post']) {
      const button = details.querySelector('[data-field="' + key + '"]');
      const locked = key === 'post' && !canSelectPost(room);
      button.disabled = locked;
      button.dataset.state = locked ? 'locked' : visible[key] ? 'done' : 'ready';
      button.lastElementChild.textContent = locked ? '残り' + (4 - count) + '項目'
        : (visible[key] ? '✓ ' + visible[key] : '担当者を選択') + '  ›';
    }
  }

  function detail(room) {
    const venue = String(room.venue ?? '').trim();
    const field = (key, value) => `<button class="msd-field cursor-interaction" type="button" data-field="${key}"${(key === 'summary' && !fields.summary.choices.length) || (key === 'post' && !canSelectPost(room)) ? ' disabled' : ''}>
      <span class="msd-meta">${fields[key].name}</span><span>${value}</span></button>`;
    const stayControls = administratorView ?
      `<label class="msd-stay-control"><input type="checkbox" data-arrival${hasArrived(room) ? ' checked' : ''}>到着</label>
       <label class="msd-stay-control"><input type="checkbox" data-departure${hasDeparted(room) ? ' checked' : ''}>出発</label>` : statusLabel(room);
    return `<div class="msd-detail-head"><h3>${room.number}号室${earlyMark(room)}</h3><div class="msd-detail-actions">${stayControls}</div></div>
      <p class="msd-room-meta"><span>担当 <strong>${safe(room.assignee || '—')}</strong></span>${venue ? `<span>会場 <strong>${safe(venue)}</strong></span>` : ''}${administratorView ? statusLabel(room) : ''}</p>
      <div class="msd-guest-info"><dl>
        <div><dt class="msd-meta">芳名</dt><dd class="msd-guest-name">${safe(guestDisplayName(room.guestName)) || '—'}</dd>
          <dd class="msd-meta">${String(room.reading ?? "").trim() ? safe(room.reading) : "&nbsp;"}</dd></div>
        <div><dt class="msd-meta">人数</dt><dd class="msd-guest-count">${safe(room.guests || '—')}</dd></div>
      </dl></div>
      <div class="msd-detail-section">
        ${field('summary', safe(room.summary || '—'))}
        <div class="msd-note"><div><span class="msd-meta">備考</span><p data-room-note-text></p></div><button type="button" class="mh-home-pencil" data-note-edit aria-label="備考を編集"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5 4 4M4 20l1-5L16 4a2.8 2.8 0 0 1 4 4L9 19z"/></svg></button></div>
      </div>
      <div class="msd-detail-section msd-steps">${field('pre', '')}<h4>点検項目 <span data-step-count></span></h4><ul class="msd-checks">
        ${checklist.map((item, index) => `<li><label class="msd-check cursor-interaction">
          <input type="checkbox" data-check="${index}"${room.checks?.[index] ? ' checked' : ''}>${item}</label></li>`).join('')}
      </ul>
      ${field('post', '')}</div>`;
  }

  root.innerHTML = `
        <section data-page-panel="inspection" aria-label="客室点検">
        <header class="mh-date-band" data-mh-page="客室点検"></header>
        <button type="button" class="msd-phone-back" hidden>‹ 客室一覧へ</button>
        <p data-room-sync role="status"></p><div class="msd-panes" hidden>
          <div class="msd-list" aria-label="客室一覧">
            <div class="msd-list-top">
              <div class="msd-floors" role="group" aria-label="表示する階">
                ${floorOptions.map(floor => `<button type="button" class="msd-floor cursor-interaction" data-floor="${floor}" aria-pressed="false">${floor === 'all' ? '全館' : floor + '階'}</button>`).join('')}
              </div>
              <span class="msd-context msd-count" role="status"></span>
            </div>
            <div class="msd-list-body"></div>
          </div>
          <div class="msd-detail" aria-label="選択した客室の詳細" aria-live="polite" aria-atomic="true"></div>
        </div>
        </section>
        <section data-page-panel="map" aria-label="全館状況" hidden>
          <header class="mh-date-band" data-mh-page="全館状況"></header>
          <div class="msd-map-stage"><div class="msd-map-layout">
            <div class="msd-map-actions">
              <p class="msd-map-time" role="status">取得時刻 —</p>
              <button type="button" class="msd-floor cursor-interaction" data-refresh-map>更新</button>
            </div>
            <div class="msd-map" aria-label="階別の客室配置"></div>
            <span class="msd-map-error" role="alert"></span>
          </div></div>
          <ul class="msd-map-legend" aria-label="客室状態の凡例">${['unused', 'standby', 'inspected', 'staying', 'out', 'final'].map(key => `<li><span aria-hidden="true" class="msd-map-swatch" data-room-state="${key}"></span>${stateLabels[key]}</li>`).join('')}</ul>
        </section>
    <dialog class="msd-picker" aria-labelledby="msd-picker-title">
      <div class="msd-picker-head"><h3 id="msd-picker-title"></h3><form method="dialog"><button type="submit">閉じる</button></form></div>
      <div class="msd-picker-choices"></div>
    </dialog>
    <dialog class="msd-picker msd-note-editor" aria-labelledby="msd-note-title">
      <form method="dialog">
        <h3 id="msd-note-title">備考を編集</h3>
        <textarea rows="4" aria-label="備考" maxlength="1000" autofocus></textarea><p data-room-note-error role="alert"></p>
        <div class="msd-note-actions"><button type="submit" value="cancel" class="mh-action">取消</button><button type="submit" value="save" class="mh-action mh-primary">保存</button></div>
      </form>
    </dialog>`;
  const floorButtons = root.querySelectorAll('[data-floor]');
  const count = root.querySelector('.msd-count');
  const list = root.querySelector('.msd-list-body');
  const details = root.querySelector('.msd-detail');
  const noteEditor = root.querySelector('.msd-note-editor');
  const noteInput = noteEditor.querySelector('textarea');
  const picker = root.querySelector('.msd-picker');
  const pickerTitle = root.querySelector('#msd-picker-title');
  const choices = root.querySelector('.msd-picker-choices');
  const allRooms = floorRooms.flat();
  const map = root.querySelector('.msd-map');
  const mapTime = root.querySelector('.msd-map-time');
  const mapError = root.querySelector('.msd-map-error');
  const mapClock = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const pagePanels = root.querySelectorAll('[data-page-panel]');
  let activeFloor;
  let selected;
  let editingField;

  let lastMapMarkup;
  function renderMap() {
    if (waitingDay) return;
    if (map.closest('[data-page-panel]').hidden || root.closest('[data-screen]').hidden) return;
    const markup = mapLayout.map((row, index) => `<div class="msd-map-line"><span class="msd-map-floor">${6 - index}階</span>${row.map(value => {
      if (!value) return '<span aria-hidden="true"></span>';
      const room = allRooms.find(item => Number(item.number) === value);
      const status = roomState(room);
      const surname = room.guestName?.split(/[ \u3000]+/)[0] || (room.summary === '予備部屋' ? '予備' : '');
      return `<button type="button" class="msd-map-tile cursor-interaction" data-map-room="${value}" data-room-state="${status}"${room.early ? ' data-map-early' : ''}
        aria-label="${value}号室、${stateLabels[status]}${room.early ? '、アーリー' : ''}${surname ? '、' + safe(surname) : ''}${room.guests ? '、人数 ' + safe(room.guests) : ''}、客室点検を開く">
        <strong>${value}</strong>${surname ? `<small>${safe(surname)}</small>` : ''}${room.guests ? `<small>${safe(room.guests)}</small>` : ''}</button>`;
    }).join('')}</div>`).join('');
    if (markup !== lastMapMarkup) {
      map.innerHTML = markup;
      lastMapMarkup = markup;
    }
  }

  const syncText = root.querySelector('[data-room-sync]');
  const retries = document.createElement('div');
  root.querySelector('.msd-panes').before(retries);
  syncText.addEventListener('click',()=>{if(failedEdits.size) retries.scrollIntoView({block:'center'});});
  const failedEdits = new Map();
  let pendingLoad;
  let polling = false;
  let pollError = '';
  let writeGeneration = 0;
  let lastRoomRead = 0;
  let fullRoomVersion;
  let lastFullRoomRead = 0;
  const FULL_ROOM_REFRESH_MS = 5 * 60 * 1000;
  function paintRoomTime(){
    const clock=root.querySelector('.mh-room-clock');
    if(!clock)return;
    clock.hidden=!lastRoomRead || !ready || date!==roomToday();
    clock.textContent=clock.hidden?'':'同期 '+mapClock.format(new Date(lastRoomRead));
  }
  function applySnapshot(snapshot) {
    requireCurrent(snapshot);
    if (snapshot.rooms.length !== allRooms.length || allRooms.some(room =>
      !snapshot.rooms.some(source => source.number === room.number))) {
      throw new Error('シートと画面の客室番号が一致しません。');
    }
    const changed = [];
    for (const incoming of snapshot.rooms) {
      const room = allRooms.find(item => item.number === incoming.number);
      if (Object.keys(incoming).some(key => JSON.stringify(incoming[key]) !== JSON.stringify(room[key]))) changed.push(room);
      Object.assign(room, incoming);
    }
    version = snapshot.version;
    fullRoomVersion = snapshot.version;
    lastFullRoomRead = Date.now();
    fields.summary.choices = snapshot.summaryChoices || [];
    fields.pre.choices = snapshot.inspectorChoices;
    fields.post.choices = snapshot.confirmationChoices;
    date = snapshot.date;
    ready = true;
    lastRoomRead = Date.now();
    paintRoomTime();
    void restoreDrafts();
    const redraw=waitingDay;
    releaseDay();
    if(quick.hasSession())for(const r of (redraw ? allRooms : changed))quick.rememberStay(date,r);
    for (const header of root.querySelectorAll('.mh-date-band')) {
      setHubDate(header.querySelector('.mh-target-date'), date);
      header.querySelector('.mh-weather')?.setAttribute('hidden', '');
    }
    if (redraw && quick.hasSession()) { /* releaseDay rebuilt both panels */ }
    else if (!selected) showFloor(activeFloor || '1', '105');
    else {
      for (const room of changed) {
        const button = list.querySelector('[data-room="' + room.number + '"]');
        if (!button) continue;
        const focused = document.activeElement === button;
        const row = button.closest('li');
        row.insertAdjacentHTML('beforebegin', roomRow(room, selected.number));
        if (focused) row.previousElementSibling.firstElementChild.focus({preventScroll:true});
        row.remove();
      }
      if (changed.includes(selected)) selectRoom(selected);
    }
    renderMap();
    mapTime.textContent = mapClock.format(new Date()) + ' 取得';
  }
  let roomRead;
  function readRoomSnapshot() {
    if (!roomRead) roomRead = run('loadServiceHubTrial').finally(() => { roomRead = null; });
    return roomRead;
  }
  function knownRoomVersion() {
    return ready && !offline && date === roomToday() && fullRoomVersion &&
      Date.now() - lastFullRoomRead < FULL_ROOM_REFRESH_MS
      ? {date, version:fullRoomVersion} : undefined;
  }
  function refreshMap(periodic = false) {
    if (busy || pendingChecks.size || inspectionWrites || pendingFields.size) return Promise.resolve();
    if (pendingLoad) return pendingLoad;
    if(checkDay()&&!savedLabel&&!failedEdits.size)paintStatus('客室データを読み込んでいます。','pending');
    const generation = writeGeneration;
    const wakeAtStart = lastWake;
    const known = periodic === true && !resumeNeeded && !failedEdits.size && !roomRead
      ? knownRoomVersion() : undefined;
    // Never share a version-only response with a writer expecting a full snapshot.
    const read = known ? run('loadServiceHubTrial', known) : readRoomSnapshot();
    pendingLoad = read.then(snapshot => {
      if (generation !== writeGeneration) {
        if (syncText.textContent === '客室データを読み込んでいます。') syncText.textContent = '';
        return false;
      }
      const recovered=offline;
      if (known && snapshot.unchanged) {
        if (!checkDay() || date !== known.date) return false;
        lastRoomRead = Date.now();
        paintRoomTime();
        mapTime.textContent = mapClock.format(new Date()) + ' 取得';
      } else {
        applySnapshot(snapshot);
        if (wakeAtStart === lastWake && !document.hidden) resumeNeeded=false;
      }
      connectionRestored();
      if(recovered) notifyHome();
      updateSaveStatus();
      mapError.textContent = '';
      return true;
    }).catch(error => {
      if(generation!==writeGeneration)return false;
      const message = error?.message || '客室データを取得できませんでした。';
      if(error?.accessDenied || !quick.hasSession()){
        if(waitingDay){panes.hidden=true;panes.inert=true;}
      }
      paintStatus(message+(quick.count()?' ｜ 端末に未送信 '+quick.count()+'項目':''),'error');
      mapError.textContent = message;
      if (retryRoomRead(error)) scheduleRead(error.retryAt);
      return false;
    }).finally(() => { pendingLoad = null; syncAfterWake(); });
    return pendingLoad;
  }

  const inspectionPanel = root.querySelector('[data-page-panel="inspection"]');
  const roomScreen = root.closest('[data-screen]');
  const appFrame = root.closest('#matsudaya-service-hub');
  const contentPane = root.closest('.mh-main');
  const roomBack = root.querySelector('.msd-phone-back');
  let roomListScroll = 0;
  function closePhoneRoomDetail(restorePosition = false) {
    inspectionPanel.removeAttribute('data-phone-detail');
    roomBack.hidden = true;
    if (restorePosition) {
      contentPane.scrollTop = roomListScroll;
      list.querySelector(`[data-room="${selected.number}"]`)?.focus({preventScroll:true});
    }
  }
  function openPhoneRoomDetail() {
    if (!appFrame.hasAttribute('data-phone')) return;
    roomListScroll = contentPane.scrollTop;
    inspectionPanel.setAttribute('data-phone-detail','');
    roomBack.hidden = false;
    contentPane.scrollTop = 0;
    roomBack.focus({preventScroll:true});
  }
  roomBack.addEventListener('click', () => closePhoneRoomDetail(true));
  appFrame.addEventListener('phone-layout-change', () => closePhoneRoomDetail());
  function canPollInspection() {
    return ready && !document.hidden && !roomScreen.hidden &&
      !busy && !pendingLoad && !pendingChecks.size && !inspectionWrites && !root.querySelector('dialog[open]');
  }

 async function pollInspection() {
    if (polling || pendingLoad || reconnectTimer!==undefined || document.hidden || roomScreen.hidden) return;
    if(!checkDay()){void refreshMap();return;}
    if(!canPollInspection())return;
    const generation = writeGeneration;
    polling = true;
    try {
      const known = knownRoomVersion();
      const snapshot = await (roomRead ?? run('loadServiceHubTrial', known));
      if (generation !== writeGeneration || !canPollInspection()) return;
      if(!checkDay()){resumeNeeded=true;return;}
      if (!snapshot.unchanged) {
        requireCurrent(snapshot);
        const sameRooms = snapshot.date === date &&
          JSON.stringify(snapshot.summaryChoices || []) === JSON.stringify(fields.summary.choices) &&
          JSON.stringify(snapshot.inspectorChoices) === JSON.stringify(fields.pre.choices) &&
          JSON.stringify(snapshot.confirmationChoices) === JSON.stringify(fields.post.choices) &&
          snapshot.rooms.length === allRooms.length && snapshot.rooms.every(incoming => {
            const room = allRooms.find(item => item.number === incoming.number);
            return room && Object.keys(incoming).every(key => JSON.stringify(incoming[key]) === JSON.stringify(room[key]));
          });
        if (sameRooms) {
          version = fullRoomVersion = snapshot.version;
          lastFullRoomRead = Date.now();
        }
        else applySnapshot(snapshot);
      }
      lastRoomRead = Date.now();
      paintRoomTime();
      savedLabel='';
      mapTime.textContent=mapClock.format(new Date())+' 取得';
      mapError.textContent='';
      if (offline || !pollError || syncText.textContent === pollError) {
        connectionRestored();
        updateSaveStatus();
      }
      pollError = '';
    } catch (error) {
      if (generation === writeGeneration && canPollInspection() && !syncText.textContent.includes('保存未確認')) {
        pollError = error?.message || '客室データを更新できませんでした。次の自動更新で再試行します。';
        mapError.textContent=pollError; paintStatus(pollError,'error');
        if (retryRoomRead(error)) scheduleRead();
      }
    } finally {
      polling = false; syncAfterWake();
    }
  }
  window.setInterval(pollInspection, 30000);

  // Trial: the server still checks its version under lock. Only rebase after a
  // fresh read proves that the stay and the fields involved are unchanged.
  const roomIdentity = room => JSON.stringify([room.guestName,room.reading,room.guests,room.summary]);
  const fieldLabel = {summary:'摘要',inspection:'点検',pre:'事前点検',note:'備考',arrived:'到着',departed:'出発'};
  const journalPrefix = 'mh-room-outbox-trial-v1:';
  const journalWrites = new Map();
  const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
  let resumeNeeded = false;
  let reconnectTimer, readFailures=0, wakeWriter, offline=false;
  const backoff=n=>[1000,2000,4000,8000,15000,30000][Math.min(n,5)];
  const connectionError=e=>!e?.accessDenied && (e?.network || /通信状況/.test(e?.message) ||
    ['TimeoutError','AbortError'].includes(e?.name));
  // Read retries are independent of the write/reconciliation policy.
  const retryRoomRead=e=>!e?.accessDenied && !e?.auth &&
    (connectionError(e) || /客室データの処理に失敗|客室データを取得できませんでした/.test(e?.message));
  function connectionRestored() {
    clearTimeout(reconnectTimer);
    reconnectTimer=undefined;
    readFailures=0;
    offline=false;
    mapError.textContent='';
  }
  function scheduleRead(retryAt=0) {
    offline=true;
    lastRoomRead=0;
    updateSaveStatus();
    if(!waitingDay)mapError.textContent=syncText.textContent;
    if (reconnectTimer!==undefined || document.hidden) return;
    reconnectTimer=setTimeout(()=>{
      reconnectTimer=undefined;
      if (document.hidden) return;
      if (!quick.count() && roomScreen.hidden && document.querySelector('.mh-home')?.hidden) return;
      if (busy || inspectionWrites || pendingFields.size || pendingChecks.size || pendingLoad || polling || root.querySelector('dialog[open]')) {
        scheduleRead(); return;
      }
      void refreshMap();
    },Math.max(backoff(readFailures++),retryAt-Date.now()) + Math.floor(Math.random()*600));
  }
  function waitForNetwork(delay) {
    return new Promise(resolve=>{
      const timer=setTimeout(done,delay);
      function done(){clearTimeout(timer);wakeWriter=undefined;resolve();}
      wakeWriter=done;
    });
  }
  let backupWarning = false;
  let restored = false;
  let keyPromise;
  function journalKey() {
    const token = localStorage.getItem('matsudaya-rooms-session');
    if (!token) throw Error('再接続してください。');
    if (!keyPromise) keyPromise = crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(journalPrefix + token)).then(bytes =>
        crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt','decrypt']));
    return keyPromise;
  }
  // Separate records per operation, no plaintext notes, names or login tokens.
  function remember(job) {
    const id = job.id;
    const bytes = new TextEncoder().encode(JSON.stringify(job));
    const write = (async () => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt({name:'AES-GCM',iv},await journalKey(),bytes);
      if (journalWrites.get(id) === write) localStorage.setItem(id,JSON.stringify({
        time:Date.now(),iv:[...iv],data:[...new Uint8Array(encrypted)]
      }));
    })().catch(() => { backupWarning = true; });
    journalWrites.set(id,write);
  }
  function forget(job) {
    journalWrites.delete(job.id);
    try { localStorage.removeItem(job.id); } catch { backupWarning = true; }
    failedEdits.get(job.id)?.remove();
    failedEdits.delete(job.id);
  }
  async function restoreDrafts() {
    if (restored) return;
    const recover=[];
    restored = true;
    try {
      const key = await journalKey();
      for (const id of Object.keys(localStorage).filter(k=>k.startsWith(journalPrefix))) {
        try {
          const raw = localStorage.getItem(id);
          if (!raw) continue;
          const entry = JSON.parse(raw);
          if (Date.now()-entry.time > 86400000) { localStorage.removeItem(id); continue; }
          const bytes = await crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(entry.iv)},key,new Uint8Array(entry.data));
          const job = JSON.parse(new TextDecoder().decode(bytes));
          if (job.id !== id || journalWrites.has(id) || failedEdits.has(id) || !localStorage.getItem(id)) continue;
          const room = allRooms.find(r=>r.number===job.edit.room);
          if (!room || date!==job.edit.date) { showFailure(job,job.edit.date+' 分は本日の台帳に反映していません。',true);continue; }
          recover.push({job,room});
        } catch { /* A different login cannot recover these edits. */ }
      }
      // Resolve changes in input order BEFORE comparing them to the ledger.
      for(const room of new Set(recover.map(x=>x.room))){
        const batch=recover.filter(x=>x.room===room);
        if(batch.length<2)continue;
        const first=batch[0].job;
        if(!first.source || !batch.every(({job:j})=>j.source===first.source && j.stay===first.stay &&
            j.edit.field==='inspection' && !j.edit.post)){
          for(const item of batch)item.ambiguous=true;
          continue;
        }
        batch.sort((a,b)=>a.job.order-b.job.order);
        const changes=new Map();
        for(const {job} of batch) for(const c of job.edit.checks){
          const old=changes.get(c.index);
          changes.set(c.index,{...c,previous:old?.previous??c.previous});
        }
        const last=batch.at(-1).job;
        last.edit.checks=[...changes.values()];
        // Keep all originals until the consolidated record is durable.
        remember(last);
        await journalWrites.get(last.id);
        if(backupWarning){for(const item of batch)item.ambiguous=true;continue;}
        for(const item of batch.slice(0,-1)){
          forget(item.job);
          recover.splice(recover.indexOf(item),1);
        }
      }
      const busyBeforeRecovery=inspectionWrites||pendingFields.size||pendingChecks.size;
      for(const {job,room,ambiguous} of recover){
        const e=job.edit;
        if(!localStorage.getItem(job.id))continue;
        if(!ambiguous && compareJob(job,room,date)==='saved'){forget(job);continue;}
        const ok=!ambiguous && e.field==='inspection'&&!e.post&&e.checks.length&&e.checks.every(c=>room.checks[c.index]===c.value || (c.value===true && c.previous===false))
          &&room.guestName&&!room.post&&compareJob(job,room,date)==='safe'
          &&!busyBeforeRecovery
          &&recover.filter(item=>item.room===room).length===1;
        if(!ok){showFailure(job,'前回の未保存分です。内容を確認してください。');continue;}
        for(const check of e.checks)pendingChecks.set(e.room+':'+check.index,check);
        if(selected===room&&!waitingDay)selectRoom(room);
        submit(job,true).finally(()=>{
          for(const c of e.checks){
            const key=e.room+':'+c.index;
            if(pendingChecks.get(key)===c)pendingChecks.delete(key);
          }
          if(selected===room&&!waitingDay)selectRoom(room);
          syncAfterWake();
        });
      }
    } catch { backupWarning = true; }
  }
  const editSource=crypto.randomUUID();
  let editOrder=0;
  function newJob(room,field) {
    return {order:++editOrder,source:editSource,id:journalPrefix+Array.from(crypto.getRandomValues(new Uint8Array(16))).join('-'),stay:roomIdentity(displayedRoom(room)),
      edit:{room:room.number,field,date,version}};
  }
  function compareJob(job,room,day) {
    const e = job.edit;
    if (day!==e.date || !room) return 'conflict';
    // A successful summary edit changes the stay fingerprint itself.
    const original = e.field==='summary' && room.summary===e.value ? {...room,summary:e.previous} : room;
    if (roomIdentity(original)!==job.stay) return 'conflict';
    if (e.field!=='inspection') {
      if (room[e.field]===e.value) return 'saved';
      return room[e.field]===e.previous ? 'safe' : 'conflict';
    }
    const states = e.checks.map(c=>[room.checks[c.index],c.previous,c.value]);
    if (e.post) {
      if (!room.checks.every((v,i)=>e.checks.find(c=>c.index===i)?.value ?? v)) return 'conflict';
      states.push([room.post||'',e.post.previous,e.post.value]);
    }
    if (states.every(([v,,target])=>v===target)) return 'saved';
    return states.every(([v,old,target])=>v===old || v===target) ? 'safe' : 'conflict';
  }
  function showFailure(job,message,stop=false) {
    const e=job.edit;
    if(job.quick && stop){
      job.quick.stopped=true;
      try{localStorage.setItem(job.id,JSON.stringify(job.quick));}catch{backupWarning=true;}
    }
    const row=document.createElement('div');
    row.style.cssText='padding:6px 10px;background:#fff1df;color:#812d0c';
    const summary=e.field==='inspection' ?
      [...e.checks.map(c=>checklist[c.index]+(c.value?' ✓':' 解除')), ...(e.post?['出発後確認 '+(e.post.value||'解除')]:[])].join('、') :
      fieldLabel[e.field]+' '+(typeof e.value==='boolean'?(e.value?'✓':'解除'):(e.value||'解除'));
    row.textContent=e.room+'号室 '+summary+' ｜ '+message+' ';
    const button=(label,action)=>{
      const b=document.createElement('button');
      b.type='button'; b.className='mh-action'; b.textContent=label;
      b.onclick=action; row.append(b);
    };
    if (!stop) button('照合して再試行',()=>{
      if (waitingDay || inspectionWrites || pendingChecks.size || pendingLoad) {
        syncText.textContent='同期完了後に再試行してください。'; return;
      }
      if (!window.confirm(e.room+'号室 '+summary+' を最新の台帳と照合し、未反映なら保存しますか？')) return;
      failedEdits.delete(job.id); row.remove();
      submit(job,true);
    });
    button(stop?'確認しました':'再試行を取り消す',()=>{
      if (!stop && !window.confirm('この未保存分の再試行を取り消しますか？')) return;
      forget(job); updateSaveStatus();
    });
    failedEdits.get(job.id)?.remove();
    failedEdits.set(job.id,row);
    retries.append(row);
    updateSaveStatus();
  }
const panes=root.querySelector('.msd-panes');
  const roomToday=meetingConnection.today;
  let savedTimer, savedLabel='', waitingDay=false, dayTimer;
  boardLog.setPending(()=>Math.max(hubNetwork.pending(),inspectionWrites+inspectionBatches.size)+failedEdits.size);
  function paintStatus(message,kind='waiting'){
    clearTimeout(savedTimer);
    if(kind==='saved' && message && message===savedLabel){
      savedTimer=setTimeout(()=>{
        if(syncText.textContent===message && savedLabel===message){
          savedLabel='';
          paintStatus('','saved');
        }
      },3500);
    }
    syncText.textContent=message;
    const [fg,bg]={waiting:['#684000','#fff2ce'],error:['#952516','#ffe8df'],
      saved:['#135336','#e5f4e9'],pending:['#174b82','#e7f1ff']}[kind];
    Object.assign(syncText.style,{color:fg,background:bg,padding:message?'5px 10px':'0'});
    syncText.dataset.state=kind;
    if(waitingDay)mapError.textContent=kind==='error'?message:offline?'当日の全館情報を再取得中…':'当日の全館情報を取得しています…';
  }
  function checkDay(){
    const today=roomToday();
    if(ready && date===today)return true;
    waitingDay=true;
    savedLabel='';
    ready=false;
    paintRoomTime();
    const enabled=quick.begin();
    panes.hidden=!enabled;
    panes.inert=!enabled;
    map.hidden=true;
    map.inert=true;
    if(picker.open)picker.close();
    if(noteEditor.open)noteEditor.close();
    for(const el of root.querySelectorAll('.mh-target-date'))setHubDate(el,today);
    updateSaveStatus();
    return false;
  }
  function armDay(){
    clearTimeout(dayTimer);
    const next=Date.parse(roomToday()+'T00:00:00+09:00')+86400000;
    dayTimer=setTimeout(()=>{
      armDay();
      if(!checkDay()&&!document.hidden)markWake();
    },Math.max(100,next-Date.now()+50));
  }
  // Capture even if a tap arrives before the browser's resume event.
  function guardTap(event){
    if(!event.target.closest('.msd-panes,.msd-map,.msd-picker')||checkDay())return;
    if(quick.active() && panes.contains(event.target) && !event.target.closest('[data-check],[data-field],[data-note-edit],[data-arrival],[data-departure]'))return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void refreshMap();
  }
  for(const name of ['click','change','submit'])root.addEventListener(name,guardTap,true);
  armDay();
  function requireCurrent(snapshot){
    if(snapshot.date===roomToday())return;
    checkDay();
    throw Object.assign(Error('当日の台帳に切り替え中です。'),{network:true});
  }
  function releaseDay(){
    const switching=waitingDay;
    if(switching)resumeNeeded=false;
    waitingDay=false;
    if(switching && quick.hasSession()){
      quick.reconcile();
      showFloor(activeFloor||'1',selected?.number);
    }
    panes.inert=false;
    panes.hidden=false;
    map.hidden=false;
    map.inert=false;
  }
  function updateSaveStatus(success=false,number=''){
    const pending=inspectionWrites+inspectionBatches.size;
    if(success && number && date===roomToday())savedLabel=number+'号室 保存済み '+mapClock.format(new Date());
    const error=failedEdits.size?'要確認 '+failedEdits.size+'件':'';
    const warning=waitingDay&&quick.error()?'端末保存を確認できません。':backupWarning&&pending?'端末に一時保存できません。画面を閉じないでください。':'';
    const draftCount=quick.count();
    const info=quick.active()?(offline?'再接続中':'台帳を確認中')+' ｜ '+(draftCount?'端末に保存・未送信 '+draftCount+'項目':'点検チェックを入力できます'):
      waitingDay?(offline?'再接続中・本日の客室情報を待っています':'本日の客室情報を準備しています…'):
      offline?(pending?'再接続中':'再取得中・前回の情報を表示'):pending?'保存中':savedLabel;
    paintStatus([info,pending?(offline?'未送信 ':'残り ')+pending+'件':'',error,warning].filter(Boolean).join(' ｜ '),
      error||warning?'error':offline||waitingDay?'waiting':pending?'pending':'saved');
  }

  function transient(error) {
    return !error?.accessDenied && (error?.receipt || /客室データが更新|通信状況|客室データの処理に失敗/.test(error?.message) ||
      ['TimeoutError','AbortError'].includes(error?.name));
  }
  async function persistJob(job,recheck) {
    const e=job.edit;
    const room=allRooms.find(r=>r.number===e.room);
    let verify=offline || recheck || resumeNeeded || pendingLoad || Date.now()-lastRoomRead>=30000 ||
      compareJob(job,room,date)==='saved';
    if (pendingLoad) await pendingLoad;
    if(job.quick && !await quick.pin(job,room)){
      showFailure(job,'宿泊情報または端末の記録を確認できないため、送信していません。',true);return false;
    }
    if(verify && !roomScreen.hidden)resumeNeeded=false;
    let attempt=0, networkFailures=0;
    for (;;) {
      try {
        if(e.date!==roomToday()){
          checkDay();resumeNeeded=true;
          showFailure(job,'前日分のため自動送信を中止しました。対象日を確認してください。',true);
          return false;
        }
        if (verify) {
          const latest=await readRoomSnapshot();
          applySnapshot(latest);
          connectionRestored();
          updateSaveStatus();
        }
        if(job.quick && (!await quick.pin(job,room)||roomToday()!==e.date)){
          showFailure(job,'対象日または宿泊情報を照合できません。自動送信を中止しました。',true);
          return false;
        }
        const state=compareJob(job,room,date);
        if (state==='conflict') {
          showFailure(job,'日付・宿泊情報・入力内容が変わったため、上書きしていません。最新の内容を確認してください。',true);
          return false;
        }
        if (state==='saved' && verify) { forget(job); return true; }
        if (attempt===3) throw Error('最新の台帳で保存を確認できませんでした。');
        const edit={...e,version};
        if (verify && e.checks) edit.checks=e.checks.filter(c=>room.checks[c.index]!==c.value);
        if (verify && e.post && room.post===e.post.value) delete edit.post;
        const result=await run('saveServiceHubTrial',edit);
        if(e.field==='summary' && (result?.date!==e.date ||
            result.rooms?.find(r=>r.number===e.room)?.summary!==e.value)){
          throw Object.assign(Error('摘要の保存結果を確認できません。'),{receipt:true});
        }
        if(e.field==='inspection' && (result?.date!==e.date || !Array.isArray(result.checks) ||
            !e.checks.every(c=>result.checks[c.index]===c.value) || (e.post && result.post!==e.post.value))){
          throw Object.assign(Error('保存結果の照合に失敗しました。'),{receipt:true});
        }
        connectionRestored();
        if (e.field==='inspection') {
          room.checks=result.checks; version=result.version;
          if (edit.post) room.post=result.post;
        } else applySnapshot(result);
        forget(job);
        return true;
      } catch(error) {
        if (connectionError(error)) {
          offline=true;
          lastRoomRead=0;
          verify=true;
          updateSaveStatus();
          await waitForNetwork(backoff(networkFailures++));
          continue;
        }
        if (!transient(error) || attempt===3) {
          offline=false;
          showFailure(job,'保存未確認。'+error.message);
          return false;
        }
        verify=true;
        paintStatus(e.room+'号室 保存を確認中…','pending');
        if (!error.message.includes('客室データが更新')) await wait([600,1500,3000][attempt]);
        attempt++;
      }
    }
  }
  function submit(job,recheck=false) {
    writeGeneration++;
    inspectionWrites++;
    updateSaveStatus();
    const operation=writeTail.then(async()=>{
      busy=true;
      try { return await persistJob(job,recheck); }
      catch(error) { showFailure(job,'保存未確認。'+error.message); return false; }
      finally { busy=false; }
    }).then(ok=>{
      inspectionWrites--;
      updateSaveStatus(ok,job.edit.room);
      if (recheck && selected) { showFloor(activeFloor,selected.number); renderMap(); }
      if (!inspectionWrites && resumeNeeded) setTimeout(syncAfterWake,0);
      if (!inspectionWrites && !inspectionBatches.size && ok) notifyHome();
      return ok;
    });
    writeTail=operation.catch(()=>false);
    return operation;
  }
  function queueInspectionCheck(room,index,value) {
    writeGeneration++;
    let batch=inspectionBatches.get(room.number);
    if (!batch) {
      batch={room,job:newJob(room,'inspection'),changes:new Map()};
      batch.job.edit.checks=[];
      inspectionBatches.set(room.number,batch);
    }
    const key=room.number+':'+index;
    const previous=batch.changes.get(index)?.previous ?? pendingChecks.get(key)?.value ?? room.checks[index];
    const change={index,previous,value};
    batch.changes.set(index,change);
    pendingChecks.set(key,change);
    batch.job.edit.checks=[...batch.changes.values()];
    remember(batch.job);
    clearTimeout(batch.timer);
    batch.timer=setTimeout(()=>flushInspection(room),CHECK_BATCH_DELAY_MS);
    updateSaveStatus();
  }
  function flushInspection(room,postValue) {
    const batch=inspectionBatches.get(room.number);
    if (!batch && postValue===undefined) return;
    clearTimeout(batch?.timer);
    inspectionBatches.delete(room.number);
    const job=batch?.job ?? newJob(room,'inspection');
    const edit=job.edit;
    edit.checks ??= [];
    if (postValue!==undefined) {
      // Chain this correction to the previous local choice, not the last server reply.
      let edits=pendingFields.get(room.number);
      if(!edits)pendingFields.set(room.number,edits=new Map());
      edit.post={previous:edits.get('post')?.value??room.post??'',value:postValue};
      edits.set('post',edit.post);
      remember(job);
      if(selected===room)updateInspectionSteps(room);
    }
    return submit(job).finally(()=>{
      const edits=pendingFields.get(room.number);
      if(edit.post && edits?.get('post')===edit.post){
        edits.delete('post');
        if(!edits.size)pendingFields.delete(room.number);
      }
      for (const change of edit.checks) {
        const key=room.number+':'+change.index;
        if (pendingChecks.get(key)===change) pendingChecks.delete(key);
      }
      syncAfterWake();
      if (edit.post) { showFloor(activeFloor,selected.number); renderMap(); }
      if (selected===room && !waitingDay) {
        updateInspectionSteps(room);
        for (const input of details.querySelectorAll('[data-check]')) {
          const index=Number(input.dataset.check);
          input.checked=pendingChecks.get(room.number+':'+index)?.value ?? room.checks[index];
        }
      }
    });
  }
  function saveRoom(room,field,value) {
    flushInspection(room);
    let edits=pendingFields.get(room.number);
    if (!edits) pendingFields.set(room.number,edits=new Map());
    const job=newJob(room,field);
    Object.assign(job.edit,{previous:edits.get(field)?.value ?? room[field],value});
    edits.set(field,job.edit);
    remember(job);
    showFloor(activeFloor,selected.number);
    renderMap();
    return submit(job).finally(()=>{
      if (edits.get(field)!==job.edit) return;
      edits.delete(field);
      if (!edits.size) pendingFields.delete(room.number);
      syncAfterWake();
      showFloor(activeFloor,selected.number);
      renderMap();
    });
  }
  function syncAfterWake() {
    if (document.hidden || !resumeNeeded || roomScreen.hidden || busy || inspectionWrites ||
        pendingChecks.size || root.querySelector('dialog[open]')) return;
    if (polling || pendingLoad || pendingFields.size) return;
    resumeNeeded=false;
    void refreshMap();
  }
  let lastWake = -Infinity;
  function markWake() {
    if (document.hidden) return;
    checkDay();
    armDay();
    const now = Date.now();
    // Chrome can deliver visibilitychange, focus and pageshow for one wake.
    if (now >= lastWake && now-lastWake < 1200 && (pendingLoad || resumeNeeded || lastRoomRead >= lastWake)) return;
    lastWake=now;
    lastRoomRead=0;
    wakeWriter?.();
    resumeNeeded=true;
    if (roomScreen.hidden) {
      notifyHome(true);
      if(waitingDay && document.querySelector('.mh-home').hidden)void refreshMap();
    }
    syncAfterWake();
  }
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) {
      lastWake=-Infinity;
      lastRoomRead=0;
      for (const {room} of inspectionBatches.values()) flushInspection(room);
    } else markWake();
  });
  window.addEventListener('offline',()=>{offline=true;lastRoomRead=0;updateSaveStatus();});
  window.addEventListener('online',()=>{ lastWake=-Infinity; markWake(); });
  function notifyHome(wake=false) {
    if(roomScreen.hidden && !document.hidden) window.dispatchEvent(new CustomEvent('mh-room-sync',{detail:{wake}}));
  }
  document.addEventListener('resume',markWake);
  window.addEventListener('pageshow',e=>{ if (e.persisted) markWake(); });
  window.addEventListener('focus',()=>{ if (Date.now()-lastRoomRead>=15000) markWake(); });
  for (const dialog of [picker,noteEditor]) dialog.addEventListener('close',syncAfterWake);
  window.addEventListener('beforeunload',event=>{
    if (inspectionBatches.size || inspectionWrites || pendingFields.size || failedEdits.size) {
      event.preventDefault();
      event.returnValue='';
    }
  });


  root.querySelector('[data-refresh-map]').addEventListener('click', refreshMap);

  function showPage(page) {
    closePhoneRoomDetail();
    pagePanels.forEach(panel => { panel.hidden = panel.dataset.pagePanel !== page; });
    if (page === 'map') renderMap();
    checkDay();
    if (resumeNeeded) syncAfterWake();
    else if (waitingDay || !ready || Date.now() - lastRoomRead >= 15000) void refreshMap();
  }

  function selectRoom(room) {
    if(selected!==room)quick.leave();
    const roomChanged = selected !== room;
    selected = room;
    list.querySelectorAll('[data-room]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.room === room.number));
    });
    if(quick.active()){
      details.innerHTML=quick.detail(room.number);
      return;
    }
    details.innerHTML = detail(displayedRoom(room));
    updateInspectionSteps(room);
    if(quick.keep(room.number)){
      const checks=details.querySelector('.msd-checks');
      if(checks)details.querySelector('.msd-detail-head').after(checks.closest('.msd-detail-section'));
    }
    for (const input of details.querySelectorAll('[data-check]')) {
      const pending = pendingChecks.get(room.number + ':' + input.dataset.check);
      if (pending) input.checked = pending.value;
    }
    details.querySelector('[data-room-note-text]').textContent = displayedRoom(room).note || '—';
    window.lucide?.createIcons({ attrs: { width: 16, height: 16, 'stroke-width': 1.5 } });
    if (roomChanged) details.scrollTop = 0;
  }

  const roomColumns = '<div class="msd-columns" aria-hidden="true"><span>客室・状況</span><span>芳名・担当・会場</span><span>事前点検</span><span>出発後確認</span></div>';

  function showFloor(floor, preferredRoom) {
    activeFloor = floor;
    const fullView = floor === 'all';
    const visibleRooms = fullView ? allRooms : floorRooms[Number(floor) - 1];
    const nextRoom = visibleRooms.find(room => room.number === preferredRoom) || visibleRooms[0];
    const renderList = rooms => `${quick.active()?'<div class="msd-columns"><span>客室</span><span>点検チェック</span></div>':roomColumns}<ul class="msd-rooms">${rooms.map(room => roomRow(room, nextRoom.number)).join('')}</ul>`;

    floorButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.floor === floor)));
    count.textContent = `${visibleRooms.length}室`;
    list.innerHTML = fullView ? floorRooms.map(renderList).join('') : renderList(visibleRooms);
    selectRoom(nextRoom);
  }

  function openRoom(room) {
    showFloor(room[0], room);
    openInspection();
    if (appFrame.hasAttribute('data-phone')) openPhoneRoomDetail();
    else list.querySelector(`[data-room="${room}"]`)?.focus();
  }

  map.addEventListener('click', event => {
    const button = event.target.closest('[data-map-room]');
    if (button) openRoom(button.dataset.mapRoom);
  });

  floorButtons.forEach(button => button.addEventListener('click', () => {
    if (activeFloor === button.dataset.floor) return;
    showFloor(button.dataset.floor, selected.number);
  }));
  list.addEventListener('click', event => {
    const button = event.target.closest('[data-room]');
    if (!button) return;
    selectRoom(allRooms.find(room => room.number === button.dataset.room));
    openPhoneRoomDetail();
  });
  details.addEventListener('change', async event => {
    if(event.target.matches('[data-start-check]')){quick.capture(event.target);return;}
    if (event.target.matches('[data-check]')) {
      const index = Number(event.target.dataset.check);
      const room = selected;
      queueInspectionCheck(room, index, event.target.checked);
      updateInspectionSteps(room);
      return;
    }
    if (!event.target.matches('[data-arrival], [data-departure]')) return;
    const field = event.target.matches('[data-arrival]') ? 'arrived' : 'departed';
    const nextValue = event.target.checked;
    event.target.checked = !!selected[field];
    if (administratorView) await saveRoom(selected, field, nextValue);
  });
  noteEditor.querySelector('form').addEventListener('submit', async event => {
    if (event.submitter?.value !== 'save') return;
    event.preventDefault();
    const button = event.submitter;
    const value = noteInput.value;
    button.disabled = true;
    try {
      noteEditor.close();
      void saveRoom(selected, 'note', value);
    } finally {
      button.disabled = false;
    }
  });
  details.addEventListener('click', event => {
    if (!ready) return;
    if (event.target.closest('[data-note-edit]')) {
      noteEditor.querySelector('[data-room-note-error]').textContent = '';
      noteEditor.querySelector('h3').textContent = selected.number + '号室の備考';
      noteInput.value = displayedRoom(selected).note || '';
      noteEditor.showModal();
      return;
    }
    const button = event.target.closest('[data-field]');
    if (!button || button.disabled) return;
    editingField = button.dataset.field;
    const field = fields[editingField];
    pickerTitle.textContent = `${selected.number}号室の${field.name}`;
    const selectedValue = displayedRoom(selected)[editingField] || '';
    choices.innerHTML = ['', ...field.choices].map(value =>
      `<button type="button" data-option="${safe(value)}" aria-pressed="${value === selectedValue}">${safe(value || '登録なし')}</button>`
    ).join('');
    picker.showModal();
  });
  choices.addEventListener('click', async event => {
    const button = event.target.closest('[data-option]');
    if (!button) return;
    const room = selected;
    const field = editingField;
    if (field === 'post' && !canSelectPost(room)) {
      picker.close();
      return;
    }
    picker.close();
    if (field === 'post') {
      await flushInspection(room, button.dataset.option);
    } else {
      await saveRoom(room, field, button.dataset.option);
    }
    if (selected === room) details.querySelector(`[data-field="${field}"]`)?.focus();
  });
// Only physical checkmarks may be entered before a verified ledger is available.
  // No guest data, account tokens, names or free text in the startup queue.
  const quick = (()=>{
    const prefix='mh-trial-start-v1:';
    const drafts=new Map(), occupied=new Set();
    let owner='', token='', startedDay='', storageError=false, touched=false;
    const session=()=>localStorage.getItem('matsudaya-rooms-session');
    const digest=async text=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),n=>n.toString(16).padStart(2,'0')).join('');
    const signature=(day,r)=>digest(JSON.stringify([token,day,r.number,roomIdentity(r),!!r.arrived,!!r.departed]));
    const anchorKey=(day,n)=>prefix+owner+':seen:'+day+':'+n;
    const mine=()=>owner && token===session();
    const active=()=>waitingDay && startedDay===roomToday() && mine();
    const count=()=>[...drafts.values()].reduce((n,d)=>n+d.checks.length,0);
    function put(d){
      try {
        localStorage.setItem(d.id,JSON.stringify(d));
        storageError=false;
        return true;
      } catch {storageError=true;return false;}
    }
    function abandon(d,reason){
      d.stopped=reason;
      put(d);
      showFailure(jobFor(d),reason,true);
    }
    function jobFor(d){
      return {id:d.id,quick:d,edit:{field:'inspection',date:d.day,room:d.number,
        checks:d.checks.map(index=>({index,previous:false,value:true}))}};
    }
    function begin(){
      if(!mine())return false;
      const day=roomToday();
      if(day===startedDay)return true;
      startedDay=day;
      drafts.clear();
      touched=false;
      try{
        for(const id of Object.keys(localStorage).filter(s=>s.startsWith(prefix+owner+':'))){
          if(id.startsWith(prefix+owner+':seen:')){
            if(!id.startsWith(prefix+owner+':seen:'+day+':'))localStorage.removeItem(id);
            continue;
          }
          if(occupied.has(id)||failedEdits.has(id))continue;
          const d=JSON.parse(localStorage.getItem(id));
          if(!d||d.id!==id||!allRooms.some(r=>r.number===d.number)||!Array.isArray(d.checks)||
            !d.checks.length||d.checks.length>4||!d.checks.every(i=>Number.isInteger(i)&&i>=0&&i<4))continue;
          if(d.day!==day){abandon(d,d.day+' 分です。本日の台帳には送信しません。');continue;}
          if(d.stopped){abandon(d,'前回の点検を台帳と照合できません。内容を確認してください。');continue;}
          if(drafts.has(d.number)){abandon(d,'同じ部屋の未送信分が複数あります。確認してください。');continue;}
          drafts.set(d.number,d);if(d.number===selected?.number)touched=d.number;
        }
      }catch{storageError=true;}
      showFloor(activeFloor||'1',selected?.number);
      return true;
    }
    function row(n,chosen){
      const total=drafts.get(n)?.checks.length||0;
      return '<li><button class="msd-row" type="button" data-room="'+n+'" aria-pressed="'+(n===chosen)+'">'+
        '<span class="msd-number">'+n+'</span><span data-start-count>'+ (total?total+'項目・未送信':'')+'</span></button></li>';
    }
    function detail(n){
      const values=drafts.get(n)?.checks||[];
      return '<div class="msd-detail-head"><h3>'+n+'号室</h3></div>'+
        '<div class="msd-detail-section"><h4>点検項目</h4><ul class="msd-checks">'+
        checklist.map((label,i)=>'<li><label class="msd-check"><input type="checkbox" data-start-check="'+i+'" data-start-day="'+startedDay+'" data-start-room="'+n+'"'+(values.includes(i)?' checked':'')+'>'+label+'</label></li>').join('')+
        '</ul><p class="msd-meta">宿泊情報と担当者は、台帳の取得後に表示します。</p></div>';
    }
    function capture(input){
      const n=input.dataset.startRoom, i=Number(input.dataset.startCheck);
      if(!active()||n!==selected.number||input.dataset.startDay!==startedDay||!Number.isInteger(i)||i<0||i>3)return;
      let d=drafts.get(n);
      if(!d)d={id:prefix+owner+':'+crypto.randomUUID(),number:n,day:startedDay,checks:[],pin:localStorage.getItem(anchorKey(startedDay,n))};
      const next=new Set(d.checks);
      if(input.checked)next.add(i);else next.delete(i);
      const updated={...d,checks:[...next]};
      try{
        if(next.size){
          if(!put(updated))throw Error();
          drafts.set(n,updated);
        }else{
          localStorage.removeItem(d.id);
          drafts.delete(n);
        }
      }catch{
        input.checked=d.checks.includes(i);
        paintStatus('端末に保存できません。台帳の接続後にもう一度入力してください。','error');
        return;
      }
      touched=n;
      const label=list.querySelector('[data-room="'+n+'"] [data-start-count]');
      if(label)label.textContent=next.size?next.size+'項目・未送信':'';
      updateSaveStatus();
    }
    function rememberStay(day,r){
      const key=anchorKey(day,r.number);
      const forOwner=owner;
      signature(day,r).then(hash=>{
        if(forOwner===owner&&mine()&&day===date)localStorage.setItem(key,hash);
      }).catch(()=>{storageError=true;});
    }
    function eligible(r){
      return r && r.status!=='未使用' && String(r.guestName||'').trim() &&
        !/^(予備|緊急時用|使用不可)/.test(r.guestName) && !/予備部屋|緊急時用|使用不可|掃除不要/.test(r.summary||'') &&
        !r.post && Array.isArray(r.checks)&&r.checks.length===4&&r.checks.every(v=>typeof v==='boolean');
    }
    async function pin(job,r){
      const d=job.quick;
      if(!mine()||!eligible(r)||!version||d.day!==roomToday()||job.stay!==roomIdentity(r))return false;
      const hash=await signature(d.day,r);
      const stored=JSON.parse(localStorage.getItem(d.id)||'null');
      if(!mine()||!stored||stored.stopped||stored.day!==d.day||stored.number!==d.number||
         (d.pin && d.pin!==hash)||(stored.pin&&stored.pin!==hash)||JSON.stringify(stored.checks)!==JSON.stringify(d.checks))return false;
      d.pin=hash;
      return put(d);
    }
    function reconcile(){
      if(!mine())return;
      for(const d of drafts.values()){
        if(d.day!==date){abandon(d,'対象日が変わったため自動送信を中止しました。');continue;}
        const room=allRooms.find(r=>r.number===d.number);
        if(!eligible(room)){abandon(d,'宿泊情報が未確認、または点検済みです。台帳を確認してください。');continue;}
        const job=jobFor(d);
        job.stay=roomIdentity(room);
        occupied.add(d.id);
        for(const c of job.edit.checks)pendingChecks.set(d.number+':'+c.index,c);
        submit(job,true).finally(()=>{
          occupied.delete(d.id);
          for(const c of job.edit.checks){
            const key=d.number+':'+c.index;
            if(pendingChecks.get(key)===c)pendingChecks.delete(key);
          }
          if(selected===room&&!waitingDay)selectRoom(room);
          syncAfterWake();
        });
      }
      drafts.clear();
      startedDay='';
    }
    async function init(){
      if(!await pagesConnection.isConnected()||!(token=session()))return;
      owner=await digest(prefix+token);
      if(waitingDay||!ready){
        checkDay();
      }else{
        // A cached or unusually quick response may arrive before key creation.
        waitingDay=true;
        begin();
        releaseDay();
        for(const r of allRooms)rememberStay(date,r);
      }
      updateSaveStatus();
    }
    return {active,begin,detail,row,capture,count,reconcile,pin,rememberStay,init,
      error:()=>storageError, hasSession:()=>!!owner&&mine(), keep:n=>touched===n,leave:()=>{touched=false;}};
  })();

  showFloor('1', '105');
  void quick.init().catch(()=>paintStatus('端末の一時保存を開始できません。台帳を取得しています。','error'));
  return {
    holdUpdate(){return busy||inspectionWrites||pendingChecks.size||inspectionBatches.size||
      pendingFields.size||failedEdits.size||journalWrites.size||quick.count();},
    position:()=>({floor:activeFloor,room:selected?.number}),
    restorePosition({floor,room}){
      if([...floorButtons].some(b=>b.dataset.floor===floor))showFloor(floor,room);
    },
    showPage, openRoom, invalidate() { lastRoomRead = 0; },
    setAdministratorView(enabled) {
      administratorView = enabled;
      selectRoom(selected);
    },
    hasPending(){return waitingDay||offline||inspectionWrites||pendingChecks.size||pendingLoad||polling;},
    syncStatus(){return offline ? '再接続中' : inspectionWrites || pendingChecks.size ? '保存中' : '取得できません';},
    async loadPendingPost(today, periodic) {
      if (inspectionWrites || pendingChecks.size) return null;
      if (!ready || date !== today || Date.now() - lastRoomRead >= 15000) {
        if (!await refreshMap(periodic)) return null;
      }
      return date === today ? allRooms.filter(needsPost).map(room => room.number) : null;
    }
  };
}


(() => {
  const hub = document.getElementById("matsudaya-service-hub");
  const serviceWorkflow=hub.querySelector("#assignee-wizard").demoWorkflow;
  const screens = [...hub.querySelectorAll('[data-screen]')];
  const nav = [...hub.querySelectorAll('.mh-nav [data-go]')];
  const roomInspection = createRoomInspection(hub.querySelector('#matsudaya-status-design'), () => openScreen('rooms'));
  const phoneViewport = matchMedia('(max-width: 500px) and (orientation: portrait) and (pointer: coarse)');
  const phoneDevice = /iPhone|iPod|Android.*Mobile/i.test(navigator.userAgent) &&
    !/iPad|Tablet/i.test(navigator.userAgent);
  const phoneMenuButton = hub.querySelector('[data-phone-toggle]');
  const phoneTitle = hub.querySelector('[data-phone-title]');
  const mainPane = hub.querySelector('.mh-main');
  let beforePhoneMenuScroll = 0;
  function setPhoneMenu(open) {
    hub.toggleAttribute('data-phone-menu', open);
    phoneMenuButton.setAttribute('aria-expanded', String(open));
    phoneMenuButton.textContent = open ? '× 閉じる' : '☰ メニュー';
  }
  function syncPhoneLayout() {
    const phoneLayout = phoneDevice && phoneViewport.matches;
    if (hub.hasAttribute('data-phone') === phoneLayout) return;
    hub.toggleAttribute('data-phone', phoneLayout);
    setPhoneMenu(false);
    hub.dispatchEvent(new Event('phone-layout-change'));
  }
  phoneMenuButton.addEventListener('click', () => {
    const opening = !hub.hasAttribute('data-phone-menu');
    if (opening) beforePhoneMenuScroll = mainPane.scrollTop;
    setPhoneMenu(opening);
    if (!opening) mainPane.scrollTop = beforePhoneMenuScroll;
  });
  phoneViewport.addEventListener('change', syncPhoneLayout);
  syncPhoneLayout();
  const importPanel = hub.querySelector('#hub-set-import');
  const importButton = importPanel.querySelector('button');
  importButton.addEventListener('click', async () => {
    if (hub.dataset.staffMode !== 'front' || importButton.disabled) return;
    importButton.disabled = true;
    const status = importPanel.querySelector('[role=status]');
    status.textContent = '客室台帳を確認しています…';
    try {
      const result = await pagesConnection.importSetSheet();
      status.textContent = result ? (result.warnings ? '取り込みました。一部に要確認の項目があります。' : '取り込みました。') : '';
      if (result) roomInspection.invalidate();
    } catch (error) {
      status.textContent = error.message;
    } finally { importButton.disabled = false; }
  });
  const modeButtons = hub.querySelectorAll('[data-demo-mode]');
  const frontDialog = hub.querySelector('.mh-front-code');
  const frontForm = frontDialog.querySelector('form');
  const frontInput = frontDialog.querySelector('input');
  const frontError = frontDialog.querySelector('[role="alert"]');
  const frontSubmit = frontForm.querySelector('[type="submit"]');
  const frontVerifier = '024e63205c8af97bebb3812e14d3506742952aa2021df17dbd8ae9a5fea49888';
  let frontAttempt = 0;
  function setStaffMode(mode) {
    hub.dataset.staffMode = mode;
    hub.querySelector('#hub-set-import').hidden = mode !== 'front';
    roomInspection.setAdministratorView(mode === 'front');
    modeButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.demoMode === mode)));
  }
  const rememberFront = hub.querySelector('[data-remember-front]');
  const frontKey = 'matsudaya-hub-front-device';
  function storeFrontMode() {
    try {
      if (rememberFront.checked && hub.dataset.staffMode === 'front') localStorage.setItem(frontKey, 'front');
      else localStorage.removeItem(frontKey);
    } catch {}
  }
  rememberFront.addEventListener('change', storeFrontMode);
  try {
    rememberFront.checked = localStorage.getItem(frontKey) === 'front';
    if (rememberFront.checked) setStaffMode('front');
  } catch {}
  modeButtons.forEach(button => button.addEventListener('click', () => {
    if (button.getAttribute('aria-pressed') === 'true') return;
    if (button.dataset.demoMode === 'service') {
      setStaffMode('service');
      storeFrontMode();
      return;
    }
    frontAttempt++;
    frontForm.reset();
    frontError.textContent = '';
    frontSubmit.disabled = false;
    frontDialog.showModal();
  }));
  frontDialog.querySelector('[data-front-cancel]').addEventListener('click', () => { frontAttempt++; frontDialog.close(); });
  frontDialog.addEventListener('cancel', () => { frontAttempt++; });
  frontDialog.addEventListener('close', () => frontForm.reset());
  frontForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (frontSubmit.disabled) return;
    const attempt = ++frontAttempt;
    frontSubmit.disabled = true;
    frontError.textContent = '';
    try {
      const bytes = new TextEncoder().encode('matsudaya-front-demo:' + frontInput.value);
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      if (attempt !== frontAttempt || !frontDialog.open) return;
      const entered = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      if (entered === frontVerifier) {
        setStaffMode('front');
        storeFrontMode();
        frontDialog.close();
      } else {
        frontError.textContent = 'パスコードが違います。';
        frontInput.select();
      }
    } catch {
      if (attempt === frontAttempt && frontDialog.open) frontError.textContent = 'この環境ではパスコードを照合できませんでした。';
    } finally {
      if (attempt === frontAttempt) frontSubmit.disabled = false;
    }
  });
  hub.querySelectorAll('[data-mh-page]').forEach(header => mountHubDateBand(header, header.dataset.mhPage));

  const handoverRows = new Map();
  const handoverList = hub.querySelector('[data-home-handover]');
  const handoverTemplate = hub.querySelector('[data-home-handover-row]');
  const handoverReader = hub.querySelector('.mh-handover-reader');

  function fitHandoverPreview(text, full) {
    full.hidden = true;
    if (!text.classList.contains('mh-muted') && text.scrollHeight > text.clientHeight + 1) full.hidden = false;
  }

  let handoverWidth;
  new ResizeObserver(([entry]) => {
    const width = entry.contentRect.width;
    if (width === handoverWidth) return;
    handoverWidth = width;
    for (const view of handoverList.querySelectorAll('.mh-handover-view')) {
      fitHandoverPreview(view.querySelector('p'), view.querySelector('.mh-handover-full'));
    }
  }).observe(handoverList);

  function appendHomeHandoverRow(id, index) {
    const row = handoverTemplate.content.firstElementChild.cloneNode(true);
    const view = row.querySelector('.mh-handover-view');
    const text = view.querySelector('p');
    const full = view.querySelector('.mh-handover-full');
    const edit = view.querySelector('.mh-home-pencil');
    const form = row.querySelector('form');
    const input = form.querySelector('textarea');
    const alert = form.querySelector('[role=alert]');
    const cancel = form.querySelector('[type=button]');
    const save = form.querySelector('[type=submit]');
    const label = '申し送り ' + (index + 1) + '件目';
    edit.setAttribute('aria-label', label + 'を編集');
    full.setAttribute('aria-label', label + 'の全文を読む');
    input.setAttribute('aria-label', label + 'の本文');
    let latest = '';
    let previous = '';

    const time=document.createElement('small');
    time.className='mh-note-time';
    edit.before(time);
    function refresh(raw) {
      latest = raw;
      const {text:value,stamp}=handoverParts(raw);
      time.textContent=stamp;
      time.hidden=!stamp;
      time.title='最終更新 '+stamp;
      const empty = !value.trim();
      text.textContent = empty ? '申し送りを書く' : value;
      text.classList.toggle('mh-muted', empty);
      fitHandoverPreview(text, full);
    }

    function closeEditor() {
      view.hidden = false;
      form.hidden = true;
      fitHandoverPreview(text, full);
      edit.focus();
    }

    full.addEventListener('click', () => {
      handoverReader.querySelector('h2').textContent = label;
      const body = handoverReader.querySelector('[data-home-handover-body]');
      body.textContent = handoverParts(latest).text;
      handoverReader.showModal();
      body.scrollTop = 0;
    });
    edit.addEventListener('click', () => {
      previous = latest;
      input.value = handoverParts(latest).text;
      alert.textContent = '';
      view.hidden = true;
      form.hidden = false;
      input.focus();
    });
    cancel.addEventListener('click', closeEditor);
    const originalSaveLabel=save.textContent; let editingDate;
    edit.addEventListener('click',()=>{editingDate=meetingConnection.today();});
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      save.disabled = cancel.disabled = input.readOnly = true;
      alert.textContent = '保存中…';
      save.textContent='保存中…';
      try {
        const result = await serviceWorkflow.saveHomeHandover(id, input.value, previous, editingDate);
        refresh(result.text);
        closeEditor();
      } catch (error) {
        alert.textContent = error.message || '申し送りを保存できませんでした。';
        input.focus();
      } finally {
        save.textContent=originalSaveLabel;
        save.disabled = cancel.disabled = input.readOnly = false;
      }
    });
    handoverList.append(row);
    handoverRows.set(id, refresh);
    return refresh;
  }

  const homePage=hub.querySelector('.mh-home');
  const meetingNotice=document.createElement('div');
  meetingNotice.hidden=true;
  meetingNotice.className='mh-home-error';
  meetingNotice.setAttribute('role','status');
  homePage.querySelector('.mh-weather').append(meetingNotice);
  const warningButton=homePage.querySelector('.mh-assignment-warning');
  function updateHomeNotice(data){
    const connected=!!meetingConnection.registration();
    const error=connected && data.error;
    meetingNotice.hidden=!error;
    meetingNotice.title=error||'';
    meetingNotice.textContent=!error?'':error.startsWith('再接続中')?'再接続中・未更新':error;
    const attendance=!!data.attendanceDraftWarning;
    warningButton.hidden=!connected||!!error||(!attendance&&!data.noAssignments);
    if(warningButton.hidden)return;
    const action=attendance?'attendance':'assign';
    if(warningButton.dataset.go===action)return;
    const message=attendance?'出勤者が未確認です':'本日の担当割りが未登録です';
    const label=attendance?'出勤者を登録':'担当割りへ';
    warningButton.dataset.go=warningButton.dataset.homeAction=action;
    warningButton.querySelector('.mh-warning-long').textContent=message;
    warningButton.querySelector('strong').textContent=label;
    warningButton.querySelector('.mh-warning-short').textContent=attendance?'出勤者未確認 ›':'担当未登録 ›';
    warningButton.setAttribute('aria-label',message+'。'+label);
  }
  async function refreshMeetingHome() {
    await serviceWorkflow.refreshHome();
    if(!homePage.hidden && !hub.querySelector('dialog[open]'))renderHome();
  }

  hub.addEventListener('mh-update-home',()=>void refreshMeetingHome());
  let homeRenderKey;
  function renderHome() {
    const data = serviceWorkflow.homeData();
    setHubDate(homePage.querySelector('.mh-target-date'), data.date);
    updateHomeNotice(data);
    if(!meetingConnection.registration())pagesConnection.signedOut();
    for(const [id,update] of handoverRows) if(!data.handover.some(note=>note.id===id)) update('');
    const renderKey=JSON.stringify([data,Boolean(meetingConnection.registration())]);
    if(homeRenderKey===renderKey)return;
    homeRenderKey=renderKey;
    const attendance = data.attendance.map(([label, names]) => {
      const row = document.createElement('div');
      const term = document.createElement('dt');
      term.textContent = label;
      const description = document.createElement('dd');
      description.textContent = names || '—';
      row.append(term, description);
      return row;
    });
    hub.querySelector('[data-home-attendance]').replaceChildren(...attendance);
    data.handover.forEach(({id, text}, index) => {
      const refresh = handoverRows.get(id) || appendHomeHandoverRow(id, index);
      refresh(text);
    });
    const {done, total, remaining} = data.completion;
    hub.querySelector('[data-home-completed]').textContent = `${done}/${total}`;
    const meter = hub.querySelector('[data-home-meter]');
    meter.max = total || 1;
    meter.value = done;
    const remainingDetails = hub.querySelector('[data-home-remaining]');
    remainingDetails.hidden = remaining.length === 0;
    if (remainingDetails.hidden) remainingDetails.open = false;
    hub.querySelector('[data-home-remaining-label]').textContent = `残り${remaining.length}件の業務`;
    hub.querySelector('[data-home-remaining-list]').replaceChildren(...remaining.map(name => {
      const item = document.createElement('li');
      item.textContent = name;
      return item;
    }));
    if (window.lucide) window.lucide.createIcons({ attrs: { width: 16, height: 16, 'stroke-width': 1.5 } });
  }

  window.addEventListener('mh-room-sync',event=>{
    if (homePage.hidden || document.hidden) return;
    void refreshHomeRooms();
    if(event.detail.wake && !hub.querySelector('dialog[open]')) void refreshMeetingHome();
  });
  let homeRoomDate,lastCountDay,homeRoomRequest=0;
  window.setInterval(()=>{
    if(document.hidden||homePage.hidden||hub.querySelector('dialog[open]')||serviceWorkflow.isBusy())return;
    if(!roomInspection.hasPending())void refreshHomeRooms(true);
    if(meetingConnection.registration())void refreshMeetingHome();
  },30000);
  async function refreshHomeRooms(periodic = false) {
    const today = meetingConnection.today();
    homeRoomDate = today;
    const seq=++homeRoomRequest;
    const count = hub.querySelector('[data-home-pending-count]');
    const list = hub.querySelector('[data-home-pending]');
    if(!count.textContent || today!==lastCountDay){count.textContent='確認中';list.replaceChildren();}
    const pending = await roomInspection.loadPendingPost(today, periodic);
    if (homeRoomRequest!==seq || homePage.hidden || today !== meetingConnection.today()) return;
    lastCountDay=today;
    count.textContent = pending === null ? roomInspection.syncStatus() : `${pending.length}室`;
    list.replaceChildren(...(pending ?? []).map(number => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = number;
      button.setAttribute('aria-label', `${number}号室の点検を開く`);
      button.addEventListener('click', () => roomInspection.openRoom(number));
      item.append(button);
      return item;
    }));
  }

  const shiftScreen=hub.querySelector('[data-screen="shifts"]');
  const shiftTabs=shiftScreen.querySelector('#hub-shift-tabs');
  shiftScreen.querySelector('.mh-date-band-main .mh-weather').replaceWith(shiftTabs.parentElement);
  const shiftUpdate=shiftScreen.querySelector('[data-shift-update]');
  const shiftUpdated=shiftScreen.querySelector('[data-shift-updated]');
  const shiftStatus=shiftScreen.querySelector('[data-shift-status]');
  const shiftTable=shiftScreen.querySelector('#hub-shift-table');
  const shiftFreshMs=30*60*1000;
  let shiftMonths=[];
  let openedShiftMode;
  let warmingShifts=false;
  let shiftRequest=0;
  let activeSheet=null;
  let shiftTabsKey=null;
  const shiftCache=new Map();
  const shiftPending=new Map();
  const shiftPositions=new Map();
  function rememberShiftPosition(){
    if(activeSheet!==null&&shiftTable.firstElementChild)shiftPositions.set(activeSheet,[shiftTable.scrollLeft,shiftTable.scrollTop]);
  }
  function fetchShiftSnapshot(id){
    if(shiftPending.has(id))return shiftPending.get(id);
    const started=performance.now();
    let responseTiming;
    const pending=pagesConnection.call('shiftSchedule',id,timing=>{responseTiming=timing;}).then(result=>{
      if(result.months.some(item=>item.id===result.sheet?.id&&item.name==='シフト')){
        performance.clearMeasures('shift-overview-fetch');
        const timing=performance.measure('shift-overview-fetch',{start:started,end:performance.now()});
        console.info('shift-overview-fetch',Math.round(timing.duration),'ms',
          'response',Math.round(responseTiming?.wait ?? 0),'ms',
          'body',Math.round(responseTiming?.body ?? 0),'ms');
      }
      shiftMonths=result.months;
      const sheetId=result.sheet?.id ?? id;
      const key=JSON.stringify(result.sheet);
      const previous=shiftCache.get(sheetId);
      const snapshot=previous?.key===key ? previous : {key};
      snapshot.result=result;
      snapshot.checkedAt=Date.now();
      shiftCache.set(id,snapshot);
      shiftCache.set(sheetId,snapshot);
      return snapshot;
    }).finally(()=>shiftPending.delete(id));
    shiftPending.set(id,pending);
    return pending;
  }
  let shiftRetry, retryShift, shiftFailures=0;
  function retrySheet(error,retry){
    if(!error.network||shiftScreen.hidden)return;
    shiftStatus.textContent='再接続中です。'+(activeSheet!==null?'前回のシフトを表示しています。':'');
    retryShift=retry;
    clearTimeout(shiftRetry);
    shiftRetry=setTimeout(()=>{
      if(!document.hidden && !shiftScreen.hidden)retry();
    },[1800,4000,8000,15000,30000][Math.min(shiftFailures++,4)]);
  }
  window.addEventListener('mh-reconnected',()=>{
    if(retryShift && !shiftScreen.hidden){clearTimeout(shiftRetry);retryShift();}
    else if(!shiftScreen.hidden&&activeSheet!==null&&!shiftUpdate.disabled&&!isShiftFresh(shiftCache.get(activeSheet))){
      void loadShiftSchedule(activeSheet);
    }
  });
  async function loadShiftSchedule(id,force=false){
    clearTimeout(shiftRetry);retryShift=null;
    const request=++shiftRequest;
    rememberShiftPosition();
    const cached=shiftCache.get(id);
    if(cached)showShiftSnapshot(cached);
    else {
      activeSheet=null;
      shiftUpdate.disabled=true;
      shiftUpdated.textContent='';
      shiftTable.replaceChildren();
      selectShiftTab(id);
      shiftStatus.textContent='シフト表を読み込んでいます…';
    }
    if(!force&&isShiftFresh(cached))return;
    shiftUpdate.disabled=true;
    if(force)shiftStatus.textContent='更新しています…';
    try {
      const snapshot=await fetchShiftSnapshot(id);
      if(request!==shiftRequest||shiftScreen.hidden)return;
      rememberShiftPosition();
      shiftFailures=0;showShiftSnapshot(snapshot);
    } catch(error){
      if(error.accessDenied){
        shiftCache.clear();
        shiftPositions.clear();
        activeSheet=null;
        shiftTable.replaceChildren();
        shiftTabs.replaceChildren();
        shiftTabsKey=null;
      }
      if(request===shiftRequest){
        shiftStatus.textContent=error.message;
        retrySheet(error,()=>loadShiftSchedule(id,true));
      }
    } finally {
      if(request===shiftRequest)shiftUpdate.disabled=activeSheet===null;
    }
  }
  function selectShiftTab(id){
    for(const button of shiftTabs.children){
      button.setAttribute('aria-pressed',String(button.dataset.sheetId===String(id)));
    }
  }
  function defaultShiftId(){
    const service=shiftMonths.find(item=>/^[0-9]{2}'[0-9]{1,2}s$/.test(item.name));
    return (hub.dataset.staffMode!=='front'&&service || shiftMonths[0])?.id ?? null;
  }
  function isShiftFresh(snapshot){
    const age=Date.now()-snapshot?.checkedAt;
    return age>=0 && age<shiftFreshMs;
  }
  async function openShiftMenu(){
    clearTimeout(shiftRetry);retryShift=null;
    if(!shiftMonths.length){
      shiftStatus.textContent='シフト表を読み込んでいます…';
      try{await fetchShiftSnapshot(null);}
      catch(error){shiftStatus.textContent=error.message;retrySheet(error,openShiftMenu);return;}
    }
    if(shiftScreen.hidden)return;
    const mode=hub.dataset.staffMode||'service';
    const id=openedShiftMode===mode&&activeSheet!==null?activeSheet:defaultShiftId();
    openedShiftMode=mode;
    void loadShiftSchedule(id);
  }
  function shiftIdle(){
    return hubNetwork.available()&&!serviceWorkflow.isBusy()&&!roomInspection.hasPending()&&
      !navigator.connection?.saveData&&!navigator.scheduling?.isInputPending?.();
  }
  let warmTimer;
  function scheduleWarm(delay=1200){
    clearTimeout(warmTimer);
    if(!document.hidden&&!navigator.connection?.saveData)warmTimer=setTimeout(warmShiftCache,delay);
  }
  function prepareShift(snapshot){
    if(!snapshot.result.sheet||snapshot.preparing)return;
    const today=meetingConnection.today();
    if(snapshot.table&&snapshot.builtFor===today)return;
    const chunks=shiftRows(snapshot.result,today);
    snapshot.preparing=true;
    function step(){
      if(!shiftIdle()){snapshot.preparing=false;scheduleWarm();return;}
      if((snapshot.table&&snapshot.builtFor===today)||shiftCache.get(snapshot.result.sheet.id)!==snapshot){
        snapshot.preparing=false;return;
      }
      const until=performance.now()+4;
      try{
        do{
          const part=chunks.next();
          if(part.done){
            snapshot.table=part.value;snapshot.builtFor=today;snapshot.preparing=false;return;
          }
        }while(performance.now()<until);
        idle(step);
      }catch{snapshot.preparing=false;}
    }
    function idle(fn){if(window.requestIdleCallback)window.requestIdleCallback(fn);else setTimeout(fn,40);}
    idle(step);
  }
  async function warmShiftCache(){
    if(warmingShifts)return;
    if(!shiftIdle()){scheduleWarm();return;}
    warmingShifts=true;
    try{
      if(!await pagesConnection.isConnected())return;
      if(!shiftIdle()){scheduleWarm();return;}
      if(!shiftMonths.length)await fetchShiftSnapshot(null);
      const ids=new Set([defaultShiftId(),activeSheet]);
      for(const id of ids){
        if(!shiftIdle()){scheduleWarm();break;}
        if(id==null)continue;
        if(isShiftFresh(shiftCache.get(id))){
          prepareShift(shiftCache.get(id));
          continue;
        }
        try{
          const snapshot=await fetchShiftSnapshot(id);
          prepareShift(snapshot);
          if(!shiftScreen.hidden&&activeSheet===id)showShiftSnapshot(snapshot);
        }catch(error){if(error.accessDenied||error.network)break;}
      }
    }catch{}finally{warmingShifts=false;}
  }
  shiftUpdate.addEventListener('click',()=>{if(activeSheet!==null)void loadShiftSchedule(activeSheet,true);});
  window.addEventListener('mh-reconnected',()=>scheduleWarm(3800));
  scheduleWarm(2000);
  // Offset regular checks from the 30-second home refresh.
  window.setTimeout(()=>{void warmShiftCache();window.setInterval(warmShiftCache,60000);},71000);
  function showShiftSnapshot(snapshot){
    const {result}=snapshot;
    activeSheet=result.sheet?.id ?? null;
    const tabsKey=JSON.stringify(result.months);
    if(shiftTabsKey!==tabsKey){
      const focusedId=shiftTabs.contains(document.activeElement)?document.activeElement.dataset.sheetId:null;
      shiftTabs.replaceChildren(...result.months.map(item=>{
        const button=document.createElement('button');
        button.type='button';
        button.className='mh-action';
        button.dataset.sheetId=item.id;
        button.textContent=item.name;
        button.addEventListener('click',()=>void loadShiftSchedule(item.id));
        return button;
      }));
      shiftTabsKey=tabsKey;
      if(focusedId!==null)[...shiftTabs.children].find(button=>button.dataset.sheetId===focusedId)?.focus({preventScroll:true});
    }
    selectShiftTab(activeSheet);
    shiftStatus.textContent=result.sheet ? '' : '当月のシフト表がありません。表示する月を選んでください。';
    if(!result.sheet){shiftTable.replaceChildren();return;}
    const today=meetingConnection.today();
    if(!snapshot.table||snapshot.builtFor!==today){
      const started=performance.now();
      snapshot.table=buildShiftTable(result,today);
      snapshot.builtFor=today;
      if(result.months.some(item=>item.id===activeSheet&&item.name==='シフト')){
        performance.clearMeasures('shift-overview-build');
        const timing=performance.measure('shift-overview-build',{start:started,end:performance.now()});
        console.info('shift-overview-build',Math.round(timing.duration),'ms');
      }
    }
    shiftUpdated.textContent=new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',hour:'2-digit',minute:'2-digit'}).format(snapshot.checkedAt)+' 取得';
    shiftUpdate.disabled=false;
    if(shiftTable.firstElementChild===snapshot.table)return;
    shiftTable.replaceChildren(snapshot.table);
    const [left,top]=shiftPositions.get(activeSheet)||[0,0];
    shiftTable.scrollLeft=left;
    shiftTable.scrollTop=top;
  }
  function buildShiftTable(result,today){
    const chunks=shiftRows(result,today);
    let part;
    do{part=chunks.next();}while(!part.done);
    return part.value;
  }
  function* shiftRows(result,today){
      const name=result.months.find(item=>item.id===result.sheet.id)?.name||'';
      const monthTab=/^[0-9]{2}'[0-9]{1,2}(月|s)$/.test(name);
      const table=document.createElement('table');
      const {rows,backgrounds,colors,merges=[],frozenRows=3,frozenColumns=1,
        visibleRows=rows.map((_,i)=>i),visibleColumns=(rows[0]||[]).map((_,i)=>i)}=result.sheet;
      const fixedColumn=visibleColumns.find(col=>col<frozenColumns);
      const isNameColumn=col=>col===fixedColumn||(monthTab&&col===33);
      const columnsWithMergedText=new Set();
      for(const [row,start,height,width] of merges){
        if(!String(rows[row][start] ?? '').trim() || !visibleRows.some(y=>y>=row&&y<row+height))continue;
        const columns=visibleColumns.filter(col=>col>=start&&col<start+width);
        if(columns.length===1)columnsWithMergedText.add(columns[0]);
      }
      const emptyColumns=new Set(visibleColumns.filter(col=>!isNameColumn(col) &&
        !columnsWithMergedText.has(col) && visibleRows.every(row=>!String(rows[row][col] ?? '').trim())));
      const width=visibleColumns.reduce((total,col)=>total+(isNameColumn(col)?72:emptyColumns.has(col)?4.4:44),0);
      table.style.setProperty('--shift-grid-width', width+'px');
      const cols=document.createElement('colgroup');
      for(const col of visibleColumns){
        const node=document.createElement('col');
        if(isNameColumn(col))node.className='shift-name';
        if(emptyColumns.has(col))node.style.width='4.4px';
        cols.append(node);
      }
      table.append(cols);
      const head=table.createTHead(), body=table.createTBody();
      const current=monthTab&&name.slice(0,-1)===today.slice(2,4)+"'"+Number(today.slice(5,7));
      const todayColumn=current?visibleColumns.find(col=>col>0&&col<=31&&rows[0][col]===String(Number(today.slice(-2)))):undefined;
      const mergedCells=new Map();
      for(const [row,col,height,width] of merges){
        const bottom=Math.min(row+height,row<frozenRows?frozenRows:rows.length);
        const ys=visibleRows.filter(y=>y>=row&&y<bottom);
        const xs=visibleColumns.filter(x=>x>=col&&x<col+width);
        for(const y of ys)for(const x of xs){
          mergedCells.set(y+':'+x,y===ys[0]&&x===xs[0]?{height:ys.length,width:xs.length,row,col}:null);
        }
      }
      const canvas=document.createElement('canvas').getContext('2d');
      if(canvas)canvas.font='13px '+getComputedStyle(shiftTable).fontFamily;
      const textWidths=new Map();
      for(const index of visibleRows){
        const tr=(index<frozenRows?head:body).insertRow();
        if(index>=frozenRows && visibleColumns.every(col=>!mergedCells.has(index+':'+col) && !String(rows[index][col] ?? '').trim())) {
          tr.className='shift-empty-row';
        }
        visibleColumns.forEach(col=>{
          const merge=mergedCells.get(index+':'+col);
          if(merge===null)return;
          const value=rows[merge?.row??index][merge?.col??col];
          const cell=document.createElement(index<frozenRows||col===fixedColumn?'th':'td');
          cell.textContent=typeof value==='string' ? value.replaceAll('早番','早出') : value;
          if(col===fixedColumn)cell.className='shift-fixed';
          if(emptyColumns.has(col)&&(!merge||merge.width===1))cell.classList.add('shift-empty-column');
          if(merge){cell.rowSpan=merge.height;cell.colSpan=merge.width;}
          if(backgrounds?.[merge?.row??index]?.[merge?.col??col])cell.style.backgroundColor=backgrounds[merge?.row??index][merge?.col??col];
          if(colors?.[merge?.row??index]?.[merge?.col??col])cell.style.color=colors[merge?.row??index][merge?.col??col];
          if(col===todayColumn&&cell.colSpan===1&&index!==0)cell.classList.add('shift-current');
          if(value)cell.title=value;
          if(index===0&&col>0&&col<=31&&current&&value===String(Number(today.slice(-2))))cell.setAttribute('aria-current','date');
          if(canvas && value && index>=frozenRows && col!==fixedColumn && !merge){
            const text=String(value).trim().replace(/\s+/g,' ');
            const available=(isNameColumn(col)?72:44)-10;
            if(!textWidths.has(text))textWidths.set(text,canvas.measureText(text).width);
            const width=textWidths.get(text);
            if(width>available){
              cell.classList.add('shift-fit-code');
              const fitted=Math.floor(130*available/width)/10;
              cell.style.fontSize=Math.max(8,fitted)+'px';
              if(fitted<8)cell.addEventListener('click',()=>window.alert(cell.title));
            }
          }
          tr.append(cell);
        });
        yield;
      }
      return table;
  }
  let pendingScreen;
  hub.addEventListener('assignment-idle', () => {
    if (!pendingScreen || serviceWorkflow.isBusy()) return;
    const destination = pendingScreen;
    pendingScreen = null;
    openScreen(...destination);
  });
  function openScreen(name, shortcut, requestedDate, requestedIntent) {
    if (serviceWorkflow.isBusy() && ['attendance','assign','progress'].includes(name) &&
        !(name==='progress' && !requestedDate && serviceWorkflow.canResumeProgress())) {
      pendingScreen = [name, shortcut, requestedDate, requestedIntent];
      return false;
    }
    pendingScreen=null;
    boardLog.page(name);
    const opensService = name === 'attendance' || name === 'assign' || name === 'progress';
    const opensRooms = name === 'rooms' || name === 'map';
    const navButton = nav.find(button => button.dataset.go === name);
    if (navButton) phoneTitle.textContent = navButton.textContent.trim();
    const fromPhoneMenu = hub.hasAttribute('data-phone-menu');
    if (fromPhoneMenu) {
      setPhoneMenu(false);
      phoneMenuButton.focus({preventScroll:true});
    }
    for (const screen of screens) screen.hidden = screen.dataset.screen !== (opensService ? 'service' : opensRooms ? 'rooms' : name);
    clearTimeout(shiftRetry);
    if (name === 'shifts') void openShiftMenu();
    if (opensRooms) roomInspection.showPage(name === 'map' ? 'map' : 'inspection');
    if (opensService) serviceWorkflow.open(name === 'progress' ? 'view' : name, shortcut, requestedDate, requestedIntent);
    serviceWorkflow.setProgressScreenActive(name === 'progress');
    serviceWorkflow.showSync();
    if (name === 'home') {
      hub.querySelector('[data-home-remaining]').open = false;
      renderHome();
      void refreshHomeRooms();
      void refreshMeetingHome();
    }
    hub.querySelector('.mh-main').scrollTop = 0;
    for (const button of nav) {
      if (button.dataset.go === name) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
  }

  hub.addEventListener('assignment-entry', ({detail}) => {
    if (!pendingScreen) openScreen(detail.name, undefined, detail.date, detail.intent);
  });
  hub.addEventListener('click', (event) => {
    const route = event.target.closest('[data-go]');
    if (route) {
      const page = route.dataset.go;
      const opened = openScreen(page, route.dataset.homeAction);
      if (opened !== false && !hub.hasAttribute('data-phone') && !nav.includes(route) && !hub.querySelector('dialog[open]')) nav.find((button) => button.dataset.go === page).focus();
    }
  });
  renderHome();
  void refreshHomeRooms();
  void refreshMeetingHome();
  // Only replace the document after the complete release is available offline.
  // Increment together with the script URL in pages.html on every trial release.
  const runningVersion='trial-auto-3';
  const resumeKey='mh-trial-update-position';
  let idleSince=Date.now(),updateTimer,checking=false,readyVersion='',switching=false;
  function restorePosition(){
    try{
      const saved=JSON.parse(sessionStorage.getItem(resumeKey)||'null');
      sessionStorage.removeItem(resumeKey);
      if(!saved || Date.now()-saved.at>120000 || saved.version!==runningVersion)return;
      if(nav.some(b=>b.dataset.go===saved.page)&&saved.page!=='home')openScreen(saved.page);
      roomInspection.restorePosition(saved);
    }catch{}
  }
  function applyWhenIdle(){
    if(!readyVersion||switching||document.hidden)return;
    try{
      if(!navigator.onLine || Date.now()-idleSince<3000 || !hubNetwork.available() ||
         pendingScreen || importButton.disabled || hub.hasAttribute('data-phone-menu') ||
         document.activeElement?.matches('textarea,select,input:not([type=checkbox]):not([type=radio]),[contenteditable=true]') ||
         hub.querySelector('dialog[open],.mh-handover-form:not([hidden])') ||
         serviceWorkflow.holdUpdate() || roomInspection.holdUpdate()){
        updateTimer=setTimeout(applyWhenIdle,1500);
        return;
      }
      const page=nav.find(b=>b.getAttribute('aria-current')==='page')?.dataset.go;
      sessionStorage.setItem(resumeKey,JSON.stringify({page,...roomInspection.position(),at:Date.now(),version:readyVersion}));
      switching=true;
      location.reload();
    }catch{}
  }
  let retries=0;
  function scheduleUpdateCheck(delay=1000){
    if(switching||document.hidden)return;
    clearTimeout(updateTimer);
    updateTimer=setTimeout(checkRelease,delay);
  }
  function checkRelease(){
    if(document.hidden||switching||!navigator.onLine||checking)return;
    if(readyVersion)return applyWhenIdle();
    const worker=navigator.serviceWorker.controller;
    if(!worker)return;
    checking=true;
    const channel=new MessageChannel();
    const timer=setTimeout(()=>finish(''),16000);
    function finish(version){
      clearTimeout(timer);channel.port1.close();checking=false;
      if(!version){
        if(retries++<3)scheduleUpdateCheck(5000*retries);
        return;
      }
      retries=0;
      if(version!==runningVersion && /^trial-auto-[1-9]\d*$/.test(version) &&
         Number(version.split('-').pop())>Number(runningVersion.split('-').pop())){
        readyVersion=version;
        applyWhenIdle();
      }
    }
    channel.port1.onmessage=e=>finish(e.data);
    try{worker.postMessage('check-release',[channel.port2]);}catch{finish('')}
  }
  if('serviceWorker' in navigator && location.pathname==='/service-hub-trial/pages.html'){
    restorePosition();
    for(const event of ['pointerdown','keydown','input','compositionstart','touchstart'])
      document.addEventListener(event,()=>{idleSince=Date.now()},{capture:true,passive:true});
    const wake=()=>{retries=0;scheduleUpdateCheck()};
    document.addEventListener('visibilitychange',wake);
    document.addEventListener('resume',wake);
    window.addEventListener('online',wake);
    window.addEventListener('pageshow',wake);
    window.addEventListener('focus',wake);
    navigator.serviceWorker.addEventListener('controllerchange',wake);
    scheduleUpdateCheck();
  }
  let forecastTimer;
  function forecastWhenIdle(){
    clearTimeout(forecastTimer);
    if(document.hidden||roomInspection.hasPending()||!hubNetwork.available()){
      forecastTimer=setTimeout(forecastWhenIdle,5000);return;
    }
    void loadHubForecast();
    forecastTimer=setTimeout(forecastWhenIdle,15*60*1000);
  }
  forecastTimer=setTimeout(forecastWhenIdle,1000);
  window.addEventListener('storage', event=>{
    if(event.key!==meetingConnection.registrationKey)return;
    if(!homePage.hidden) void refreshMeetingHome();
    else if(!hub.querySelector('.mh-service-screen').hidden && !hub.querySelector('dialog[open]')){
      const active=nav.find(button=>button.getAttribute('aria-current')==='page');
      if(active)openScreen(active.dataset.go);
    }
  });
  window.setInterval(()=>{
    if(!document.hidden&&!homePage.hidden&&homeRoomDate!==meetingConnection.today()) void refreshHomeRooms();
    if(!document.hidden&&!homePage.hidden&&!hub.querySelector('dialog[open]')&&(
      homePage.querySelector('.mh-target-date').dateTime!==meetingConnection.today() ||
      (serviceWorkflow.homeData().error&&meetingConnection.registration()))) void refreshMeetingHome();
  },15000);
})();

// Never register on another site, a production path, or a local QA page.
if(location.origin==='https://matsudaya-vp.github.io' && location.pathname==='/service-hub-trial/pages.html' && 'serviceWorker' in navigator){
  navigator.serviceWorker.register('./trial-shell.js',{scope:'./',updateViaCache:'none'})
    .catch(()=>console.warn('オフライン起動の準備ができません。'));
}
