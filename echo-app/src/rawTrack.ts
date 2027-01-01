// Adapt the hosted map in memory before its inline init() closes over soften().
// Both live drawing and restoring an IndexedDB record use this same helper.
export function rawTrackPage(html: string) {
  const page = html
    .replace(
      /function\s+soften\s*\(\s*a\s*,\s*b\s*,\s*c\s*\)\s*\{[^{}]*\}/,
      'function soften(a,b,c){return b;}',
    )
    .replace(
      /(map\.addSource\(\s*['"]track['"]\s*,\s*\{)(\s*type\s*:\s*['"]geojson['"])/,
      '$1tolerance:0,$2',
    );
  if (
    /\bsoften\s*\(/.test(page) &&
    !page.includes('function soften(a,b,c){return b;}')
  ) {
    throw new Error('地图绘线代码已变化，未能关闭平滑处理。');
  }
  return page;
}

// Runs inside init(), with access to the existing map, save format and controls.
// Position, distance and time are authoritative on the native side. Only the
// highlight animates: the full geometry and final marker are visible first.
const renderer = String.raw`
  let highlightFrame, darkFrom=null;
  let legStart,legLayerStart,legOriginPin,stroke=[];

  function clearHighlight(){
    cancelAnimationFrame(highlightFrame);
    if(map.getLayer('echo-progress'))map.removeLayer('echo-progress');
    if(map.getSource('echo-progress'))map.removeSource('echo-progress');
  }
  function highlight(from){
    if(stroke.length-from<2 || !map.getSource('track') ||
       window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)return;
    clearHighlight();
    const coords=stroke.slice(Math.max(0,from-1));
    map.addSource('echo-progress',{type:'geojson',lineMetrics:true,tolerance:0,
      data:{type:'Feature',properties:{},geometry:{type:'LineString',coordinates:coords}}});
    map.addLayer({id:'echo-progress',type:'line',source:'echo-progress',
      layout:{'line-join':'round','line-cap':'round'},
      paint:{'line-width':5,'line-opacity':0}});
    const begin=performance.now();
    function draw(now){
      const t=Math.min(1,Math.max(0,(now-begin)/1400));
      if(t>=1){clearHighlight();return}
      map.setPaintProperty('echo-progress','line-gradient',
        ['step',['line-progress'],'#00cba3',t,'rgba(0,203,163,0)']);
      map.setPaintProperty('echo-progress','line-opacity',Math.min(1,(1-t)*5));
      highlightFrame=requestAnimationFrame(draw);
    }
    highlightFrame=requestAnimationFrame(draw);
  }
  window.__echoOrigin=()=>({started,meters,elapsed});
  window.__echoTrack=(route,finished)=>{
    if(!active || route.offset>segment.length)return;
    if(route.replace && segment.length){
      clearHighlight();
      parts.length=legStart;
      tracks.features.length=legLayerStart;
      segment.length=0;
      darkFrom=null;
      if(legOriginPin){
        pinPoints[0]=route.coordinates[0];
        pins[0].setLngLat(pinPoints[0]);
      }
    }
    const before=segment.length;
    const skip=before-route.offset;
    if(skip>route.coordinates.length)return;
    if(skip<route.coordinates.length){
      dirty=true;
      if(!before){
        legStart=parts.length;
        legLayerStart=tracks.features.length;
        legOriginPin=nextPin===0 || (route.replace && legOriginPin);
        if(!nextPin)pin(route.coordinates[0]);
      }
      const breaks=new Set(route.breaks);
      let highlightFrom=stroke.length;
      for(let i=skip;i<route.coordinates.length;i++){
        if(!segment.length || breaks.has(segment.length)){
          stroke=[];
          highlightFrom=0;
          darkFrom=null;
          parts.push(stroke);
        }
        const point=route.coordinates[i];
        segment.push(point);
        stroke.push(point);
        if(stroke.length===2)tracks.features.push({type:'Feature',properties:{},
          geometry:{type:'LineString',coordinates:stroke}});
      }
      if(dark)darkFrom=darkFrom??highlightFrom;
      else map.getSource('track')?.setData(tracks);
      if(route.latest){
        if(stroke.length>1)last=stroke[stroke.length-2];
        else if(before)last=stroke[0];
        show(route.latest,true);
        if(!dark && !marker.getElement().isConnected)marker.addTo(map);
        if(!dark && follow && !before && segment.length>1)center(last);
      }
      if(!dark)highlight(highlightFrom);
    }
    meters=route.meters;
    elapsed=route.baseTime;
    started=route.started;
    if(!dark){
      el('distance').textContent=(meters/1000).toFixed(2);
      clock();
    }
    if(finished){
      el('toggle').disabled=false;
      pause(true,route.elapsed);
    }
    return segment.length;
  };
`;

// Fail visibly if a future deployed page changes its integration points.
export function nativeMapPage(html: string) {
  let page = rawTrackPage(html.replace(/\r\n/g, '\n'));
  function edit(anchor: string | RegExp, replacement: string) {
    const next = page.replace(anchor, () => replacement);
    if (next === page) throw new Error('地图接口已变化：' + String(anchor));
    page = next;
  }
  edit(
    /function append\(point\)\{[\s\S]*?(?=function show\(pos,save\))/,
    renderer,
  );
  edit('if(save)append(point);', '');
  edit(
    /if\(latest && Date.now\(\)-latest.timestamp<3000\)\{[\s\S]*?\}else report/,
    'report',
  );
  edit(
    'if(active){pause();return}',
    `if(active){
      if(window.__echoFinish?.())el('toggle').disabled=true;
      else pause();
      return;
    }`,
  );
  edit('function pause(mark=true){', 'function pause(mark=true,total){');
  edit(
    'elapsed+=Date.now()-started;',
    'elapsed=total??(elapsed+Date.now()-started);',
  );
  edit(
    'function clearRoute(){',
    'function clearRoute(){clearHighlight();darkFrom=null;',
  );
  edit(
    'dark=false;\n    if(darkFullscreen)',
    `dark=false;
    if(darkFrom!==null){highlight(darkFrom);darkFrom=null}
    if(darkFullscreen)`,
  );
  // New archives keep IEEE-754 coordinates. Old 1e-7 degree Int32 archives
  // still decode normally, including their thumbnails and pause pins.
  edit('new Int32Array(points.length*2)', 'new Float64Array(points.length*2)');
  edit('Math.round(x*1e7)', 'x');
  edit('Math.round(y*1e7)', 'y');
  edit('data[i]/1e7,data[i+1]/1e7', 'data[i]/unit,data[i+1]/unit');
  edit(
    'function unpack(data){',
    'function unpack(data){const unit=data instanceof Float64Array?1:1e7;',
  );
  edit(
    'function preview(data){',
    `function preview(data){
    data=data.map(line=>line instanceof Float64Array?line.map(n=>n*1e7):line);`,
  );
  return page;
}
