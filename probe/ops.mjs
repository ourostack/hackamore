import net from 'node:net'; import {spawn,execFileSync} from 'node:child_process'; import fs from 'node:fs';
const bin=process.argv[2]; const s=`/tmp/p${process.pid}.sock`; const wait=ms=>new Promise(r=>setTimeout(r,ms));
const sh=(b,a)=>{try{return execFileSync(b,a,{encoding:'utf8',stdio:['ignore','pipe','ignore']})}catch(e){return e.stdout||''}};
sh('/usr/bin/open',['-a','TextEdit']); await wait(4000);
const p=spawn(bin,['--socket',s],{stdio:'ignore'}); let ex=null;p.on('exit',(c,g)=>ex=g||c); while(!fs.existsSync(s))await wait(50); await wait(300);
const m=()=>{const n={};for(const l of sh('/usr/sbin/lsof',['-a','-U','-p',String(p.pid)]).trim().split('\n').slice(1)){const k=l.includes('.sock')?'agent.sock':l.trim().split(/\s+/).pop().replace(/0x\w+/,'0x');n[k]=(n[k]||0)+1}
 return JSON.stringify({mem:sh('/usr/bin/footprint',['-p',String(p.pid)]).match(/Footprint: (.*?) \(/)?.[1],threads:sh('/bin/ps',['-M','-p',String(p.pid)]).trim().split('\n').length-1,sockets:n,ended:ex})};
const conn=()=>new Promise(ok=>{const c=net.connect(s);c.on('error',()=>ok(null));c.once('connect',()=>ok(c));});
const req=(c,o)=>Promise.race([wait(15000).then(()=>'{"error":"timeout"}'),new Promise(r=>{let b='';const f=d=>{b+=d;if(b.endsWith('\n')){c.off('data',f);r(b)}};c.on('data',f);c.write(JSON.stringify({id:1,...o})+'\n')})]);
let c=await conn(); console.log('trust',await req(c,{op:'trust'})); const apps=JSON.parse(await req(c,{op:'apps'})).apps; console.log(apps.map(a=>a.name+':'+a.pid).join(' '));
const pid=(apps.find(a=>/TextEdit/.test(a.name))||apps[0]).pid;
console.log('start',m());
const N=60;
for(const o of [{op:'idle'},{op:'appwindows',pid},{op:'tree',pid,menus:true},{op:'menus',pid},{op:'extras',pid},{op:'sysfocus'},{op:'perform',pid,path:'m1',action:'AXCancel'},{op:'set',pid,path:'w0',attr:'AXPosition',value:{x:90,y:90}},{op:'focus',pid,path:'w0.0'},{op:'raise',pid,window:0},{op:'key',combo:'escape',pid},{op:'key',combo:'escape'},{op:'type',text:'a',pid},{op:'click',x:5,y:500},{op:'scroll',x:300,y:300,dy:1},{op:'open',path:'/System/Applications/TextEdit.app',activate:true}]){
 let r; for(let i=0;i<N;i++) r=await req(c,o); console.log(JSON.stringify(o).slice(0,60),'x'+N,String(r).trim().slice(0,90),m()); }
c.destroy();await wait(1500);console.log('client gone',m());
for(let i=0;i<100;i++){c=await conn();if(!c)break;await req(c,{op:'tree',pid});await req(c,{op:'key',combo:'escape',pid});c.destroy();}await wait(1500);console.log('100 clients, tree and key each',m());
p.kill('SIGKILL');process.exit(0)
