const B=process.env.API||'http://localhost:3000';
const j=async(p,o={},t)=>{const r=await fetch(B+p,{...o,headers:{'Content-Type':'application/json',...(t&&{Authorization:'Bearer '+t})}});return{s:r.status,d:await r.json().catch(()=>null)}};
const login=async e=>(await j('/api/login',{method:'POST',body:JSON.stringify({email:e,password:'Demo#2026'})})).d.token;
(async()=>{let fail=0;const ck=(n,ok)=>{console.log(ok?'✔':'✘',n);if(!ok)fail++};
 for(const[x,y]of[['a','b'],['b','a'],['c','d'],['e','a']]){
  const tx=await login(`admin@${x}.tn`),ty=await login(`admin@${y}.tn`);
  const other=(await j('/api/students',{},ty)).d[0].id,mine=(await j('/api/students',{},tx)).d;
  ck(`${x}: liste limitée à son école`,mine.every(s=>s.name.startsWith(x.toUpperCase()+'-')));
  ck(`${x}→${y}: élève ${other} introuvable`,(await j('/api/students/'+other,{},tx)).s===404);
  ck(`${x}→${y}: paiement refusé`,(await j('/api/payments',{method:'POST',body:JSON.stringify({student_id:other,amt:100})},tx)).s===404);
  ck(`${x}: dashboard limité à son école`,(await j('/api/dashboards/general',{},tx)).d.effectifs.reduce((a,e)=>a+e.n,0)===12);}
 const p=await login('parent@a.tn');ck('parent: un seul enfant',(await j('/api/students',{},p)).d.length===1);
 ck('parent: dashboard interdit',(await j('/api/dashboards/finance',{},p)).s===403);
 process.exit(fail?1:0)})();
