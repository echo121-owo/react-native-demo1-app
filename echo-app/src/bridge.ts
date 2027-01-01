export const HOME = 'https://echo121-owo.github.io/demo1/';
export const MAP = HOME + 'Sub_Page/mail_send_tool/mail_send_tool_main.html';
export const isMap = (url: string) => url.split(/[?#]/)[0] === MAP;

// Install at document start and again at load end. On Android the page may
// already have a reference to navigator.geolocation, so patch it in place.
export const installBridge = String.raw`
(function(){
  if (window !== window.top || location.origin+location.pathname !== '${MAP}') return;
  if (window.__echoGPS) return;
  const send = message => window.ReactNativeWebView.postMessage(JSON.stringify(message));
  let id=0, watch=null, recording=false, pending=false;
  const requests=new Map();
  const toggle=()=>document.getElementById('toggle');
  function sync(){
    pending=false;
    if (!watch) return;
    const active=!!toggle()?.classList.contains('active');
    if(watch.sent && active===recording)return;
    recording=active;

    watch.sent=true;
    watch.token=++id;
    send({type:'watch',id:watch.token,recording,...(recording?window.__echoOrigin?.():{})});
  }
  const methods={
    getCurrentPosition(ok,fail){
      const key=++id;
      requests.set(key,{ok,fail});
      send({type:'once',id:key});
    },
    watchPosition(ok,fail){
      const key=++id;
      watch={ok,fail,key};
      // The site sets the button state immediately after watchPosition.
      pending=true;
      Promise.resolve().then(sync);
      return key;
    },
    clearWatch(key){
      if(watch?.key!==key)return;
      watch=null;
      send({type:'stop'});
    }
  };
  const geo=navigator.geolocation;
  if(geo)Object.assign(geo,methods);
  else Object.defineProperty(navigator,'geolocation',{value:methods});
  function attach(){
    const button=toggle();
    if(!button)return;
    new MutationObserver(()=>{if(!pending)sync()}).observe(button,{attributes:true,attributeFilter:['class']});
    send({type:'ready'});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',attach,{once:true});
  else attach();
  window.__echoFinish=()=>{
    if(!watch || !recording)return false;
    send({type:'finish',id:watch.token});
    return true;
  };
  window.__echoGPS=function(m){
    const request=requests.get(m.id);
    if(request){
      requests.delete(m.id);
      if(m.error)request.fail?.(m.error);
      else request.ok(m.point);
      return;
    }
    if(!watch || watch.token!==m.id)return;
    if(m.error){watch.fail?.(m.error);return}
    if(m.point){watch.ok(m.point);return}
    if(m.retry){toggle().disabled=false;return}
    if(!recording || !m.route)return;
    const cursor=window.__echoTrack(m.route,!!m.finished);
    if(Number.isSafeInteger(cursor))send({type:'ack',id:m.id,cursor});
  };
})();
true;
`;

export function dispatch(message: object) {
  return `if(location.origin+location.pathname===${JSON.stringify(MAP)})window.__echoGPS?.(${JSON.stringify(message)});true;`;
}
