const express=require('express'),{Pool}=require('pg'),bcrypt=require('bcryptjs'),jwt=require('jsonwebtoken'),helmet=require('helmet'),rateLimit=require('express-rate-limit');
const SECRET=process.env.JWT_SECRET||'dev-secret';
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.PGSSL==='true'?{rejectUnauthorized:false}:false});
const app=express();app.set('trust proxy',1);app.use(helmet({contentSecurityPolicy:false}),express.json({limit:'100kb'}),express.static('public'));
app.get('/health',(q,s)=>s.send('ok'));

// L'école vient du jeton signé, jamais d'un paramètre de la requête.
const auth=(q,s,n)=>{try{q.u=jwt.verify((q.headers.authorization||'').slice(7),SECRET);n()}catch{s.status(401).json({error:'Non authentifié'})}};
const allow=(...r)=>(q,s,n)=>r.includes(q.u.role)?n():s.status(403).json({error:'Accès refusé'});
const h=f=>(q,s)=>f(q,s).catch(e=>{console.error(e);s.status(500).json({error:'Erreur serveur'})});
// Chaque requête s'exécute dans une transaction où app.school_id est fixé -> la RLS filtre tout.
async function db(q,fn){const c=await pool.connect();try{await c.query('BEGIN');await c.query("select set_config('app.school_id',$1,true)",[String(q.u.school_id)]);const r=await fn(c);await c.query('COMMIT');return r}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}}
const own=u=>['parent','eleve'].includes(u.role);

app.post('/api/login',rateLimit({windowMs:60000,max:100}),h(async(q,s)=>{
  const u=(await pool.query('select * from users where email=$1',[String(q.body.email||'').toLowerCase()])).rows[0];
  if(!u||!bcrypt.compareSync(String(q.body.password||''),u.password_hash))return s.status(401).json({error:'Identifiants incorrects'});
  const school=(await pool.query('select status from schools where id=$1',[u.school_id])).rows[0];
  if(school&&school.status==='suspended')return s.status(403).json({error:'École suspendue'});
  s.json({token:jwt.sign({id:u.id,school_id:u.school_id,role:u.role,sid:u.student_id},SECRET,{expiresIn:'8h'}),role:u.role})}));

app.get('/api/students',auth,h(async(q,s)=>s.json(await db(q,async c=>(await c.query(own(q.u)?'select * from students where id=$1 and deleted_at is null':'select * from students where deleted_at is null and $1::int is null order by id',[own(q.u)?q.u.sid:null])).rows))));
app.get('/api/students/:id',auth,h(async(q,s)=>{const r=await db(q,async c=>(await c.query('select * from students where id=$1 and deleted_at is null',[q.params.id])).rows[0]);
  if(!r||(own(q.u)&&r.id!==q.u.sid))return s.status(404).json({error:'Introuvable'});s.json(r)}));

app.get('/api/payments',auth,allow('admin','comptable','directeur','parent'),h(async(q,s)=>s.json(await db(q,async c=>(await c.query("select id,school_id,student_id,amt,mode,to_char(date,'YYYY-MM-DD') date from payments where ($1::int is null or student_id=$1) order by id desc",[q.u.role==='parent'?q.u.sid:null])).rows))));
app.post('/api/payments',auth,allow('admin','comptable'),h(async(q,s)=>{
  const{student_id,amt,mode}=q.body;if(!(amt>0))return s.status(400).json({error:'Montant invalide'});
  const r=await db(q,async c=>{
    const st=(await c.query('select * from students where id=$1 and deleted_at is null',[student_id])).rows[0];if(!st)return null;
    await c.query('insert into payments(school_id,student_id,amt,mode) values($1,$2,$3,$4)',[q.u.school_id,st.id,amt,mode||'Espèces']);
    const paid=(await c.query('select coalesce(sum(amt),0)::int p from payments where student_id=$1',[st.id])).rows[0].p,reste=st.fee-paid;
    await c.query("insert into messages(school_id,student_id,subject,body,sender) values($1,$2,'Paiement reçu',$3,'Comptabilité')",[q.u.school_id,st.id,`Montant : ${amt} DT (${mode||'Espèces'}). Nouveau solde : ${reste} DT.`]);
    await c.query("insert into audit_log(school_id,user_id,action,detail) values($1,$2,'payment.create',$3)",[q.u.school_id,q.u.id,JSON.stringify({student_id:st.id,amt})]);
    return{reste}});
  if(!r)return s.status(404).json({error:'Introuvable'});s.status(201).json(r)}));

app.get('/api/events',auth,h(async(q,s)=>s.json(await db(q,async c=>(await c.query("select id,school_id,type,title,cl,to_char(date,'YYYY-MM-DD') date from events order by date")).rows))));
app.post('/api/events',auth,allow('admin','enseignant'),h(async(q,s)=>{const{type,title,cl,date}=q.body;
  s.status(201).json(await db(q,async c=>(await c.query('insert into events(school_id,type,title,cl,date) values($1,$2,$3,$4,$5) returning *',[q.u.school_id,type,title,cl,date])).rows[0]))}));

