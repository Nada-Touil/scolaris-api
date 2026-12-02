const express=require('express'),path=require('path'),{Pool}=require('pg'),bcrypt=require('bcryptjs'),jwt=require('jsonwebtoken'),helmet=require('helmet'),rateLimit=require('express-rate-limit');

// En production (Render définit RENDER=true), on refuse de démarrer sans secret JWT.
if(!process.env.JWT_SECRET&&process.env.RENDER){console.error('JWT_SECRET manquant');process.exit(1)}
const SECRET=process.env.JWT_SECRET||'dev-secret';
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.PGSSL==='true'?{rejectUnauthorized:false}:false,max:10});
const app=express();
app.set('trust proxy',1);                                    // indispensable derrière le proxy Render
app.use(helmet({contentSecurityPolicy:false}),express.json({limit:'100kb'}),express.static(path.join(__dirname,'public')));
app.use('/api',rateLimit({windowMs:60000,max:600,standardHeaders:true,legacyHeaders:false}));   // protection contre la surcharge
app.get('/health',(q,s)=>s.send('ok'));

// ---------- Sécurité : authentification, rôles, isolation ----------
// L'école vient du jeton signé, jamais d'un paramètre de la requête.
const auth=(q,s,n)=>{try{q.u=jwt.verify((q.headers.authorization||'').slice(7),SECRET);n()}catch{s.status(401).json({error:'Non authentifié'})}};
const allow=(...r)=>(q,s,n)=>r.includes(q.u.role)?n():s.status(403).json({error:'Accès refusé'});
const ERR={'23505':[409,'Ce nom ou ce matricule existe déjà dans votre école'],'23514':[400,'Valeur hors limites'],'22P02':[400,'Valeur invalide'],'22007':[400,'Date invalide'],'22008':[400,'Date invalide']};
const h=f=>(q,s)=>f(q,s).catch(e=>{const k=ERR[e.code];if(k)return s.status(k[0]).json({error:k[1]});console.error(e);s.status(500).json({error:'Erreur serveur'})});
// Chaque requête s'exécute dans une transaction où app.school_id est fixé -> la RLS filtre tout.
async function db(q,fn){const c=await pool.connect();try{await c.query('BEGIN');await c.query("select set_config('app.school_id',$1,true)",[String(q.u.school_id)]);const r=await fn(c);await c.query('COMMIT');return r}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}}
const own=u=>['parent','eleve'].includes(u.role);
const STAFF=['admin','directeur','enseignant','comptable'];
const aud=(c,q,a,d)=>c.query('insert into audit_log(school_id,user_id,action,detail) values($1,$2,$3,$4)',[q.u.school_id,q.u.id,a,JSON.stringify(d)]);
const int=(v,min,max)=>Number.isInteger(+v)&&v!==''&&v!==null&&+v>=min&&+v<=max;
const str=(v,max)=>typeof v==='string'&&v.trim().length>0&&v.length<=max;

// ---------- Connexion ----------
app.post('/api/login',rateLimit({windowMs:60000,max:100}),h(async(q,s)=>{
  const u=(await pool.query('select * from users where email=$1',[String(q.body.email||'').trim().toLowerCase()])).rows[0];
  if(!u||!bcrypt.compareSync(String(q.body.password||''),u.password_hash))return s.status(401).json({error:'Identifiants incorrects'});
  const school=(await pool.query('select name,plan,status from schools where id=$1',[u.school_id])).rows[0];
  if(school&&school.status==='suspended')return s.status(403).json({error:'École suspendue'});
  s.json({token:jwt.sign({id:u.id,school_id:u.school_id,role:u.role,sid:u.student_id},SECRET,{expiresIn:'8h'}),role:u.role,school:school&&{name:school.name,plan:school.plan}})}));
app.get('/api/me',auth,h(async(q,s)=>{const sc=(await pool.query('select name,plan from schools where id=$1',[q.u.school_id])).rows[0];s.json({role:q.u.role,sid:q.u.sid,school:sc})}));

// ---------- Élèves (CRUD, suppression logique, capacité des classes) ----------
// Vérifie que la classe existe dans l'école et qu'il reste une place.
async function checkClass(c,name,exceptId){
  const k=(await c.query('select capacity from classes where name=$1 and deleted_at is null',[name])).rows[0];
  if(!k)return'Classe inconnue';
  const n=(await c.query('select count(*)::int n from v_students where cl=$1 and id<>coalesce($2,0)',[name,exceptId||null])).rows[0].n;
  return n>=k.capacity?`Classe ${name} complète (${n}/${k.capacity})`:null}
