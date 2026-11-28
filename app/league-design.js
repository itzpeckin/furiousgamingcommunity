(function leagueDesign(){
  'use strict';
  const root=document.documentElement;
  const preference='franchisehq:league-theme';
  const clubs=new Set('ari atl bal buf car chi cin cle dal den det gb hou ind jax kc lac lar lv mia min ne no nyg nyj phi pit sea sf tb ten was'.split(' '));
  const previewMatchups=new Set('bal-cin buf-mia chi-gb dal-phi det-min hou-jax ind-ten kc-den lar-ari sea-sf'.split(' '));
  // Each division sheet has four team columns and two photographed views per team.
  // Row one faces right (away). Row two faces left (home).
  const portraits=new Map();
  for(const [division,teams] of Object.entries({
    'afc-east':'buf mia ne nyj','afc-north':'bal cin cle pit',
    'afc-south':'hou jax ind ten','afc-west':'kc den lac lv',
    'nfc-east':'dal phi nyg was','nfc-north':'chi gb det min',
    'nfc-south':'atl car no tb','nfc-west':'sea sf lar ari'
  })){
    teams.split(' ').forEach((team,column)=>portraits.set(team,{division,column}));
  }
  const teamCode=value=>{
    const key=String(value||'').trim().toLowerCase();
    return ({wsh:'was',la:'lar',jac:'jax',oak:'lv',sd:'lac',stl:'lar'})[key]||key;
  };
  function teamLogo(value){
    const code=teamCode(value);
    return clubs.has(code)?'/assets/league-design/teams/'+code+'.svg':'';
  }
  function matchupPhoto(away,home){
    const a=teamCode(away),b=teamCode(home);
    const key=a+'-'+b;
    return previewMatchups.has(key)?'/assets/league-design/matchups/'+key+'.webp':'';
  }
  function matchupArtwork(away,home){
    const photo=matchupPhoto(away,home);
    if(photo)return '<img class="matchup-photo" src="'+photo+'" alt="">';
    const a=teamCode(away),b=teamCode(home);
    if(!portraits.has(a)||!portraits.has(b)||a===b)return '';
    function portrait(team,side){
      const {division,column}=portraits.get(team);
      return '<span class="matchup-player" data-photo-team="'+team+'" data-photo-side="'+side+'" style="background-image:url(/assets/league-design/faceoffs/'+division+'.webp);background-position-x:'+column/3*100+'%"></span>';
    }
    return '<div class="matchup-photo matchup-pair" aria-hidden="true"><div class="matchup-frame">'+portrait(a,'away')+portrait(b,'home')+'</div></div>';
  }
  const collator=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});
  function comparable(value){
    if(value==null)return null;
    const s=String(value).trim().replace(/−/g,'-');
    if(!s||/^(?:—|–|-|n\/a|unavailable|unknown)$/i.test(s))return null;
    const number=s.replace(/[$,%\s]/g,'').match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+))([KMB])?$/i);
    if(number)return Number(number[1])*({K:1e3,M:1e6,B:1e9}[number[2]?.toUpperCase()]||1);
    const streak=/^([wlt])(\d+)$/i.exec(s);
    if(streak)return Number(streak[2])*({W:1,L:-1,T:0}[streak[1].toUpperCase()]);
    const record=/^(\d+)\s*[-–]\s*(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(s);
    if(record){const [w,l,t]=record.slice(1).map(n=>Number(n||0));return (w+t/2)/Math.max(1,w+l+t);}
    if(/^(?:\d{4}-\d\d-\d\d|\d{1,2}\/\d{1,2}\/\d{4}|[A-Za-z]{3,9} \d{1,2}, \d{4})/.test(s)){
      const date=Date.parse(s);if(Number.isFinite(date))return date;
    }
    return s;
  }
  function compare(left,right,direction){
    const a=comparable(left),b=comparable(right);
    if(a===null||b===null)return a===b?0:a===null?1:-1;
    return direction*(typeof a==='number'&&typeof b==='number'?a-b:collator.compare(String(a),String(b)));
  }
  window.FranchiseHQDesign=Object.freeze({teamLogo,matchupPhoto,matchupArtwork,compare});
  let saved;
  try{saved=localStorage.getItem(preference);}catch{}
  function theme(value){
    root.dataset.theme=value==='light'?'light':'dark';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content',root.dataset.theme==='light'?'#f5f7fa':'#0b0e14');
    const control=document.querySelector('[data-league-theme]');
    if(control)control.textContent=root.dataset.theme==='light'?'☾  Dark mode':'☀  Light mode';
  }
  theme(saved);
  document.addEventListener('DOMContentLoaded',()=>{
    theme(root.dataset.theme);
    const statusSelector='details.hq-status-pop';
    function statusAt(event){return event.target.closest?.(statusSelector)}
    document.addEventListener('pointerover',event=>{
      const panel=statusAt(event);
      if(panel&&event.pointerType==='mouse'&&!panel.contains(event.relatedTarget))panel.open=true;
    });
    document.addEventListener('pointerout',event=>{
      const panel=statusAt(event);
      if(panel&&event.pointerType==='mouse'&&!panel.contains(event.relatedTarget)&&!panel.contains(document.activeElement))panel.open=false;
    });
    document.addEventListener('click',event=>{
      for(const panel of document.querySelectorAll(statusSelector+'[open]')){
        if(!panel.contains(event.target))panel.open=false;
      }
    });
    document.addEventListener('keydown',event=>{
      if(event.key!=='Escape')return;
      for(const panel of document.querySelectorAll(statusSelector+'[open]')){
        if(panel.contains(document.activeElement))panel.querySelector('summary').focus();
        panel.open=false;
      }
    });
    document.querySelector('[data-league-theme]').addEventListener('click',()=>{
      theme(root.dataset.theme==='light'?'dark':'light');
      try{localStorage.setItem(preference,root.dataset.theme);}catch{}
    });
    window.addEventListener('storage',event=>{if(event.key===preference)theme(event.newValue);});
    const established=document.querySelector('[data-league-established]');
    if(established && location.pathname.split('/')[2]==='furious-gaming-community')established.hidden=false;
    const nav=document.querySelector('[data-nav-list]');
    let openGroup,teamRequest=0;
    const base=()=>location.pathname.match(/^\/leagues\/[^/]+/)?.[0]||location.pathname;
    function link(text,route){
      const a=document.createElement('a');
      a.textContent=text;a.dataset.route=route;a.href=base()+'#'+route;
      return a;
    }
    async function loadTeams(panel){
      const serial=++teamRequest;
      const locationAtStart=base();
      try{
        const rows=await window.FranchiseHQ.liveData.getTeams();
        if(serial!==teamRequest||base()!==locationAtStart)return;
        const conferences=new Map();
        for(const team of rows){
          if(!team.id)continue;
          const conference=String(team.conference||team.source?.conferenceName||'').trim();
          const rawDivision=String(team.division||team.source?.divisionName||'').trim();
          const division=rawDivision.toUpperCase().startsWith(conference.toUpperCase()+' ')
            ?rawDivision.slice(conference.length+1):rawDivision;
          if(!conferences.has(conference))conferences.set(conference,new Map());
          const divisions=conferences.get(conference);
          if(!divisions.has(division))divisions.set(division,[]);
          divisions.get(division).push(team);
        }
        const content=document.createDocumentFragment();
        for(const [name,divisions] of [...conferences].sort(([a],[b])=>collator.compare(a,b))){
          const section=document.createElement('section');
          const heading=document.createElement('h2');
          heading.textContent=name||'Teams';
          const grid=document.createElement('div');
          grid.className='league-division-grid';
          section.append(heading,grid);
          for(const [division,teams] of [...divisions].sort(([a],[b])=>collator.compare(a,b))){
            const column=document.createElement('div');
            if(division){
              const label=document.createElement('h3');label.textContent=division;column.append(label);
            }
            for(const t of teams.sort((a,b)=>collator.compare(a.city||a.displayName,b.city||b.displayName))){
              const full=t.displayName||t.nickname||t.abbreviation||String(t.id);
              const cityPrefix=t.city?t.city.trim()+' ':'';
              const label=cityPrefix&&full.toLowerCase().startsWith(cityPrefix.toLowerCase())?full.slice(cityPrefix.length):full;
              const item=link(label,'teams/'+t.id);
              const url=teamLogo(t.abbreviation)||t.logo||t.source?.logoUrl;
              if(url){
                const img=document.createElement('img');img.alt='';img.src=url;
                img.width=22;img.height=20;item.prepend(img);
              }
              column.append(item);
            }
            grid.append(column);
          }
          content.append(section);
        }
        panel.replaceChildren(content);
        if(!conferences.size)panel.append(link('Team directory','teams'));
      }catch{if(serial===teamRequest)panel.replaceChildren(link('Team directory','teams'));}
    }
    function close(){
      if(!openGroup)return;
      openGroup.querySelector('.league-flyout').hidden=true;
      openGroup.querySelector('button').setAttribute('aria-expanded','false');
      openGroup=null;
    }
    function positionMenu(){
      if(!openGroup)return;
      const panel=openGroup.querySelector('.league-flyout');
      const bar=nav.getBoundingClientRect(), anchor=openGroup.getBoundingClientRect();
      panel.style.left=Math.max(0,Math.min(anchor.left-bar.left,nav.clientWidth-panel.offsetWidth))+'px';
      panel.style.top=(anchor.bottom-bar.top-nav.clientTop)+'px';
    }
    new ResizeObserver(positionMenu).observe(nav);
    function open(group){
      if(openGroup===group)return;
      close();openGroup=group;
      const panel=group.querySelector('.league-flyout');
      group.querySelector('button').setAttribute('aria-expanded','true');
      if(group.dataset.navGroup==='teams'){
        if(!panel.children.length)panel.append(link('Team directory','teams'));
        loadTeams(panel);
      }else{
        const views=[['league','League'],['conference','Conference'],['division','Division'],['playoffs','Playoff Picture'],['confidence','Confidence Pool'],['history','GM History']];
        panel.replaceChildren(...views.filter(([v])=>!window.__FHQ_PUBLIC_VIEW__?.readOnly||!['confidence','history'].includes(v)).map(([v,name])=>link(name,'standings/'+v)));
      }
      panel.hidden=false;
      positionMenu();
    }
    for(const group of nav.querySelectorAll('[data-nav-group]')){
      const trigger=group.querySelector('button');
      group.addEventListener('pointerenter',e=>{if(e.pointerType!=='touch')open(group);});
      group.addEventListener('pointerleave',e=>{if(e.pointerType!=='touch'&&!group.contains(document.activeElement))close();});
      group.addEventListener('focusout',e=>{if(openGroup===group&&!group.contains(e.relatedTarget))close();});
      trigger.addEventListener('click',()=>openGroup===group?close():open(group));
      group.addEventListener('keydown',e=>{if(e.key==='ArrowDown'){
        e.preventDefault();open(group);group.querySelector('.league-flyout a')?.focus();
      }});
    }
    document.addEventListener('keydown',e=>{if(e.key==='Escape'&&openGroup){const t=openGroup.querySelector('button');close();t.focus();}});
    document.addEventListener('pointerdown',e=>{if(!openGroup?.contains(e.target))close();});
    nav.addEventListener('click',e=>{if(e.target.closest('a'))close();});
    window.addEventListener('popstate',close);
    window.addEventListener('hashchange',close);
    window.addEventListener('franchisehq:league-tenant-changed',()=>{teamRequest++;close();document.getElementById('league-menu-teams').replaceChildren();});
    document.addEventListener('click',e=>{
      const step=e.target.closest('[data-ribbon-shift]');
      if(step){const rail=document.getElementById('games');rail?.scrollBy({left:Number(step.dataset.ribbonShift)*rail.clientWidth*.82,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});}
    });
    const sorts=new WeakMap();
    const prepHead=table=>{
      const head=table.tHead;
      if(!head)return;
      const grid=[];
      for(const [r,row] of Array.from(head.rows).entries()){
        grid[r]||=[];let column=0;
        for(const cell of row.cells){
          while(grid[r][column])column++;
          for(let y=r;y<r+(cell.rowSpan||1);y++){
            grid[y]||=[];for(let x=column;x<column+cell.colSpan;x++)grid[y][x]=cell;
          }
          column+=cell.colSpan;
        }
      }
      for(const [column,th] of (grid.at(-1)||[]).entries()){
        if(!th||th.colSpan!==1)continue;
        const native=th.querySelector('button,a,input,select');
        if(native){
          if(native.tagName==='BUTTON'&&!native.hasAttribute('data-league-sort')){
            native.classList.add('league-native-sort');
            if(native.classList.contains('is-active'))th.setAttribute('aria-sort',/[▲↑]/.test(native.textContent)?'ascending':'descending');
          }
          continue;
        }
        const label=th.textContent.trim();if(!label)continue;
        const b=document.createElement('button');b.type='button';b.className='league-sort';
        b.dataset.leagueSort=String(column);b.setAttribute('aria-label','Sort by '+label);
        b.append(...th.childNodes);th.append(b);
      }
      if(table.dataset.directoryOrder){
        const order=table.dataset.directoryOrder;
        const selected=/^column-(\d+)-(asc|desc)$/.exec(order);
        const [c,d]=selected?[Number(selected[1]),selected[2]]:({'overall-desc':[2,'desc'],'age-asc':[3,'asc'],'name-asc':[0,'asc']}[order]||[-1,'asc']);
        for(const [i,th] of grid.at(-1).entries())if(i===c)th.setAttribute('aria-sort',d==='asc'?'ascending':'descending');else th.removeAttribute('aria-sort');
      }
    };
    function sortBody(table,column,direction){
      for(const body of table.tBodies){
        const rows=Array.from(body.rows);
        const key=row=>{
          const cell=row.cells[column];
          return cell?.dataset.sortValue??cell?.querySelector('strong,.stats-player-link')?.textContent??cell?.querySelector('input,select')?.value??cell?.textContent;
        };
        // Retain separators, expanded details, and placeholders in their original groups.
        let start=0;
        for(let end=0;end<=rows.length;end++){
          if(end<rows.length && !Array.from(rows[end].cells).some(c=>c.colSpan>1))continue;
          const group=rows.slice(start,end);
          const sorted=group.map(row=>({row,key:key(row)})).sort((x,y)=>compare(x.key,y.key,direction)).map(x=>x.row);
          if(sorted.some((row,i)=>group[i]!==row)){
            const frag=document.createDocumentFragment();frag.append(...sorted);body.insertBefore(frag,rows[end]||null);
          }
          start=end+1;
        }
      }
    }
    document.addEventListener('click',event=>{
      const b=event.target.closest('[data-league-sort]');if(!b)return;
      const table=b.closest('table'),th=b.closest('th'),col=Number(b.dataset.leagueSort);
      const previous=th.getAttribute('aria-sort');
      const dir=previous==='ascending'?-1:previous==='descending'?1:/^(?:w|wins|pct|w-l|pf|diff|ovr|points|total contract|yards|tds?|ints?|sacks|tackles)$/i.test(b.textContent.trim())?-1:1;
      if(table.matches('.player-directory-table')&&window.FGC_APP?.sortPlayerDirectory){
        window.FGC_APP.sortPlayerDirectory(col,dir===1?'asc':'desc');prepHead(table);return;
      }
      sorts.set(table,{col,dir});sortBody(table,col,dir);
      for(const header of table.tHead.querySelectorAll('[aria-sort]'))header.removeAttribute('aria-sort');
      th.setAttribute('aria-sort',dir===1?'ascending':'descending');
    });
    const scan=node=>{
      if(node.matches?.('table'))prepHead(node);
      for(const table of node.querySelectorAll?.('table')||[])prepHead(table);
    };
    scan(document);
    const observer=new MutationObserver(records=>{
      const targets=new Set();
      for(const change of records){
        const table=change.target.closest?.('table');if(table)targets.add(table);
        for(const n of change.addedNodes)if(n.nodeType===1&&!table)scan(n);
      }
      for(const table of targets)if(table.isConnected){
        prepHead(table);const order=sorts.get(table);if(order)sortBody(table,order.col,order.dir);
      }
    });
    observer.observe(document.body,{childList:true,subtree:true});
  },{once:true});
})();