// Messages : pas de route UPDATE/DELETE -> immuables.
app.get('/api/messages',auth,h(async(q,s)=>s.json(await db(q,async c=>(await c.query(own(q.u)?'select * from messages where student_id=$1 order by id desc':'select * from messages where $1::int is null order by id desc',[own(q.u)?q.u.sid:null])).rows))));
app.post('/api/messages',auth,allow('admin','enseignant'),h(async(q,s)=>{const{student_id,subject,body}=q.body;
  const r=await db(q,async c=>{if(!(await c.query('select 1 from students where id=$1',[student_id])).rowCount)return null;
    return(await c.query('insert into messages(school_id,student_id,subject,body,sender) values($1,$2,$3,$4,$5) returning *',[q.u.school_id,student_id,subject,body,q.u.role])).rows[0]});
  r?s.status(201).json(r):s.status(404).json({error:'Introuvable'})}));

// CRUD élèves (suppression logique) et événements
const aud=(c,q,a,d)=>c.query('insert into audit_log(school_id,user_id,action,detail) values($1,$2,$3,$4)',[q.u.school_id,q.u.id,a,JSON.stringify(d)]);
app.post('/api/students',auth,allow('admin'),h(async(q,s)=>{const{name,cl,matricule,origin}=q.body;if(!name||!cl)return s.status(400).json({error:'Nom et classe requis'});
  try{s.status(201).json(await db(q,async c=>{const r=(await c.query('insert into students(school_id,matricule,name,cl,origin) values($1,$2,$3,$4,$5) returning *',[q.u.school_id,matricule||'M'+Date.now().toString().slice(-7),name,cl,origin||'Tunis'])).rows[0];await aud(c,q,'student.create',{id:r.id});return r}))}
  catch(e){if(e.code==='23505')return s.status(409).json({error:'Matricule déjà utilisé'});throw e}}));
app.put('/api/students/:id',auth,allow('admin','enseignant'),h(async(q,s)=>{const{name,cl,abs_count,avg_grade}=q.body;
  const r=await db(q,async c=>{const x=(await c.query('update students set name=coalesce($2,name),cl=coalesce($3,cl),abs_count=coalesce($4,abs_count),avg_grade=coalesce($5,avg_grade) where id=$1 and deleted_at is null returning *',[q.params.id,name,cl,abs_count,avg_grade])).rows[0];if(x)await aud(c,q,'student.update',{id:x.id,body:q.body});return x});
  r?s.json(r):s.status(404).json({error:'Introuvable'})}));
app.delete('/api/students/:id',auth,allow('admin'),h(async(q,s)=>{const r=await db(q,async c=>{const x=(await c.query('update students set deleted_at=now() where id=$1 and deleted_at is null returning id',[q.params.id])).rows[0];if(x)await aud(c,q,'student.delete',{id:x.id});return x});
  r?s.json({ok:true}):s.status(404).json({error:'Introuvable'})}));
app.delete('/api/events/:id',auth,allow('admin','enseignant'),h(async(q,s)=>{const r=await db(q,async c=>(await c.query('delete from events where id=$1 returning id',[q.params.id])).rows[0]);r?s.json({ok:true}):s.status(404).json({error:'Introuvable'})}));

// 8 tableaux de bord (SQL filtré automatiquement par la RLS)
const D={
 general:{effectifs:`select cl,count(*)::int n from students where status='active' group by cl order by cl`},
 finance:{totaux:`select coalesce(sum(fee),0)::int attendu,(select coalesce(sum(amt),0)::int from payments) encaisse from students`,mensuel:`select to_char(date,'YYYY-MM') mois,sum(amt)::int total from payments group by 1 order by 1`,retards:`select s.name,(s.fee-coalesce(sum(p.amt),0))::int reste from students s left join payments p on p.student_id=s.id group by s.id having s.fee-coalesce(sum(p.amt),0)>0 order by reste desc limit 20`},
 pedagogie:{classes:`select cl,round(avg(avg_grade),1) moyenne,round(100.0*count(*) filter(where avg_grade>=10)/count(*)) reussite from students group by cl order by cl`,difficulte:`select name,cl,avg_grade,prev_avg from students where avg_grade<10 order by avg_grade`},
 absences:{par_classe:`select cl,sum(abs_count)::int absences from students group by cl order by cl`,repetitives:`select name,cl,abs_count,avg_grade from students where abs_count>=6 order by abs_count desc`},
 inscriptions:{par_annee:`select enrolled_year annee,count(*)::int n from students group by 1 order by 1`,origine:`select origin,count(*)::int n from students group by 1`,departs:`select count(*) filter(where status='left')::int departs,count(*)::int total from students`},
 communications:{envoyes:`select count(*)::int n from messages`,sans_message:`select count(*)::int n from students s where not exists(select 1 from messages m where m.student_id=s.id)`},
 risques:{eleves:`select name,cl,avg_grade,abs_count,((abs_count>=6)::int+(avg_grade<10)::int+(avg_grade<prev_avg-2)::int) score from students where ((abs_count>=6)::int+(avg_grade<10)::int+(avg_grade<prev_avg-2)::int)>=1 order by score desc`},
 strategie:{prevision:`select count(*) filter(where status='active')::int actifs,round(count(*) filter(where status='active')*0.9+3)::int prevision_2027 from students`}};
app.get('/api/dashboards/:n',auth,allow('admin','directeur'),h(async(q,s)=>{const d=D[q.params.n];if(!d)return s.status(404).json({error:'Introuvable'});
s.json(await db(q,async c=>{const o={};for(const[k,sql]of Object.entries(d))o[k]=(await c.query(sql.replace(/\bfrom students\b/g,'from v_students'))).rows;return o}))}));

require('./seed')(pool,process.env.SEED_DEMO==='true').then(()=>app.listen(process.env.PORT||3000,()=>console.log('API prête'))).catch(e=>{console.error(e);process.exit(1)});