app.get('/api/students',auth,h(async(q,s)=>s.json(await db(q,async c=>(await c.query(own(q.u)?'select * from v_students where id=$1':'select * from v_students where $1::int is null order by id',[own(q.u)?q.u.sid:null])).rows))));
app.get('/api/students/:id',auth,h(async(q,s)=>{const r=await db(q,async c=>(await c.query('select * from v_students where id=$1',[q.params.id])).rows[0]);
  if(!r||(own(q.u)&&r.id!==q.u.sid))return s.status(404).json({error:'Introuvable'});s.json(r)}));
app.post('/api/students',auth,allow('admin'),h(async(q,s)=>{const{name,cl,matricule,origin}=q.body;
  if(!str(name,200)||!str(cl,10))return s.status(400).json({error:'Nom et classe requis'});
  const r=await db(q,async c=>{const e=await checkClass(c,cl);if(e)return{e};
    const x=(await c.query('insert into students(school_id,matricule,name,cl,origin) values($1,$2,$3,$4,$5) returning *',[q.u.school_id,str(matricule,20)?matricule.trim():'M'+Date.now().toString().slice(-7),name.trim(),cl,str(origin,50)?origin.trim():'Tunis'])).rows[0];
    await aud(c,q,'student.create',{id:x.id});return x});
  r.e?s.status(409).json({error:r.e}):s.status(201).json(r)}));
app.put('/api/students/:id',auth,allow('admin','enseignant'),h(async(q,s)=>{
  let{name,cl,abs_count,avg_grade}=q.body;
  if(q.u.role==='enseignant'){name=undefined;cl=undefined}        // un enseignant ne modifie que notes et absences
  if(avg_grade!=null&&!(+avg_grade>=0&&+avg_grade<=20))return s.status(400).json({error:'Moyenne entre 0 et 20'});
  if(abs_count!=null&&!int(abs_count,0,365))return s.status(400).json({error:'Absences invalides'});
  if(name!=null&&!str(name,200))return s.status(400).json({error:'Nom invalide'});
  const r=await db(q,async c=>{const cur=(await c.query('select * from v_students where id=$1',[q.params.id])).rows[0];if(!cur)return null;
    if(cl!=null&&cl!==cur.cl){const e=await checkClass(c,cl,cur.id);if(e)return{e}}
    const x=(await c.query('update students set name=coalesce($2,name),cl=coalesce($3,cl),abs_count=coalesce($4,abs_count),avg_grade=coalesce($5,avg_grade) where id=$1 and deleted_at is null returning *',[cur.id,name??null,cl??null,abs_count??null,avg_grade??null])).rows[0];
    await aud(c,q,'student.update',{id:x.id,avant:{avg:cur.avg_grade,abs:cur.abs_count,cl:cur.cl},apres:{avg:x.avg_grade,abs:x.abs_count,cl:x.cl}});return x});
  if(!r)return s.status(404).json({error:'Introuvable'});r.e?s.status(409).json({error:r.e}):s.json(r)}));
app.delete('/api/students/:id',auth,allow('admin'),h(async(q,s)=>{const r=await db(q,async c=>{const x=(await c.query('update students set deleted_at=now() where id=$1 and deleted_at is null returning id',[q.params.id])).rows[0];if(x)await aud(c,q,'student.delete',{id:x.id});return x});
  r?s.json({ok:true}):s.status(404).json({error:'Introuvable'})}));

