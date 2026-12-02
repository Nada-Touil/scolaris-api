// Tests d'isolation multi-écoles + CRUD + conflits d'emploi du temps.
// Local :      node test-isolation.js
// Production : $env:API="https://scolaris-api-t9i2.onrender.com"; node test-isolation.js
// (Optionnel) test direct de la RLS : définir aussi DATABASE_URL.
const B=process.env.API||'http://localhost:3000';
const j=async(p,o={},t)=>{const r=await fetch(B+p,{...o,body:o.body&&JSON.stringify(o.body),headers:{'Content-Type':'application/json',...(t&&{Authorization:'Bearer '+t})}});return{s:r.status,d:await r.json().catch(()=>null)}};
const login=async e=>(await j('/api/login',{method:'POST',body:{email:e,password:process.env.DEMO_PASSWORD||'Demo#2026'}})).d.token;
(async()=>{let fail=0,n=0;const ck=(name,ok)=>{n++;console.log(ok?'✔':'✘',name);if(!ok)fail++};

 console.log('--- Isolation entre écoles (dans les deux sens) ---');
 for(const[x,y]of[['a','b'],['b','a'],['c','d'],['e','a']]){
  const tx=await login(`admin@${x}.tn`),ty=await login(`admin@${y}.tn`);
  const X=x.toUpperCase()+'-',other=(await j('/api/students',{},ty)).d[0].id,mine=(await j('/api/students',{},tx)).d;
  const oc=(await j('/api/classes',{},ty)).d[0].id,ot=(await j('/api/teachers',{},ty)).d[0].id,or=(await j('/api/rooms',{},ty)).d[0].id;
  const myc=(await j('/api/classes',{},tx)).d[0],mys=(await j('/api/subjects',{},tx)).d[0],myt=(await j('/api/teachers',{},tx)).d[0];
  ck(`${x}: liste des élèves limitée à son école`,mine.every(s=>s.name.startsWith(X)));
  ck(`${x}→${y}: élève ${other} introuvable`,(await j('/api/students/'+other,{},tx)).s===404);
  ck(`${x}→${y}: modification de l'élève refusée`,(await j('/api/students/'+other,{method:'PUT',body:{abs_count:0}},tx)).s===404);
  ck(`${x}→${y}: paiement refusé`,(await j('/api/payments',{method:'POST',body:{student_id:other,amt:100}},tx)).s===404);
  ck(`${x}→${y}: message refusé`,(await j('/api/messages',{method:'POST',body:{student_id:other,subject:'x'}},tx)).s===404);
  ck(`${x}→${y}: modification de la classe ${oc} refusée`,(await j('/api/classes/'+oc,{method:'PUT',body:{capacity:99}},tx)).s===404);
  ck(`${x}→${y}: suppression de l'enseignant ${ot} refusée`,(await j('/api/teachers/'+ot,{method:'DELETE'},tx)).s===404);
  ck(`${x}→${y}: créneau avec la salle ${or} refusé`,(await j('/api/timetable',{method:'POST',body:{class_id:myc.id,subject_id:mys.id,teacher_id:myt.id,room_id:or,day:6,seance:6,kind:'Cours'}},tx)).s===404);
  ck(`${x}: enseignants et emploi du temps limités à son école`,(await j('/api/teachers',{},tx)).d.every(t=>t.name.startsWith(X))&&(await j('/api/timetable',{},tx)).d.every(t=>t.teacher.startsWith(X)));
  ck(`${x}: événements et messages limités à son école`,(await j('/api/events',{},tx)).d.every(e=>e.school_id===mine[0].school_id)&&(await j('/api/messages',{},tx)).d.every(m=>m.school_id===mine[0].school_id));
  ck(`${x}: tableau de bord limité à son école`,(await j('/api/dashboards/general',{},tx)).d.effectifs.reduce((a,e)=>a+e.n,0)===mine.length);
 }

 console.log('--- Rôles (RBAC) ---');
 const p=await login('parent@a.tn'),en=await login('enseignant@a.tn'),co=await login('comptable@a.tn');
 ck('parent : un seul enfant',(await j('/api/students',{},p)).d.length===1);
 ck('parent : tableaux de bord interdits',(await j('/api/dashboards/finance',{},p)).s===403);
 ck('parent : emploi du temps de sa classe uniquement',new Set((await j('/api/timetable',{},p)).d.map(t=>t.class)).size===1);
 ck('enseignant : ne peut pas créer de classe',(await j('/api/classes',{method:'POST',body:{name:'Z',capacity:5}},en)).s===403);
 ck('comptable : emploi du temps interdit',(await j('/api/timetable',{},co)).s===403);
 ck('sans jeton : 401',(await j('/api/students')).s===401);

 console.log('--- CRUD, capacité, conflits (école E) ---');
 const t=await login('admin@e.tn');
 const cls=(await j('/api/classes',{method:'POST',body:{name:'TST'+Date.now()%10000,level:'Test',capacity:1}},t));ck('création d\'une classe (capacité 1)',cls.s===201);
 ck('nom de classe en double refusé',(await j('/api/classes',{method:'POST',body:{name:cls.d.name,capacity:3}},t)).s===409);
 const s1=await j('/api/students',{method:'POST',body:{name:'E-Test',cl:cls.d.name}},t);ck('inscription dans la classe',s1.s===201);
 ck('classe complète : 2e inscription refusée',(await j('/api/students',{method:'POST',body:{name:'E-Test2',cl:cls.d.name}},t)).s===409);
 ck('suppression d\'une classe non vide refusée',(await j('/api/classes/'+cls.d.id,{method:'DELETE'},t)).s===409);
 ck('moyenne > 20 refusée',(await j('/api/students/'+s1.d.id,{method:'PUT',body:{avg_grade:25}},t)).s===400);
 const all=(await j('/api/timetable',{},t)).d,tt=all[0];
 ck('emploi du temps : séances S1 à S6 et types Cours/TD/TP',all.every(x=>x.seance>=1&&x.seance<=6&&['Cours','TD','TP'].includes(x.kind))&&new Set(all.map(x=>x.kind)).size===3);
 const dup=await j('/api/timetable',{method:'POST',body:{class_id:tt.class_id,subject_id:tt.subject_id,teacher_id:tt.teacher_id,room_id:tt.room_id,day:tt.day,seance:tt.seance,kind:'TD'}},t);
 ck('conflit d\'emploi du temps détecté (409)',dup.s===409&&dup.d.conflicts.length>=1);
 ck('séance S7 refusée (400)',(await j('/api/timetable',{method:'POST',body:{class_id:tt.class_id,subject_id:tt.subject_id,teacher_id:tt.teacher_id,room_id:tt.room_id,day:1,seance:7,kind:'Cours'}},t)).s===400);
 ck('type de séance inconnu refusé (400)',(await j('/api/timetable',{method:'POST',body:{class_id:tt.class_id,subject_id:tt.subject_id,teacher_id:tt.teacher_id,room_id:tt.room_id,day:6,seance:6,kind:'Atelier'}},t)).s===400);
 const ok=await j('/api/timetable',{method:'POST',body:{class_id:cls.d.id,subject_id:tt.subject_id,teacher_id:tt.teacher_id,room_id:tt.room_id,day:6,seance:6,kind:'TP'}},t);
 ck('séance libre acceptée (201)',ok.s===201);
 const parCl={};all.forEach(x=>parCl[x.class]=(parCl[x.class]||0)+1);
 ck('emploi du temps rempli : 17 séances par classe de démo',['CP','CE1','CE2'].every(c=>parCl[c]===17));
 const ev=(await j('/api/events',{},t)).d;
 ck('évaluations à la tunisienne (DM / DC / DS)',ev.length>=3&&ev.every(e=>['Devoir à la maison','Devoir de contrôle','Devoir de synthèse','Oral'].includes(e.type)));
 ck('ancien type « Examen » refusé (400)',(await j('/api/events',{method:'POST',body:{type:'Examen',title:'x',cl:'CP',date:'2026-12-20'}},t)).s===400);
 ck('suppression du créneau',(await j('/api/timetable/'+ok.d.id,{method:'DELETE'},t)).s===200);
 ck('suppression logique de l\'élève',(await j('/api/students/'+s1.d.id,{method:'DELETE'},t)).s===200);
 ck('suppression de la classe vide',(await j('/api/classes/'+cls.d.id,{method:'DELETE'},t)).s===200);
 ck('tableau de bord salles : 0 conflit',(await j('/api/dashboards/salles',{},t)).d.conflits[0].n===0);
 for(const d of['general','finance','pedagogie','absences','rh','inscriptions','communications','salles','risques','strategie'])ck(`tableau de bord « ${d} » répond`,(await j('/api/dashboards/'+d,{},t)).s===200);

 if(process.env.DATABASE_URL){
  console.log('--- Deuxième barrière : Row Level Security (directement dans PostgreSQL) ---');
  const{Client}=require('pg'),c=new Client({connectionString:process.env.DATABASE_URL,ssl:process.env.PGSSL==='true'?{rejectUnauthorized:false}:false});await c.connect();
  for(const tb of['students','payments','events','messages','classes','subjects','teachers','rooms','timetable','seed_meta']){
   await c.query('BEGIN');await c.query("select set_config('app.school_id','1',true)");
   const r=(await c.query(`select count(*) filter(where school_id<>1)::int autres,count(*)::int tout from ${tb}`)).rows[0];await c.query('ROLLBACK');
   const none=(await c.query(`select count(*)::int n from ${tb}`)).rows[0].n;
   ck(`RLS ${tb} : école 1 ne voit que ses lignes, sans école = 0 ligne`,r.autres===0&&r.tout>0&&none===0);
  }
  await c.end();
 }
 console.log(`\n${n-fail}/${n} vérifications réussies`);process.exit(fail?1:0)})().catch(e=>{console.error(e);process.exit(1)});