// ---------- Paiements (+ message automatique au parent) ----------
const MODES=['Espèces','Virement','Chèque','Mobile money'];
app.get('/api/payments',auth,allow('admin','comptable','directeur','parent'),h(async(q,s)=>s.json(await db(q,async c=>(await c.query("select id,school_id,student_id,amt,mode,to_char(date,'YYYY-MM-DD') date from payments where ($1::int is null or student_id=$1) order by id desc",[q.u.role==='parent'?q.u.sid:null])).rows))));
app.post('/api/payments',auth,allow('admin','comptable'),h(async(q,s)=>{
  const{student_id,amt}=q.body,mode=MODES.includes(q.body.mode)?q.body.mode:'Espèces';
  if(!int(amt,1,100000))return s.status(400).json({error:'Montant invalide'});
  const r=await db(q,async c=>{
    const st=(await c.query('select * from v_students where id=$1',[student_id])).rows[0];if(!st)return null;
    await c.query('insert into payments(school_id,student_id,amt,mode) values($1,$2,$3,$4)',[q.u.school_id,st.id,+amt,mode]);
    const paid=(await c.query('select coalesce(sum(amt),0)::int p from payments where student_id=$1',[st.id])).rows[0].p,reste=st.fee-paid;
    await c.query("insert into messages(school_id,student_id,subject,body,sender) values($1,$2,'Paiement reçu',$3,'Comptabilité')",[q.u.school_id,st.id,`Montant : ${+amt} DT (${mode}). Nouveau solde : ${reste} DT.`]);
    await aud(c,q,'payment.create',{student_id:st.id,amt:+amt});
    return{reste}});
  if(!r)return s.status(404).json({error:'Introuvable'});s.status(201).json(r)}));

// ---------- Devoirs, contrôles, examens, oraux (calendrier) ----------
// Évaluations à la tunisienne
const EV_TYPES=['Devoir à la maison','Devoir de contrôle','Devoir de synthèse','Oral'];
app.get('/api/events',auth,h(async(q,s)=>s.json(await db(q,async c=>(await c.query("select id,school_id,type,title,cl,to_char(date,'YYYY-MM-DD') date from events where deleted_at is null order by date")).rows))));
app.post('/api/events',auth,allow('admin','enseignant'),h(async(q,s)=>{const{type,title,cl,date}=q.body;
  if(!EV_TYPES.includes(type)||!str(title,200)||!/^\d{4}-\d{2}-\d{2}$/.test(date||''))return s.status(400).json({error:'Type, titre et date requis'});
  const r=await db(q,async c=>{if(!(await c.query('select 1 from classes where name=$1 and deleted_at is null',[cl])).rowCount)return null;
    const x=(await c.query("insert into events(school_id,type,title,cl,date) values($1,$2,$3,$4,$5) returning id,type,title,cl,to_char(date,'YYYY-MM-DD') date",[q.u.school_id,type,title.trim(),cl,date])).rows[0];
    await aud(c,q,'event.create',{id:x.id});return x});
  r?s.status(201).json(r):s.status(404).json({error:'Classe introuvable'})}));
app.delete('/api/events/:id',auth,allow('admin','enseignant'),h(async(q,s)=>{const r=await db(q,async c=>{const x=(await c.query('update events set deleted_at=now() where id=$1 and deleted_at is null returning id',[q.params.id])).rows[0];if(x)await aud(c,q,'event.delete',{id:x.id});return x});
  r?s.json({ok:true}):s.status(404).json({error:'Introuvable'})}));

// ---------- Messagerie : pas de route UPDATE/DELETE -> messages immuables ----------
app.get('/api/messages',auth,h(async(q,s)=>s.json(await db(q,async c=>(await c.query(own(q.u)?'select * from messages where student_id=$1 order by id desc':'select * from messages where $1::int is null order by id desc',[own(q.u)?q.u.sid:null])).rows))));
app.post('/api/messages',auth,allow('admin','enseignant','directeur'),h(async(q,s)=>{const{student_id,subject,body}=q.body;
  if(!str(subject,200)||(body!=null&&String(body).length>5000))return s.status(400).json({error:'Objet requis'});
  const r=await db(q,async c=>{if(!(await c.query('select 1 from v_students where id=$1',[student_id])).rowCount)return null;
    return(await c.query('insert into messages(school_id,student_id,subject,body,sender) values($1,$2,$3,$4,$5) returning *',[q.u.school_id,student_id,subject.trim(),String(body||''),q.u.role])).rows[0]});
  r?s.status(201).json(r):s.status(404).json({error:'Introuvable'})}));

// ---------- CRUD générique : classes, matières, enseignants, salles ----------
// Chaque entité : liste (lecture), ajout / modification / suppression logique (admin), journal d'audit.
const ENT={
 classes:{list:`select c.id,c.name,c.level,c.capacity,(select count(*)::int from v_students s where s.cl=c.name) effectif from classes c where c.deleted_at is null order by c.name`,
   fields:{name:v=>str(v,10),level:v=>v==null||String(v).length<=30,capacity:v=>int(v,1,500)},req:['name','capacity'],
   inUse:`select (select count(*) from v_students s join classes c on c.name=s.cl where c.id=$1)+(select count(*) from timetable where class_id=$1 and deleted_at is null) n`,
   // renommer une classe met à jour ses élèves et ses devoirs
   onUpdate:async(c,old,x)=>{if(old.name!==x.name){await c.query('update students set cl=$2 where cl=$1',[old.name,x.name]);await c.query('update events set cl=$2 where cl=$1',[old.name,x.name])}},
   check:async(c,x)=>{const n=(await c.query('select count(*)::int n from v_students where cl=$1',[x.name])).rows[0].n;return x.capacity<n?`Capacité inférieure à l'effectif actuel (${n})`:null}},
 subjects:{list:`select id,name,coef from subjects where deleted_at is null order by name`,
   fields:{name:v=>str(v,80),coef:v=>+v>0&&+v<=10},req:['name','coef'],
   inUse:`select (select count(*) from teachers where subject_id=$1 and deleted_at is null)+(select count(*) from timetable where subject_id=$1 and deleted_at is null) n`},
 teachers:{list:`select t.id,t.name,t.subject_id,s.name subject,t.max_hours,(select count(*)*1.5 from timetable x where x.teacher_id=t.id and x.deleted_at is null)::float8 hours from teachers t left join subjects s on s.id=t.subject_id where t.deleted_at is null order by t.name`,
   fields:{name:v=>str(v,120),subject_id:v=>v==null||v===''||int(v,1,2e9),max_hours:v=>int(v,1,60)},req:['name','max_hours'],
   refs:{subject_id:'subjects'},
   inUse:`select count(*) n from timetable where teacher_id=$1 and deleted_at is null`},
 rooms:{list:`select r.id,r.name,r.capacity,(select count(*)*1.5 from timetable x where x.room_id=r.id and x.deleted_at is null)::float8 hours from rooms r where r.deleted_at is null order by r.name`,
   fields:{name:v=>str(v,60),capacity:v=>int(v,1,1000)},req:['name','capacity'],
   inUse:`select count(*) n from timetable where room_id=$1 and deleted_at is null`}};
const READ={classes:STAFF,subjects:STAFF,teachers:['admin','directeur','enseignant'],rooms:['admin','directeur','enseignant']};
// Vérifie qu'un identifiant référencé appartient bien à l'école (la RLS cache ceux des autres écoles).
// Important : les clés étrangères PostgreSQL ne passent PAS par la RLS, d'où ce contrôle explicite.
const exists=async(c,table,id)=>id==null||id===''||(await c.query(`select 1 from ${table} where id=$1 and deleted_at is null`,[id])).rowCount>0;
for(const[t,E]of Object.entries(ENT)){
  const cols=Object.keys(E.fields);
  const clean=(b,partial)=>{const o={};for(const k of cols){if(b[k]===undefined){if(!partial&&E.req.includes(k))return null;continue}
    if(!E.fields[k](b[k]))return null;o[k]=typeof b[k]==='string'?b[k].trim():b[k];if(o[k]==='')o[k]=null}return o};
  app.get(`/api/${t}`,auth,allow(...READ[t]),h(async(q,s)=>s.json(await db(q,async c=>(await c.query(E.list)).rows))));
  app.post(`/api/${t}`,auth,allow('admin'),h(async(q,s)=>{const o=clean(q.body,false);if(!o)return s.status(400).json({error:'Champs invalides ou manquants'});
    const r=await db(q,async c=>{for(const[k,rt]of Object.entries(E.refs||{}))if(!(await exists(c,rt,o[k])))return{nf:1};
      const ks=Object.keys(o),x=(await c.query(`insert into ${t}(school_id,${ks.join(',')}) values($1,${ks.map((_,i)=>'$'+(i+2)).join(',')}) returning *`,[q.u.school_id,...ks.map(k=>o[k])])).rows[0];
      await aud(c,q,t+'.create',{id:x.id,...o});return x});
    if(r.nf)return s.status(404).json({error:'Introuvable'});s.status(201).json(r)}));
  app.put(`/api/${t}/:id`,auth,allow('admin'),h(async(q,s)=>{const o=clean(q.body,true);if(!o||!Object.keys(o).length)return s.status(400).json({error:'Champs invalides'});
    const r=await db(q,async c=>{const old=(await c.query(`select * from ${t} where id=$1 and deleted_at is null`,[q.params.id])).rows[0];if(!old)return null;
      for(const[k,rt]of Object.entries(E.refs||{}))if(!(await exists(c,rt,o[k])))return null;
      const ks=Object.keys(o),x=(await c.query(`update ${t} set ${ks.map((k,i)=>`${k}=$${i+2}`).join(',')} where id=$1 returning *`,[old.id,...ks.map(k=>o[k])])).rows[0];
      if(E.check){const e=await E.check(c,x);if(e)throw Object.assign(new Error(e),{user:e})}
      if(E.onUpdate)await E.onUpdate(c,old,x);
      await aud(c,q,t+'.update',{id:x.id,changes:o});return x}).catch(e=>{if(e.user)return{e:e.user};throw e});
    if(!r)return s.status(404).json({error:'Introuvable'});r.e?s.status(409).json({error:r.e}):s.json(r)}));
  app.delete(`/api/${t}/:id`,auth,allow('admin'),h(async(q,s)=>{
    const r=await db(q,async c=>{const old=(await c.query(`select id from ${t} where id=$1 and deleted_at is null`,[q.params.id])).rows[0];if(!old)return null;
      if(+(await c.query(E.inUse,[old.id])).rows[0].n>0)return{e:'Élément encore utilisé (élèves, enseignants ou emploi du temps)'};
      await c.query(`update ${t} set deleted_at=now() where id=$1`,[old.id]);await aud(c,q,t+'.delete',{id:old.id});return{ok:true}});
    if(!r)return s.status(404).json({error:'Introuvable'});r.e?s.status(409).json({error:r.e}):s.json(r)}));
}

// ---------- Emploi du temps à la tunisienne (séances + Cours/TD/TP) avec détection des conflits ----------
const DAYS=['','Lundi','Mardi','Mercredi','Jeudi','Vendredi','Samedi'];
const SEANCES=['','S1 (08:30-10:00)','S2 (10:10-11:40)','S3 (11:50-13:20)','S4 (13:30-15:00)','S5 (15:10-16:40)','S6 (16:50-18:20)'];
const KINDS=['Cours','TD','TP'];
const TT_SQL=`select t.id,t.class_id,c.name class,t.subject_id,su.name subject,t.teacher_id,te.name teacher,t.room_id,r.name room,t.day,t.seance,t.kind
 from timetable t join classes c on c.id=t.class_id join subjects su on su.id=t.subject_id join teachers te on te.id=t.teacher_id join rooms r on r.id=t.room_id where t.deleted_at is null and t.seance is not null`;
app.get('/api/timetable',auth,h(async(q,s)=>{
  if(q.u.role==='comptable')return s.status(403).json({error:'Accès refusé'});
  s.json(await db(q,async c=>{
    if(own(q.u)){const st=(await c.query('select cl from v_students where id=$1',[q.u.sid])).rows[0];if(!st)return[];
      return(await c.query(TT_SQL+' and c.name=$1 order by t.day,t.seance',[st.cl])).rows}
    return(await c.query(TT_SQL+' order by c.name,t.day,t.seance')).rows}))}));
// Renvoie la liste des conflits (même salle, même enseignant ou même classe sur la même séance du même jour).
async function conflicts(c,x,exceptId){
  const rows=(await c.query(TT_SQL+` and t.day=$1 and t.seance=$2 and t.id<>$3 and (t.room_id=$4 or t.teacher_id=$5 or t.class_id=$6)`,
    [x.day,x.seance,exceptId||0,x.room_id,x.teacher_id,x.class_id])).rows;
  const out=[];
  for(const r of rows){const when=`${DAYS[r.day]} ${SEANCES[r.seance]}`;
    if(r.room_id==x.room_id)out.push(`${r.room} déjà occupée (${r.class}, ${r.subject}, ${when})`);
    if(r.teacher_id==x.teacher_id)out.push(`${r.teacher} enseigne déjà (${r.class}, ${when})`);
    if(r.class_id==x.class_id)out.push(`La classe ${r.class} a déjà cours (${r.subject}, ${when})`)}
  const cap=(await c.query('select r.capacity,(select count(*)::int from v_students s join classes k on k.name=s.cl where k.id=$2) n from rooms r where r.id=$1',[x.room_id,x.class_id])).rows[0];
  if(cap&&cap.n>cap.capacity)out.push(`Salle trop petite (${cap.capacity} places pour ${cap.n} élèves)`);
  return out}
async function saveSlot(q,s,id){
  const b=q.body,x={class_id:b.class_id,subject_id:b.subject_id,teacher_id:b.teacher_id,room_id:b.room_id,day:+b.day,seance:+b.seance,kind:b.kind||'Cours'};
  if(!int(x.day,1,6)||!int(x.seance,1,6)||!KINDS.includes(x.kind))return s.status(400).json({error:'Jour, séance (S1 à S6) ou type (Cours, TD, TP) invalide'});
  const r=await db(q,async c=>{
    await c.query('select pg_advisory_xact_lock(42,$1)',[q.u.school_id]);   // une seule écriture d'emploi du temps à la fois par école
    for(const[k,t]of[['class_id','classes'],['subject_id','subjects'],['teacher_id','teachers'],['room_id','rooms']])if(!x[k]||!(await exists(c,t,x[k])))return null;
    if(id&&!(await c.query('select 1 from timetable where id=$1 and deleted_at is null',[id])).rowCount)return null;
    const cf=await conflicts(c,x,id);if(cf.length)return{conflicts:cf};
    const v=[x.class_id,x.subject_id,x.teacher_id,x.room_id,x.day,x.seance,x.kind];
    const row=id?(await c.query('update timetable set class_id=$2,subject_id=$3,teacher_id=$4,room_id=$5,day=$6,seance=$7,kind=$8 where id=$1 returning id',[id,...v])).rows[0]
                :(await c.query('insert into timetable(school_id,class_id,subject_id,teacher_id,room_id,day,seance,kind) values($1,$2,$3,$4,$5,$6,$7,$8) returning id',[q.u.school_id,...v])).rows[0];
    await aud(c,q,id?'timetable.update':'timetable.create',{id:row.id,...x});return row});
  if(!r)return s.status(404).json({error:'Introuvable'});
  if(r.conflicts)return s.status(409).json({error:'Conflit : '+r.conflicts.join(' ; '),conflicts:r.conflicts});
  s.status(id?200:201).json(r)}
app.post('/api/timetable',auth,allow('admin'),h((q,s)=>saveSlot(q,s,null)));
app.put('/api/timetable/:id',auth,allow('admin'),h((q,s)=>int(q.params.id,1,2e9)?saveSlot(q,s,+q.params.id):Promise.resolve(s.status(404).json({error:'Introuvable'}))));
app.delete('/api/timetable/:id',auth,allow('admin'),h(async(q,s)=>{const r=await db(q,async c=>{const x=(await c.query('update timetable set deleted_at=now() where id=$1 and deleted_at is null returning id',[q.params.id])).rows[0];if(x)await aud(c,q,'timetable.delete',{id:x.id});return x});
  r?s.json({ok:true}):s.status(404).json({error:'Introuvable'})}));

// ---------- 10 tableaux de bord (SQL filtré automatiquement par la RLS) ----------
const D={
 general:{effectifs:`select c.name cl,c.capacity,count(s.id)::int n from classes c left join v_students s on s.cl=c.name and s.status='active' where c.deleted_at is null group by c.id order by c.name`,
   totaux:`select (select count(*) from v_students)::int eleves,(select count(*) from teachers where deleted_at is null)::int enseignants,(select count(*) from classes where deleted_at is null)::int classes,(select count(*) from rooms where deleted_at is null)::int salles`},
 finance:{totaux:`select coalesce(sum(fee),0)::int attendu,(select coalesce(sum(p.amt),0)::int from payments p join v_students x on x.id=p.student_id) encaisse from students`,mensuel:`select to_char(date,'YYYY-MM') mois,sum(amt)::int total from payments group by 1 order by 1`,retards:`select s.name,(s.fee-coalesce(sum(p.amt),0))::int reste from students s left join payments p on p.student_id=s.id group by s.id,s.name,s.fee having s.fee-coalesce(sum(p.amt),0)>0 order by reste desc limit 20`},
 pedagogie:{classes:`select cl,round(avg(avg_grade),1) moyenne,round(100.0*count(*) filter(where avg_grade>=10)/count(*)) reussite from students group by cl order by cl`,difficulte:`select name,cl,avg_grade,prev_avg from students where avg_grade<10 order by avg_grade`},
 absences:{par_classe:`select cl,sum(abs_count)::int absences from students group by cl order by cl`,repetitives:`select name,cl,abs_count,avg_grade from students where abs_count>=6 order by abs_count desc`},
 // Une séance = 1 h 30
 rh:{enseignants:`select t.name,s.name matiere,t.max_hours,(select count(*)*1.5 from timetable x where x.teacher_id=t.id and x.deleted_at is null)::float8 heures from teachers t left join subjects s on s.id=t.subject_id where t.deleted_at is null order by heures desc,t.name`,
   par_matiere:`select s.name matiere,s.coef,(select count(*) from teachers t where t.subject_id=s.id and t.deleted_at is null)::int enseignants,(select count(*)*1.5 from timetable x where x.subject_id=s.id and x.deleted_at is null)::float8 heures from subjects s where s.deleted_at is null order by heures desc`,
   par_type:`select kind,count(*)::int seances from timetable where deleted_at is null group by kind order by kind`},
 inscriptions:{par_annee:`select enrolled_year annee,count(*)::int n from students group by 1 order by 1`,origine:`select origin,count(*)::int n from students group by 1`,departs:`select count(*) filter(where status='left')::int departs,count(*)::int total from students`},
 communications:{envoyes:`select count(*)::int n from messages`,sans_message:`select count(*)::int n from students s where not exists(select 1 from messages m where m.student_id=s.id)`},
 // Disponibilité d'une salle : 6 jours × 6 séances = 36 séances par semaine
 salles:{occupation:`select r.name,r.capacity,(count(t.id)*1.5)::float8 heures,count(t.id)::int seances,round(100.0*count(t.id)/36)::int taux from rooms r left join timetable t on t.room_id=r.id and t.deleted_at is null where r.deleted_at is null group by r.id,r.name,r.capacity order by taux desc`,
   par_jour:`select day,(count(*)*1.5)::float8 heures from timetable where deleted_at is null group by day order by day`,
   par_classe:`select c.name,(count(t.id)*1.5)::float8 heures from classes c left join timetable t on t.class_id=c.id and t.deleted_at is null where c.deleted_at is null group by c.id,c.name order by c.name`,
   conflits:`select count(*)::int n from timetable a join timetable b on a.id<b.id and a.day=b.day and a.seance=b.seance and (a.room_id=b.room_id or a.teacher_id=b.teacher_id or a.class_id=b.class_id) where a.deleted_at is null and b.deleted_at is null`},
 risques:{eleves:`select name,cl,avg_grade,abs_count,((abs_count>=6)::int+(avg_grade<10)::int+(avg_grade<prev_avg-2)::int) score from students where ((abs_count>=6)::int+(avg_grade<10)::int+(avg_grade<prev_avg-2)::int)>=1 order by score desc`},
 strategie:{prevision:`select count(*) filter(where status='active')::int actifs,round(count(*) filter(where status='active')*0.9+3)::int prevision_2027 from students`,
   besoins:`select (select coalesce(sum(capacity),0) from classes where deleted_at is null)::int places,(select count(*) from v_students)::int eleves,(select coalesce(sum(max_hours),0) from teachers where deleted_at is null)::int heures_dispo,(select count(*)*1.5 from timetable where deleted_at is null)::float8 heures_utilisees`}};
app.get('/api/dashboards/:n',auth,allow('admin','directeur'),h(async(q,s)=>{const d=Object.hasOwn(D,q.params.n)&&D[q.params.n];if(!d)return s.status(404).json({error:'Introuvable'});
  s.json(await db(q,async c=>{const o={};for(const[k,sql]of Object.entries(d))o[k]=(await c.query(sql.replace(/\bfrom students\b/g,'from v_students'))).rows;return o}))}));

app.use('/api',(q,s)=>s.status(404).json({error:'Route inconnue'}));
require('./seed')(pool,process.env.SEED_DEMO==='true').then(()=>app.listen(process.env.PORT||3000,()=>console.log('API prête'))).catch(e=>{console.error(e);process.exit(1)});
